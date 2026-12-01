const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { requireAuth, requireEmployee } = require('../middleware/auth');
const { sendNotificationEmail } = require('../services/mail');
const { sendNewAppointmentStaffAlert, sendAppointmentConfirmation } = require('../services/whatsapp');
const { AYAR, gununSaatleri, pencere, uygunGunler } = require('../lib/appointmentSlots');

const router = express.Router();

const publicLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });

const apptSchema = z.object({
  customerName: z.string().min(1),
  phone: z.string().min(1),
  datetime: z.string().datetime(),
  service: z.string().optional(),
});

// Kargo talepleri randevu tablosunda tutulur; açıklamaları bu etiketle başlar ve randevu saati doldurmaz.
const KARGO_ETIKETI = 'KARGO GÖNDERİMİ';
const kargoMu = (appt) => String(appt.service || '').startsWith(KARGO_ETIKETI);
// Randevu saatini dolu tutan kayıtlar: kargo olmayan ve iptal edilmemiş olanlar
const saatTutar = (appt) => !kargoMu(appt) && appt.status !== 'CANCELLED';

// Web sitesinden gelen yeni talebi işletmeye e-posta ve WhatsApp ile haber verir (yanıtı bekletmez).
function yeniRandevuBildir(appt) {
  const kargo = kargoMu(appt);
  const zaman = new Date(appt.datetime).toLocaleString('tr-TR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Istanbul' });
  sendNotificationEmail(
    kargo ? 'Yeni Kargo Gönderim Talebi — Teknonand' : 'Yeni Randevu Talebi — Teknonand',
    [
      kargo ? 'Web sitesinden yeni bir kargo gönderim talebi alındı:' : 'Web sitesinden yeni bir randevu talebi alındı:',
      '',
      `Ad Soyad: ${appt.customerName}`,
      `Telefon: ${appt.phone}`,
      `${kargo ? 'Talep zamanı' : 'Tarih / Saat'}: ${zaman}`,
      appt.service ? `Not: ${appt.service}` : null,
      '',
      kargo ? 'Talep, yönetici panelindeki Randevular sayfasında listelenir.' : 'Yönetici panelindeki Randevular sayfasından onaylayabilirsiniz.',
    ].filter(Boolean).join('\n')
  ).catch((e) => console.error('Randevu e-postası gönderilemedi:', e.message));
  // WhatsApp şablonu ortak olduğu için kargo talebi müşteri adının yanında belirtilir
  sendNewAppointmentStaffAlert(kargo ? { ...appt, customerName: `${appt.customerName} (KARGO)` } : appt)
    .catch((e) => console.error('Randevu WhatsApp bildirimi gönderilemedi:', e.message));
}

// POST /api/appointments — herkese açık (eski randevu-al.html). Site sayfası /web ucunu kullanır;
// randevu-al.html yeni sayfaya yönlendirildikten sonra bu uç kaldırılabilir.
router.post('/', publicLimiter, async (req, res, next) => {
  try {
    const data = apptSchema.parse(req.body);
    const appt = await prisma.appointment.create({
      data: { ...data, datetime: new Date(data.datetime), source: 'WEBSITE' },
    });
    yeniRandevuBildir(appt);
    res.status(201).json(appt);
  } catch (e) {
    next(e);
  }
});

// ---------------------------------------------------------------------------
// Site randevu sayfası (teknonand.com/destek/randevu/)
// ---------------------------------------------------------------------------

const slotsLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });
// Aynı bağlantıdan saatte en fazla 5 BAŞARILI talep (hatalı denemeler sayılmaz)
const webLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  skipFailedRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: 'limit', error: 'Kısa sürede çok fazla talep gönderildi. Lütfen bizi arayın.' },
});
const KISI_SINIRI = 2; // aynı telefonla bekleyen en fazla web randevusu
const KARGO_SINIRI = 2; // aynı telefonla 24 saatte en fazla kargo talebi

const metin = z.string().max(2000).optional();
const webSchema = z.object({
  customerName: metin,
  phone: metin,
  date: metin,
  time: metin,
  delivery: z.enum(['visit', 'cargo']).optional(), // servise gelecek / kargo ile gönderecek
  modelId: z.number().int().positive().optional(),
  device: metin,
  items: z.array(z.object({ job: metin, option: metin })).max(10).optional(),
  note: metin,
  consent: z.boolean().optional(),
  website: metin, // bot tuzağı: gerçek kullanıcıda boş kalır
});

// Satır sonu ve kontrol karakterlerini boşluğa çevirir (WhatsApp şablon parametreleri satır sonu kabul etmez)
const temizle = (s, uzunluk) =>
  String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, uzunluk);

/** Türkiye numarasını "05551234567" biçimine getirir; geçersizse null. */
function telefonDuzenle(ham) {
  let r = String(ham || '').replace(/\D/g, '');
  if (r.length === 14 && r.startsWith('0090')) r = r.slice(4);
  else if (r.length === 12 && r.startsWith('90')) r = r.slice(2);
  else if (r.length === 11 && r.startsWith('0')) r = r.slice(1);
  return /^[2-5]\d{9}$/.test(r) ? `0${r}` : null;
}

// Fiyat tarayıcıdan alınmaz: sitenin kendi fiyat ucundan doğrulanır. Ulaşılamazsa fiyat yazılmaz.
// Dönüş: her işlem için sayı veya null (aynı sırayla).
async function listeFiyatlari(modelId, islemler) {
  const bos = islemler.map(() => null);
  if (!modelId) return bos;
  const site = process.env.PUBLIC_SITE_URL || 'https://www.teknonand.com';
  try {
    const r = await fetch(`${site}/wp-json/tnh/v1/fiyat/${modelId}`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return bos;
    const satirlar = (await r.json()).s || [];
    return islemler.map(({ job, option }) => {
      const satir = satirlar.find((s) => s[0] === job);
      const secenek = satir && satir[2].find((x) => (option ? x[0] === option : satir[2].length === 1));
      return secenek && Number.isInteger(secenek[1]) ? secenek[1] : null;
    });
  } catch (e) {
    console.error('Randevu fiyatı doğrulanamadı:', e.message);
    return bos;
  }
}

const tl = (n) => `${n.toLocaleString('tr-TR')} ₺`;

const reddet = (res, status, code, error) => res.status(status).json({ code, error });

// Talep numarasında karışabilen karakterler (0/O, 1/I/L) kullanılmaz
const KOD_HARFLERI = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
function kargoKimligi() {
  const kod = Array.from({ length: 6 }, () => KOD_HARFLERI[crypto.randomInt(KOD_HARFLERI.length)]).join('');
  return { cargoCode: `KG-${kod}`, cargoToken: crypto.randomBytes(24).toString('base64url') };
}

// GET /api/appointments/slots — herkese açık; yalnız tarih/saat ve boş/dolu bilgisi döner
router.get('/slots', slotsLimiter, async (req, res, next) => {
  try {
    const simdi = new Date();
    const { bas, son } = pencere(simdi);
    const kayitlar = await prisma.appointment.findMany({
      where: { datetime: { gte: bas, lt: son } },
      select: { datetime: true, service: true, status: true },
    });
    res.set('Cache-Control', 'no-store');
    res.json(uygunGunler(kayitlar.filter(saatTutar).map((k) => k.datetime), simdi));
  } catch (e) {
    next(e);
  }
});

// POST /api/appointments/web — herkese açık. Servise gelecekler için çalışma saati ve doluluk
// sunucuda denetlenir; kargo ile göndereceklerde tarih/saat yoktur.
router.post('/web', publicLimiter, webLimiter, async (req, res, next) => {
  try {
    const d = webSchema.parse(req.body);
    if (d.website) return reddet(res, 400, 'rejected', 'Talep alınamadı. Lütfen bizi arayın.');

    const kargo = d.delivery === 'cargo';
    const device = temizle(d.device, 60);
    // Her hizmetten tek seçenek: aynı hizmet iki kez gelirse ilki alınır
    const islemler = [];
    for (const i of d.items || []) {
      const job = temizle(i.job, 60);
      if (job && !islemler.some((x) => x.job === job)) islemler.push({ job, option: temizle(i.option, 60) });
    }
    const note = temizle(d.note, 300);
    const customerName = temizle(d.customerName, 80);
    const phone = telefonDuzenle(d.phone);
    if (!device) return reddet(res, 400, 'device', 'Lütfen cihazınızı seçin.');
    if (!islemler.length) return reddet(res, 400, 'job', 'Lütfen en az bir işlem seçin.');
    if (customerName.length < 2) return reddet(res, 400, 'name', 'Lütfen adınızı ve soyadınızı yazın.');
    if (!phone) return reddet(res, 400, 'phone', 'Lütfen geçerli bir telefon numarası yazın (05xx xxx xx xx).');
    if (d.consent !== true) return reddet(res, 400, 'consent', 'Devam etmek için aydınlatma metnini onaylayın.');

    const simdi = new Date();
    const slot = kargo ? null : gununSaatleri(String(d.date || ''), simdi).find((s) => s.saat === d.time);
    if (!kargo && !slot) return reddet(res, 409, 'slot', 'Seçtiğiniz saat artık uygun değil. Lütfen başka bir saat seçin.');

    const fiyatlar = await listeFiyatlari(d.modelId, islemler);
    const kalemler = islemler.map((i, n) => ({
      job: i.option ? `${i.job} (${i.option})` : i.job,
      price: fiyatlar[n] === null ? null : tl(fiyatlar[n]),
    }));
    const fiyatli = fiyatlar.filter((f) => f !== null);
    const total = fiyatli.length ? tl(fiyatli.reduce((a, b) => a + b, 0)) : null;
    const eksik = fiyatli.length < fiyatlar.length; // bazı işlemlerin liste fiyatı yok
    const islemMetni = kalemler.length === 1
      ? [kalemler[0].job, kalemler[0].price ? `Listede ${kalemler[0].price}` : null]
      : [
        kalemler.map((k) => (k.price ? `${k.job}: ${k.price}` : k.job)).join(' + '),
        total ? `Liste toplamı ${total}${eksik ? ' + fiyatı sorulacak işlem' : ''}` : null,
      ];
    const service = [
      kargo ? KARGO_ETIKETI : null,
      device,
      ...islemMetni,
      note ? `Müşteri notu: ${note}` : null,
    ].filter(Boolean).join(' — ');
    const kayit = { customerName, phone, service, source: 'WEBSITE' };

    // Aynı saate iki kişinin kaydolmaması için denetim ve kayıt tek kilit altında yapılır
    const sonuc = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('web-randevu'))`;
      if (kargo) {
        const sonGun = await tx.appointment.findMany({
          where: { phone, source: 'WEBSITE', datetime: { gte: new Date(simdi.getTime() - 24 * 60 * 60 * 1000) } },
          select: { service: true, status: true },
        });
        if (sonGun.filter((k) => kargoMu(k) && k.status !== 'CANCELLED').length >= KARGO_SINIRI) return { red: 'cargo-limit' };
        return { appt: await tx.appointment.create({ data: { ...kayit, ...kargoKimligi(), datetime: simdi } }) };
      }
      const bekleyen = await tx.appointment.findMany({
        where: { phone, source: 'WEBSITE', datetime: { gte: simdi } },
        select: { service: true, status: true },
      });
      if (bekleyen.filter((k) => !kargoMu(k) && !k.status).length >= KISI_SINIRI) return { red: 'phone-limit' };
      const ayniSaat = await tx.appointment.findMany({
        where: { datetime: { gte: slot.an, lt: new Date(slot.an.getTime() + AYAR.aralikDk * 60 * 1000) } },
        select: { service: true, status: true },
      });
      if (ayniSaat.filter(saatTutar).length >= AYAR.kapasite) return { red: 'slot' };
      return { appt: await tx.appointment.create({ data: { ...kayit, datetime: slot.an } }) };
    });

    if (sonuc.red === 'phone-limit') {
      return reddet(res, 409, 'phone-limit', 'Bu telefon numarasıyla bekleyen randevunuz var. Değişiklik için bizi arayın.');
    }
    if (sonuc.red === 'cargo-limit') {
      return reddet(res, 409, 'cargo-limit', 'Kargo talebiniz bize ulaştı. Ek bilgi için bizi arayın veya WhatsApp\'tan yazın.');
    }
    if (sonuc.red === 'slot') {
      return reddet(res, 409, 'slot', 'Seçtiğiniz saat az önce doldu. Lütfen başka bir saat seçin.');
    }

    yeniRandevuBildir(sonuc.appt);
    // Herkese açık yanıtta müşteri bilgisi veya kayıt kimliği döndürülmez
    res.status(201).json({
      ok: true,
      delivery: kargo ? 'cargo' : 'visit',
      // Kargo talebinin kimliği yalnızca talebi oluşturan tarayıcıya döner
      ...(kargo
        ? { cargoCode: sonuc.appt.cargoCode, cargoToken: sonuc.appt.cargoToken }
        : { date: d.date, time: d.time }),
      device,
      items: kalemler,
      total,
      partial: eksik,
    });
  } catch (e) {
    next(e);
  }
});

// ---------------------------------------------------------------------------
// Kargo takip numarası (müşteri tarafı). Kimlik: kişisel bağlantı anahtarı VEYA talep numarası + telefon.
// Yanıtlarda müşteri adı, telefonu ve notu dönmez.
// ---------------------------------------------------------------------------

// Talep numarası + telefon denemelerini sınırlar
const kargoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: 'limit', error: 'Çok fazla deneme yapıldı. Lütfen biraz sonra tekrar deneyin.' },
});

const kimlikSchema = z.object({
  token: z.string().max(100).optional(),
  code: z.string().max(20).optional(),
  phone: z.string().max(40).optional(),
  trackingNumber: z.string().max(60).optional(),
});

async function kargoBul(d) {
  if (d.token) {
    const appt = await prisma.appointment.findUnique({ where: { cargoToken: d.token } });
    return appt && kargoMu(appt) ? appt : null;
  }
  // "kg 7f3k9a" gibi yazımlar da kabul edilir
  const harfler = String(d.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^KG/, '');
  const phone = telefonDuzenle(d.phone);
  if (!harfler || !phone) return null;
  const appt = await prisma.appointment.findUnique({ where: { cargoCode: `KG-${harfler}` } });
  return appt && appt.phone === phone ? appt : null;
}

const kargoOzeti = (appt) => ({
  ok: true,
  code: appt.cargoCode,
  token: appt.cargoToken,
  device: String(appt.service || '').split(' — ')[1] || '',
  createdAt: appt.createdAt,
  trackingNumber: appt.cargoTrackingNumber || null,
  status: appt.status || null,
});

const BULUNAMADI = 'Talep bulunamadı. Talep numarasını ve talepte yazdığınız telefonu kontrol edin.';

// POST /api/appointments/cargo/status — talebin durumu
router.post('/cargo/status', kargoLimiter, async (req, res, next) => {
  try {
    const appt = await kargoBul(kimlikSchema.parse(req.body));
    res.set('Cache-Control', 'no-store');
    if (!appt) return reddet(res, 404, 'not-found', BULUNAMADI);
    res.json(kargoOzeti(appt));
  } catch (e) {
    next(e);
  }
});

// POST /api/appointments/cargo/tracking — takip numarasını ekler veya düzeltir
router.post('/cargo/tracking', kargoLimiter, async (req, res, next) => {
  try {
    const d = kimlikSchema.parse(req.body);
    const no = String(d.trackingNumber || '').replace(/[\s-]/g, '');
    if (!/^\d{8,20}$/.test(no)) {
      return reddet(res, 400, 'tracking', 'Takip numarası 8 ile 20 rakam arasında olmalı.');
    }
    const appt = await kargoBul(d);
    if (!appt) return reddet(res, 404, 'not-found', BULUNAMADI);
    if (appt.status) return reddet(res, 409, 'closed', 'Bu talep kapatıldı. Bilgi için lütfen bizi arayın.');
    if (appt.cargoTrackingNumber === no) return res.json(kargoOzeti(appt));
    const yeni = await prisma.appointment.update({
      where: { id: appt.id },
      data: { cargoTrackingNumber: no, cargoTrackingAt: new Date() },
    });
    sendNotificationEmail(
      'Kargo takip numarası eklendi — Teknonand',
      [
        `${yeni.customerName} (${yeni.phone}) kargo takip numarasını girdi.`,
        '',
        `Talep no: ${yeni.cargoCode}`,
        `Yurtiçi Kargo takip no: ${no}`,
        yeni.service ? `Not: ${yeni.service}` : null,
      ].filter((s) => s !== null).join('\n')
    ).catch((e) => console.error('Kargo takip e-postası gönderilemedi:', e.message));
    res.json(kargoOzeti(yeni));
  } catch (e) {
    next(e);
  }
});

// POST /api/appointments/:id/cargo-link — panel: bu özellikten önceki kargo taleplerine bağlantı üretir
router.post('/:id/cargo-link', requireAuth, requireEmployee, async (req, res, next) => {
  try {
    let appt = await prisma.appointment.findUnique({ where: { id: req.params.id } });
    if (!appt || !kargoMu(appt)) return res.status(404).json({ error: 'Kargo talebi bulunamadı' });
    if (!appt.cargoToken || !appt.cargoCode) {
      appt = await prisma.appointment.update({ where: { id: appt.id }, data: kargoKimligi() });
    }
    res.json(appt);
  } catch (e) {
    next(e);
  }
});

// PATCH /api/appointments/:id/status — panel: "Tamamlandı", "İptal edildi" veya geri alma (null).
// Müşteriye kendiliğinden mesaj gönderilmez. İptal edilen randevunun saati yeniden açılır.
const durumSchema = z.object({ status: z.enum(['COMPLETED', 'CANCELLED']).nullable() });
router.patch('/:id/status', requireAuth, requireEmployee, async (req, res, next) => {
  try {
    const { status } = durumSchema.parse(req.body);
    const appt = await prisma.appointment.update({
      where: { id: req.params.id },
      data: { status, statusAt: status ? new Date() : null },
    });
    res.json(appt);
  } catch (e) {
    next(e);
  }
});

// GET /api/appointments — panel için (giriş gerekli)
router.get('/', requireAuth, requireEmployee, async (req, res, next) => {
  try {
    const appts = await prisma.appointment.findMany({ orderBy: { datetime: 'asc' } });
    res.json(appts);
  } catch (e) {
    next(e);
  }
});

// POST /api/appointments/panel — panelden manuel randevu oluşturma
router.post('/panel', requireAuth, requireEmployee, async (req, res, next) => {
  try {
    const data = apptSchema.parse(req.body);
    const appt = await prisma.appointment.create({
      data: { ...data, datetime: new Date(data.datetime), source: 'PANEL' },
    });
    res.status(201).json(appt);
  } catch (e) {
    next(e);
  }
});

// POST /api/appointments/:id/send-confirmation-whatsapp — panelden müşteriye gerçek
// WhatsApp Cloud API üzerinden onay gönderir (bkz. yonetici-paneli.html Randevular sayfası).
router.post('/:id/send-confirmation-whatsapp', requireAuth, requireEmployee, async (req, res, next) => {
  try {
    const appt = await prisma.appointment.findUnique({ where: { id: req.params.id } });
    if (!appt) return res.status(404).json({ error: 'Randevu bulunamadı' });

    const result = await sendAppointmentConfirmation(appt);
    if (!result.ok) return res.status(502).json({ error: result.error });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

router.delete('/:id', requireAuth, requireEmployee, async (req, res, next) => {
  try {
    await prisma.appointment.delete({ where: { id: req.params.id } });
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

module.exports = router;
