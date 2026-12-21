const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { requireAuth, requireEmployee, requireAdmin } = require('../middleware/auth');
const { sendStatusWhatsapp, sendDocumentWhatsapp, sendGoogleReviewRequest } = require('../services/whatsapp');
const { buildDeliveryFormPdfBuffer } = require('../services/pdfGenerator');
const { isAutoInvoiceMethod, requestInvoiceForPayment } = require('../services/odeal');
const { isValidTcKimlikNo } = require('../lib/tckn');
const { panicAnalizEt } = require('../services/panicAnaliz');

// invoice-draft (PATCH) ve approve-invoice (POST) — ikisi de aynı taslak
// alanlarını kabul ediyor, tek yerden tanımlanır.
const invoiceDraftSchema = z.object({
  invoiceDescription: z.string().max(500).optional(),
  invoiceCustomerName: z.string().max(200).optional(),
  invoiceCustomerTcKimlikNo: z
    .string()
    .refine((v) => v === '' || isValidTcKimlikNo(v), 'Geçersiz TC Kimlik No')
    .optional(),
  invoiceAmount: z.number().positive().optional(),
});

const router = express.Router();
router.use(requireAuth, requireEmployee);

// Görsel alanları yalnızca base64 data URL kabul eder — serbest metin izin verilirse
// bu değerler daha sonra <img src="..."> olarak basılan sayfalarda saklı XSS'e yol açabilir.
const dataUrlImage = z
  .string()
  .max(4_000_000)
  .regex(/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+=*$/, 'Geçersiz görsel formatı');

// Fatura PDF'i — yalnızca base64 data URL kabul eder (aynı XSS/istismar gerekçesiyle
// görsel alanlarında olduğu gibi), en fazla ~5MB.
const dataUrlPdf = z
  .string()
  .max(7_000_000)
  .regex(/^data:application\/pdf;base64,[A-Za-z0-9+/]+=*$/, 'Geçersiz PDF formatı');

// Bayiye ait bir cihazın parça/işlem toplamını bayinin veresiye hesabıyla eş
// zamanlı tutar — cihaz Teslime Hazır (READY) durumuna geldiği anda devreye
// girer; READY'yi atlayıp doğrudan SHIPPED/DELIVERED olursa (ör. hızlı teslim,
// kargo) orada da çalışır. SHIPPED (kargoya verildi) fiilen teslim sayıldığı
// için DELIVERED ile aynı muameleyi görür. Zaten READY/SHIPPED/DELIVERED olan
// bir cihaza sonradan parça eklenip silindiğinde (bkz. /:id/parts uçları) ya da
// cihaz sonradan bir bayiye atandığında (Müşteri Bilgilerini Düzenle'den) da
// çağrılır — cihaz için önceden bir veresiye kaydı varsa tutarı güncel parça
// toplamına göre düzeltir (fark bayi bakiyesine yansır), yoksa yeni oluşturur.
async function creditDealerIfDelivered(device) {
  if (!['READY', 'SHIPPED', 'DELIVERED'].includes(device.status) || !device.dealerId) return;
  const parts = await prisma.devicePart.findMany({ where: { deviceId: device.id } });
  const total = parts.reduce((s, p) => s + lineGross(p), 0);

  const existing = await prisma.dealerTransaction.findFirst({
    where: { deviceId: device.id, type: 'VERESIYE_SATIS' },
  });

  if (!existing) {
    if (total <= 0) return;
    await prisma.$transaction([
      prisma.dealer.update({ where: { id: device.dealerId }, data: { balance: { increment: total } } }),
      prisma.dealerTransaction.create({
        data: {
          dealerId: device.dealerId,
          deviceId: device.id,
          type: 'VERESIYE_SATIS',
          amount: total,
          description: `${device.trackingCode} — otomatik veresiye`,
        },
      }),
    ]);
    return;
  }

  const diff = total - Number(existing.amount);
  if (diff === 0) return;
  await prisma.$transaction([
    prisma.dealer.update({ where: { id: device.dealerId }, data: { balance: { increment: diff } } }),
    prisma.dealerTransaction.update({ where: { id: existing.id }, data: { amount: total } }),
  ]);
}

function lineGross(part) {
  const price = Number(part.price);
  return part.vatMode === 'HARIC' ? price * 1.2 : price;
}

// Not: cihaz sayisi (count) ile en yuksek kullanilan takip numarasi ayni sey
// degil -- eski sistemden aktarilan kayitlarda numaralar satir sayisiyla
// orantili degil (aralarda bosluklar var). Bu yuzden count() yerine o ana
// kadar kullanilmis en yuksek numarayi bulup bir arttiriyoruz.
async function nextTrackingCode() {
  const year = new Date().getFullYear();
  const result = await prisma.$queryRaw`SELECT MAX(SUBSTRING("trackingCode" FROM '[0-9]+$')::int) AS maxnum FROM devices`;
  const maxNum = Number(result[0]?.maxnum) || 0;
  return `TKN-${year}-${String(maxNum + 1).padStart(4, '0')}`;
}

const deviceCreateSchema = z.object({
  customerName: z.string().min(1),
  customerPhone: z.string().min(1),
  backupPhone: z.string().optional(),
  dealerId: z.string().uuid().optional().nullable(),
  assignedEmployeeId: z.string().uuid().optional().nullable(),
  model: z.string().min(1),
  brand: z.string().optional(),
  imeiSerial: z.string().optional(),
  devicePassword: z.string().optional(),
  deviceOff: z.boolean().optional(),
  isCargo: z.boolean().optional(),
  cargoAddress: z.string().optional(),
  intakeImages: z.array(dataUrlImage).max(4).optional(),
  issueDescription: z.string().min(1),
  receivedAt: z.string().datetime().optional(),
  sendWhatsapp: z.boolean().optional(), // panelde personelin onayı — bkz. yonetici-paneli.html createDevice
});

// Liste görünümü hiçbir görsel/PDF alanını göstermez (yalnızca bir cihaz açıldığında
// GET /:id ile tam kayıt çekilir — bkz. yonetici-paneli.html openDevice). intakeImages,
// diagnosingImages, diagnosisImages, returnImages, readyImages, deliveryImages,
// invoicePdf hepsi base64 metin; her cihazda birkaçı doluysa listede tümünü döndürmek
// cihaz sayısı arttıkça yanıtı megabaytlarca büyütüp isteği saniyelerce yavaşlatıyordu
// (Postgres CPU'su boştu — darboğaz sorgu değil, bu alanların sorgulanıp
// serileştirilmesiydi). Bu yüzden include yerine, ağır alanları dışarıda bırakan select
// kullanıyoruz.
const DEVICE_LIST_SELECT = {
  id: true,
  customerId: true,
  customer: true,
  dealerId: true,
  dealer: true,
  assignedEmployeeId: true,
  assignedEmployee: true,
  trackingCode: true,
  brand: true,
  model: true,
  imeiSerial: true,
  devicePassword: true,
  backupPhone: true,
  deviceOff: true,
  isCargo: true,
  cargoAddress: true,
  issueDescription: true,
  status: true,
  diagnosisText: true,
  estimatedPrice: true,
  customerApproved: true,
  dealerApproved: true,
  approvalNote: true,
  approvedAt: true,
  returnReason: true,
  deliveryMethod: true,
  deliveryNote: true,
  cargoTrackingNumber: true,
  invoiceUploadedAt: true,
  approvalSeenByStaff: true,
  receivedAt: true,
  createdAt: true,
  updatedAt: true,
  parts: { include: { supplier: true, addedByEmployee: true } },
  payments: true,
  statusHistory: { orderBy: { changedAt: 'desc' }, include: { changedByEmployee: true } },
  diagnosisItems: { orderBy: { createdAt: 'asc' } },
};

// GET /api/devices?status=&query=&mode=imei|phone|name|model
router.get('/', async (req, res, next) => {
  try {
    const { status, query, mode = 'imei' } = req.query;
    const where = {};
    if (status) where.status = status;
    if (query) {
      const q = query.toString().trim();
      if (mode === 'imei') where.imeiSerial = { contains: q, mode: 'insensitive' };
      else if (mode === 'model') where.model = { contains: q, mode: 'insensitive' };
      else if (mode === 'phone') where.customer = { phone: { contains: q.replace(/\s|-/g, '') } };
      else if (mode === 'name') where.customer = { fullName: { contains: q, mode: 'insensitive' } };
    }
    // Arama sorgusu yokken (personel sadece "Cihazlar" sekmesini açtığında) son 500
    // kayıtla sınırlıyoruz — önceki sistemden aktarılan ~10.000+ eski kayıt (silinmedi,
    // sadece varsayılan listede gösterilmiyor) her yüklemede tam sorgulanıp
    // serileştirildiğinden istekler 1.3-1.6 saniye sürüyordu. Arama yapıldığında
    // (imei/telefon/isim/model) sınır kaldırılır — where zaten eşleşenleri daraltır ve
    // eski kayıtlara da ulaşılabilir.
    const devices = await prisma.device.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      select: DEVICE_LIST_SELECT,
      ...(query ? {} : { take: 500 }),
    });
    res.json(devices);
  } catch (e) {
    next(e);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const device = await prisma.device.findUnique({
      where: { id: req.params.id },
      include: {
        customer: true,
        dealer: true,
        assignedEmployee: true,
        parts: { include: { supplier: true, addedByEmployee: true } },
        payments: true,
        statusHistory: { orderBy: { changedAt: 'desc' }, include: { changedByEmployee: true } },
        diagnosisItems: { orderBy: { createdAt: 'asc' } },
        repair: true,
      },
    });
    if (!device) return res.status(404).json({ error: 'Cihaz bulunamadı' });
    res.json(device);
  } catch (e) {
    next(e);
  }
});

async function createOneDevice(input, employeeId) {
  const customer = await prisma.customer.findFirst({ where: { phone: input.customerPhone } });
  const customerRecord = customer
    ? await prisma.customer.update({
        where: { id: customer.id },
        data: { fullName: input.customerName, backupPhone: input.backupPhone || customer.backupPhone },
      })
    : await prisma.customer.create({
        data: { fullName: input.customerName, phone: input.customerPhone, backupPhone: input.backupPhone },
      });

  // nextTrackingCode() cihaz sayisina bakarak kod uretiyor; iki kayit neredeyse
  // ayni anda gelirse (ör. cift tiklama) ayni kodu uretebilir ve ikincisi
  // trackingCode'un @unique kisitina takilir (P2002) -- bu durumda kodu
  // yeniden uretip tekrar deniyoruz.
  let device;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const trackingCode = await nextTrackingCode();
    try {
      device = await prisma.device.create({
        data: {
          customerId: customerRecord.id,
          dealerId: input.dealerId || null,
          assignedEmployeeId: input.assignedEmployeeId || employeeId || null,
          trackingCode,
          brand: input.brand || 'Apple',
          model: input.model,
          imeiSerial: input.imeiSerial,
          devicePassword: input.devicePassword,
          backupPhone: input.backupPhone,
          deviceOff: !!input.deviceOff,
          isCargo: !!input.isCargo,
          cargoAddress: input.cargoAddress || null,
          intakeImages: input.intakeImages || [],
          issueDescription: input.issueDescription,
          receivedAt: input.receivedAt ? new Date(input.receivedAt) : new Date(),
          status: 'RECEIVED',
        },
        include: { customer: true },
      });
      break;
    } catch (e) {
      if (e.code === 'P2002' && attempt < 5) continue;
      throw e;
    }
  }

  await prisma.deviceStatusHistory.create({
    data: { deviceId: device.id, status: 'RECEIVED', changedByEmployeeId: employeeId, note: 'Cihaz kabul edildi' },
  });

  if (input.sendWhatsapp !== false) {
    await sendStatusWhatsapp(device, customerRecord, 'RECEIVED');
  }
  return device;
}

// POST /api/devices  — tekli kayıt
router.post('/', async (req, res, next) => {
  try {
    const input = deviceCreateSchema.parse(req.body);
    const device = await createOneDevice(input, req.user.sub);
    res.status(201).json(device);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/bulk  — bayiden toplu kayıt
router.post('/bulk', async (req, res, next) => {
  try {
    const schema = z.object({
      dealerId: z.string().uuid(),
      receivedAt: z.string().datetime().optional(),
      rows: z
        .array(
          z.object({
            model: z.string().min(1),
            imeiSerial: z.string().optional(),
            issueDescription: z.string().min(1),
            devicePassword: z.string().optional(),
            deviceOff: z.boolean().optional(),
          })
        )
        .min(1),
    });
    const { dealerId, receivedAt, rows } = schema.parse(req.body);
    const dealer = await prisma.dealer.findUniqueOrThrow({ where: { id: dealerId } });

    const created = [];
    for (const row of rows) {
      const device = await createOneDevice(
        {
          customerName: dealer.name,
          customerPhone: dealer.phone || dealer.username,
          dealerId,
          model: row.model,
          imeiSerial: row.imeiSerial,
          issueDescription: row.issueDescription,
          devicePassword: row.devicePassword,
          deviceOff: row.deviceOff,
          receivedAt,
        },
        req.user.sub
      );
      created.push(device);
    }
    res.status(201).json(created);
  } catch (e) {
    next(e);
  }
});

const DEVICE_STATUS_VALUES = [
  'RECEIVED', 'DIAGNOSING', 'DIAGNOSIS_DONE', 'AWAITING_PARTS', 'APPROVED',
  'IN_REPAIR', 'TESTING', 'READY', 'SHIPPED', 'DELIVERED', 'RETURN_REQUESTED', 'RETURNED', 'CANCELLED',
];

const bulkImportRowSchema = z.object({
  // Verilirse ve mevcut bir cihazla eşleşirse GÜNCELLER; yoksa (veya eşleşmezse) bu
  // kodla YENİ bir cihaz oluşturur — boşsa otomatik takip kodu üretilir. Bu sayede
  // "Dışa Aktar" ile alınan dosya düzenlenip "İçe Aktar" ile geri yüklendiğinde
  // mevcut kayıtlar güncellenir, silinip yeniden oluşturulmaz.
  trackingCode: z.string().optional(),
  customerName: z.string().min(1),
  customerPhone: z.string().min(1),
  backupPhone: z.string().optional(),
  model: z.string().min(1),
  imeiSerial: z.string().optional(),
  devicePassword: z.string().optional(),
  issueDescription: z.string().optional(),
  receivedAt: z.string().datetime().optional(),
  status: z.enum(DEVICE_STATUS_VALUES).optional(),
  parts: z.array(z.object({ name: z.string().min(1), price: z.number(), cost: z.number().optional() })).optional(),
});

// POST /api/devices/bulk-import — Cihazlar sayfasındaki "İçe Aktar" ile kullanılır.
// Panel bunu büyük dosyalarda ~300 satırlık parçalar halinde çağırır. Hiçbir zaman
// WhatsApp göndermez (toplu/tarihsel veri; müşteriye bildirim gitmesi istenmez).
router.post('/bulk-import', async (req, res, next) => {
  try {
    const { rows } = z.object({ rows: z.array(bulkImportRowSchema).min(1).max(500) }).parse(req.body);
    let created = 0, updated = 0;
    const errors = [];

    for (const row of rows) {
      try {
        await prisma.$transaction(async (tx) => {
          let customer = await tx.customer.findFirst({ where: { phone: row.customerPhone } });
          customer = customer
            ? await tx.customer.update({
                where: { id: customer.id },
                data: { fullName: row.customerName, backupPhone: row.backupPhone || customer.backupPhone },
              })
            : await tx.customer.create({
                data: { fullName: row.customerName, phone: row.customerPhone, backupPhone: row.backupPhone },
              });

          const existing = row.trackingCode
            ? await tx.device.findUnique({ where: { trackingCode: row.trackingCode } })
            : null;

          const deviceData = {
            customerId: customer.id,
            model: row.model,
            imeiSerial: row.imeiSerial || null,
            devicePassword: row.devicePassword || null,
            deviceOff: !row.imeiSerial,
            issueDescription: row.issueDescription || 'Belirtilmedi',
            ...(row.receivedAt ? { receivedAt: new Date(row.receivedAt) } : {}),
            ...(row.status ? { status: row.status } : {}),
          };

          let device;
          if (existing) {
            device = await tx.device.update({ where: { id: existing.id }, data: deviceData });
            if (row.status && row.status !== existing.status) {
              await tx.deviceStatusHistory.create({
                data: { deviceId: device.id, status: row.status, note: 'İçe aktarımla güncellendi' },
              });
            }
          } else {
            device = await tx.device.create({
              data: {
                ...deviceData,
                trackingCode: row.trackingCode || await nextTrackingCode(),
                status: row.status || 'RECEIVED',
              },
            });
            await tx.deviceStatusHistory.create({
              data: { deviceId: device.id, status: device.status, note: 'İçe aktarımla oluşturuldu' },
            });
          }

          if (row.parts) {
            await tx.devicePart.deleteMany({ where: { deviceId: device.id } });
            for (const p of row.parts) {
              await tx.devicePart.create({
                data: { deviceId: device.id, name: p.name, price: p.price, cost: p.cost || 0 },
              });
            }
          }

          if (existing) updated++; else created++;
        });
      } catch (e) {
        errors.push({ trackingCode: row.trackingCode || null, customerName: row.customerName, error: e.message });
      }
    }

    res.json({ created, updated, errors });
  } catch (e) {
    next(e);
  }
});

// PATCH /api/devices/:id/status
router.patch('/:id/status', async (req, res, next) => {
  try {
    const schema = z.object({
      status: z.enum([
        'RECEIVED', 'DIAGNOSING', 'DIAGNOSIS_DONE', 'AWAITING_PARTS', 'APPROVED',
        'IN_REPAIR', 'TESTING', 'READY', 'SHIPPED', 'DELIVERED', 'RETURN_REQUESTED', 'RETURNED', 'CANCELLED',
      ]),
      note: z.string().optional(),
      changedAt: z.string().datetime().optional(),
      diagnosingImages: z.array(dataUrlImage).max(4).optional(),
      diagnosisText: z.string().optional(),
      estimatedPrice: z.number().optional(),
      diagnosisImages: z.array(dataUrlImage).max(4).optional(),
      // Bir cihazda birden fazla ariza olabilir -- her biri kendi fiyati ve
      // (musteri/bayi tarafindan) kendi onay/ret durumuyla ayri ayri takip edilir.
      diagnosisItems: z.array(z.object({
        description: z.string().min(1),
        price: z.number().nonnegative(),
      })).max(20).optional(),
      returnReason: z.string().optional(),
      returnImages: z.array(dataUrlImage).max(4).optional(),
      readyImages: z.array(dataUrlImage).max(4).optional(),
      deliveryMethod: z.string().optional(),
      deliveryNote: z.string().optional(),
      deliveryImages: z.array(dataUrlImage).max(4).optional(),
      cargoTrackingNumber: z.string().optional(), // durum SHIPPED'e geçerken girilen Yurtiçi Kargo takip numarası
      imeiSerial: z.string().optional(), // cihaz kapalı kabul edilmişse teslimde girilir
      sendWhatsapp: z.boolean().optional(), // panelde personelin onayı — bkz. aşağıdaki kullanım
    });
    const { status, note, changedAt, imeiSerial, diagnosisItems, sendWhatsapp, ...fields } = schema.parse(req.body);

    // Arıza tespiti yeniden girildiğinde (ör. tanı/fiyat güncellendi) önceki onay artık
    // geçersizdir — müşteri/bayiden tekrar onay istenmesi için onay bilgilerini sıfırlıyoruz.
    const resetApproval = status === 'DIAGNOSIS_DONE'
      ? { customerApproved: false, dealerApproved: false, approvalNote: null, approvedAt: null }
      : {};

    // diagnosisItems gönderildiyse (arıza tespiti kalem kalem girildiyse), eski kalemleri
    // silip yenilerini oluşturuyoruz; diagnosisText/estimatedPrice de bu kalemlerden
    // otomatik hesaplanıp geriye dönük uyumluluk için (WhatsApp şablonları, dashboard vb.)
    // Device üzerinde de tutulmaya devam ediyor.
    const itemFields = {};
    if (status === 'DIAGNOSIS_DONE' && diagnosisItems && diagnosisItems.length) {
      itemFields.diagnosisText = diagnosisItems.map((it) => it.description).join(', ');
      itemFields.estimatedPrice = diagnosisItems.reduce((s, it) => s + it.price, 0);
    }

    const device = await prisma.$transaction(async (tx) => {
      if (status === 'DIAGNOSIS_DONE' && diagnosisItems) {
        await tx.diagnosisItem.deleteMany({ where: { deviceId: req.params.id } });
        if (diagnosisItems.length) {
          await tx.diagnosisItem.createMany({
            data: diagnosisItems.map((it) => ({ deviceId: req.params.id, description: it.description, price: it.price })),
          });
        }
      }
      return tx.device.update({
        where: { id: req.params.id },
        data: { status, ...fields, ...itemFields, ...resetApproval, ...(imeiSerial ? { imeiSerial } : {}) },
        include: { customer: true, diagnosisItems: { orderBy: { createdAt: 'asc' } } },
      });
    });

    await prisma.deviceStatusHistory.create({
      data: {
        deviceId: device.id, status, note, changedByEmployeeId: req.user.sub,
        ...(changedAt ? { changedAt: new Date(changedAt) } : {}),
      },
    });

    await creditDealerIfDelivered(device);

    // Panel personeli her durum değişikliğinde WhatsApp gönderimini onaylar/reddeder
    // (bkz. yonetici-paneli.html addStatusEntry) — açıkça false gelmediği sürece
    // (ör. bu alanı göndermeyen eski/harici çağıranlar için) gönderim yapılır.
    if (sendWhatsapp !== false) {
      await sendStatusWhatsapp(device, device.customer, status);
    }

    res.json(device);
  } catch (e) {
    next(e);
  }
});

// PATCH /api/devices/:id/diagnosis-items — "Arıza Tespiti ve Onay" kartındaki
// "Düzenle" akışı: durum, statusHistory ve WhatsApp bildirimine DOKUNMADAN arıza
// kalemlerini/görselleri düzeltmek için (bkz. yonetici-paneli.html saveDiagnosisEdit).
// PATCH /:id/status'un aksine (ki orada tüm kalemler silinip yeniden oluşturulur ve
// TÜM onay bilgisi sıfırlanır — kasıtlı, çünkü o akış gerçek bir yeniden tanı/yeniden
// bildirimdir), burada her kalem id'siyle eşleştirilir: içeriği değişmeyen kalemlerin
// müşteri/bayi onayı korunur, yalnızca açıklaması/fiyatı fiilen değişen ya da yeni
// eklenen kalemlerin onayı sıfırlanır.
router.patch('/:id/diagnosis-items', async (req, res, next) => {
  try {
    const schema = z.object({
      diagnosisItems: z.array(z.object({
        id: z.string().uuid().optional(),
        description: z.string().min(1),
        price: z.number().nonnegative(),
      })).max(20),
      diagnosisImages: z.array(dataUrlImage).max(4).optional(),
    });
    const { diagnosisItems, diagnosisImages } = schema.parse(req.body);

    const existing = await prisma.diagnosisItem.findMany({ where: { deviceId: req.params.id } });
    const existingById = new Map(existing.map((it) => [it.id, it]));
    const keepIds = new Set();

    const device = await prisma.$transaction(async (tx) => {
      for (const it of diagnosisItems) {
        const prev = it.id ? existingById.get(it.id) : null;
        if (prev) {
          keepIds.add(prev.id);
          const changed = prev.description !== it.description || Number(prev.price) !== it.price;
          await tx.diagnosisItem.update({
            where: { id: prev.id },
            data: changed
              ? { description: it.description, price: it.price, approved: null, respondedBy: null, respondedAt: null, respondNote: null }
              : { description: it.description, price: it.price },
          });
        } else {
          await tx.diagnosisItem.create({
            data: { deviceId: req.params.id, description: it.description, price: it.price },
          });
        }
      }
      const toDelete = existing.filter((it) => !keepIds.has(it.id)).map((it) => it.id);
      if (toDelete.length) {
        await tx.diagnosisItem.deleteMany({ where: { id: { in: toDelete } } });
      }

      return tx.device.update({
        where: { id: req.params.id },
        data: {
          diagnosisText: diagnosisItems.map((it) => it.description).join(', '),
          estimatedPrice: diagnosisItems.reduce((s, it) => s + it.price, 0),
          ...(diagnosisImages ? { diagnosisImages } : {}),
        },
        include: { customer: true, diagnosisItems: { orderBy: { createdAt: 'asc' } } },
      });
    });

    res.json(device);
  } catch (e) {
    next(e);
  }
});

// PATCH /api/devices/:id/details — durum/geçmiş etkilenmeden cihaza özel bilgileri
// (şifre, IMEI, kargo adresi vb.) düzenler — bkz. yonetici-paneli.html "Müşteri
// Bilgilerini Düzenle" kutusu (saveCustomerEdit).
router.patch('/:id/details', async (req, res, next) => {
  try {
    const schema = z.object({
      model: z.string().min(1).optional(),
      backupPhone: z.string().optional(),
      imeiSerial: z.string().optional(),
      devicePassword: z.string().optional(),
      issueDescription: z.string().min(1).optional(),
      isCargo: z.boolean().optional(),
      cargoAddress: z.string().optional(),
    });
    const data = schema.parse(req.body);
    const device = await prisma.device.update({
      where: { id: req.params.id },
      data,
      include: { customer: true, diagnosisItems: { orderBy: { createdAt: 'asc' } } },
    });
    res.json(device);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/notes — durumu değiştirmeden serbest metin not ekler
router.post('/:id/notes', async (req, res, next) => {
  try {
    const { note } = z.object({ note: z.string().min(1) }).parse(req.body);
    const device = await prisma.device.findUniqueOrThrow({ where: { id: req.params.id } });
    const entry = await prisma.deviceStatusHistory.create({
      data: { deviceId: device.id, status: device.status, note, changedByEmployeeId: req.user.sub },
      include: { changedByEmployee: true },
    });
    res.status(201).json(entry);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/invoice — ödeme sonrası fatura PDF'i ekler/değiştirir
router.post('/:id/invoice', async (req, res, next) => {
  try {
    const { invoicePdf } = z.object({ invoicePdf: dataUrlPdf }).parse(req.body);
    const device = await prisma.device.update({
      where: { id: req.params.id },
      data: { invoicePdf, invoiceUploadedAt: new Date() },
    });
    await prisma.deviceStatusHistory.create({
      data: { deviceId: device.id, status: device.status, note: 'Fatura (PDF) yüklendi', changedByEmployeeId: req.user.sub },
    });
    res.json(device);
  } catch (e) {
    next(e);
  }
});

// DELETE /api/devices/:id/invoice — yüklenen fatura PDF'ini kaldırır
router.delete('/:id/invoice', async (req, res, next) => {
  try {
    const device = await prisma.device.update({
      where: { id: req.params.id },
      data: { invoicePdf: null, invoiceUploadedAt: null },
    });
    res.json(device);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/send-invoice-whatsapp — yüklü fatura PDF'ini WhatsApp'tan
// belge olarak gönderir. Yalnızca panelde bu butona basıldığında tetiklenir,
// otomatik durum bildirimlerinden bağımsızdır.
router.post('/:id/send-invoice-whatsapp', async (req, res, next) => {
  try {
    const device = await prisma.device.findUnique({
      where: { id: req.params.id },
      include: { customer: true },
    });
    if (!device) return res.status(404).json({ error: 'Cihaz bulunamadı' });
    if (!device.invoicePdf) return res.status(400).json({ error: 'Yüklenmiş bir fatura yok' });

    const base64 = device.invoicePdf.split(',')[1];
    const pdfBuffer = Buffer.from(base64, 'base64');
    const filename = `Fatura-${device.trackingCode}.pdf`;

    const message = await sendDocumentWhatsapp({
      device,
      customer: device.customer,
      pdfBuffer,
      filename,
      templateEnvKey: 'WHATSAPP_TEMPLATE_INVOICE',
      bodyParams: [device.customer.fullName, device.model],
      templateType: 'INVOICE',
    });
    res.json(message);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/google-review-whatsapp — "⭐ Google Yorum İste" butonu:
// onaylı WHATSAPP_TEMPLATE_GOOGLE_REVIEW şablonuyla müşteriden Google değerlendirmesi
// istemesini otomatik gönderir. Yalnızca panelde bu butona basıldığında tetiklenir,
// otomatik durum bildirimlerinden bağımsızdır.
router.post('/:id/google-review-whatsapp', async (req, res, next) => {
  try {
    const device = await prisma.device.findUnique({ where: { id: req.params.id }, include: { customer: true } });
    if (!device) return res.status(404).json({ error: 'Cihaz bulunamadı' });
    if (!device.customer.phone && !device.backupPhone) return res.status(400).json({ error: 'Müşterinin telefon numarası kayıtlı değil' });
    const result = await sendGoogleReviewRequest(device, device.customer);
    if (!result.ok) return res.status(502).json({ error: result.error || 'Mesaj gönderilemedi' });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/send-delivery-form-whatsapp — cihaz teslim formunu PDF
// olarak üretip WhatsApp'tan belge olarak gönderir. Yalnızca panelde bu butona
// basıldığında tetiklenir, otomatik durum bildirimlerinden bağımsızdır.
// SHIPPED (kargoya verildi) fiilen teslim sayıldığı için DELIVERED ile birlikte kabul edilir.
router.post('/:id/send-delivery-form-whatsapp', async (req, res, next) => {
  try {
    const device = await prisma.device.findUnique({
      where: { id: req.params.id },
      include: { customer: true, parts: true, payments: true, statusHistory: true },
    });
    if (!device) return res.status(404).json({ error: 'Cihaz bulunamadı' });
    if (!['SHIPPED', 'DELIVERED'].includes(device.status)) return res.status(400).json({ error: 'Cihaz henüz teslim edilmedi' });

    const [companyInfoSetting, companyLogoSetting] = await Promise.all([
      prisma.appSetting.findUnique({ where: { key: 'companyInfo' } }),
      prisma.appSetting.findUnique({ where: { key: 'companyLogo' } }),
    ]);
    const companyInfo = companyInfoSetting?.value || {};
    const companyLogo = companyLogoSetting?.value || null;

    const pdfBuffer = await buildDeliveryFormPdfBuffer(device, companyInfo, companyLogo);
    const filename = `Teslim-Formu-${device.trackingCode}.pdf`;

    const message = await sendDocumentWhatsapp({
      device,
      customer: device.customer,
      pdfBuffer,
      filename,
      templateEnvKey: 'WHATSAPP_TEMPLATE_DELIVERY_FORM',
      bodyParams: [device.customer.fullName, device.model],
      templateType: 'DELIVERY_FORM',
    });
    res.json(message);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/mark-approval-seen — yönetici paneli cihazı açtığında çağrılır;
// müşteri/bayinin arıza onayı/reddi ya da iade isteği sonrası "Cihazlar" başlığının
// yanındaki bildirim rozetini bu cihaz için kapatır (bkz. approvalSeenByStaff).
router.post('/:id/mark-approval-seen', async (req, res, next) => {
  try {
    const device = await prisma.device.update({
      where: { id: req.params.id },
      data: { approvalSeenByStaff: true },
    });
    res.json({ id: device.id, approvalSeenByStaff: device.approvalSeenByStaff });
  } catch (e) {
    next(e);
  }
});

// PATCH /api/devices/:id/assign — personel devri
router.patch('/:id/assign', async (req, res, next) => {
  try {
    const { employeeId } = z.object({ employeeId: z.string().uuid() }).parse(req.body);
    const device = await prisma.device.update({
      where: { id: req.params.id },
      data: { assignedEmployeeId: employeeId },
    });
    res.json(device);
  } catch (e) {
    next(e);
  }
});

// PATCH /api/devices/:id/dealer — kaydı başka bir bayinin hesabına aktar (veya bayiden çıkar)
router.patch('/:id/dealer', async (req, res, next) => {
  try {
    const { dealerId } = z.object({ dealerId: z.string().uuid().nullable() }).parse(req.body);
    const device = await prisma.device.update({
      where: { id: req.params.id },
      data: { dealerId },
      include: { customer: true, dealer: true },
    });
    await creditDealerIfDelivered(device);
    res.json(device);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/parts  — parça ekle (stoktan düşer)
router.post('/:id/parts', async (req, res, next) => {
  try {
    const schema = z.object({
      stockItemId: z.string().uuid().optional(),
      name: z.string().min(1),
      price: z.number().nonnegative(),
      cost: z.number().nonnegative().default(0),
      costUsd: z.number().nonnegative().optional(),
      vatMode: z.enum(['DAHIL', 'HARIC']).default('DAHIL'),
      warrantyMonths: z.number().int().nonnegative().default(0),
      supplierId: z.string().uuid().optional().nullable(),
      supplierCostCurrency: z.enum(['TRY', 'USD']).optional(),
    });
    const { supplierCostCurrency, ...input } = schema.parse(req.body);

    const part = await prisma.$transaction(async (tx) => {
      const created = await tx.devicePart.create({
        data: { deviceId: req.params.id, ...input, addedByEmployeeId: req.user.sub },
        include: { supplier: true, addedByEmployee: true },
      });
      if (input.stockItemId) {
        await tx.stockItem.update({
          where: { id: input.stockItemId },
          data: { quantity: { decrement: 1 } },
        });
        await tx.stockMovement.create({
          data: {
            stockItemId: input.stockItemId,
            deviceId: req.params.id,
            quantityChange: -1,
            reason: 'KULLANIM',
          },
        });
      }
      // Toptancı seçildiyse, girilen maliyet (girilen para birimi neyse o
      // hesaba — TL veya USD) o toptancının cari hesabına borç olarak işlenir.
      if (input.supplierId) {
        const currency = supplierCostCurrency === 'USD' ? 'USD' : 'TRY';
        const amount = currency === 'USD' ? Number(input.costUsd) : Number(input.cost);
        if (amount > 0) {
          const balanceField = currency === 'USD' ? 'currentBalanceUsd' : 'currentBalance';
          await tx.supplier.update({
            where: { id: input.supplierId },
            data: { [balanceField]: { increment: amount } },
          });
          await tx.supplierTransaction.create({
            data: { supplierId: input.supplierId, type: 'ALIM', currency, amount, description: input.name },
          });
        }
      }
      return created;
    });

    // Cihaz zaten Teslime Hazir/Kargoya Verildi/Teslim Edildi durumundaysa ve bir
    // bayiye aitse, yeni eklenen parca bayinin veresiye bakiyesine de yansisin.
    const device = await prisma.device.findUnique({ where: { id: req.params.id } });
    if (device) await creditDealerIfDelivered(device);

    res.status(201).json(part);
  } catch (e) {
    next(e);
  }
});

router.delete('/:id/parts/:partId', async (req, res, next) => {
  try {
    const part = await prisma.devicePart.findUnique({ where: { id: req.params.partId } });
    if (!part || part.deviceId !== req.params.id) {
      return res.status(404).json({ error: 'Kayıt bulunamadı' });
    }
    await prisma.devicePart.delete({ where: { id: req.params.partId } });
    // Parca silindiginde bayi veresiye tutari da guncel toplama gore duzelsin.
    const device = await prisma.device.findUnique({ where: { id: req.params.id } });
    if (device) await creditDealerIfDelivered(device);
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/payments
router.post('/:id/payments', async (req, res, next) => {
  try {
    const schema = z.object({
      amount: z.number().positive(),
      method: z.string().min(1),
      type: z.enum(['KAPORA', 'ARA_ODEME', 'FINAL']).default('ARA_ODEME'),
    });
    const input = schema.parse(req.body);
    // Nakit / Banka Hesabı ödemelerinde para Ödeal cihazından geçmediği için
    // fatura kendiliğinden kesilmiyor (Kredi Kartı cihazdan zaten otomatik
    // kesiyor; Sanal POS Ödeal'in D2D sepet API'sinin kapsamı dışında, ayrı
    // bir üründür — elle yüklenir) —
    // AMA Ödeal'e de hemen gönderilmiyor: ödeme 'TASLAK' durumunda oluşuyor,
    // personel panelin "Fatura" kartında açıklama/müşteri adı/tutarı gözden
    // geçirip gerekirse düzenleyip onaylayana kadar cihaza hiçbir istek gitmez
    // (bkz. POST .../approve-invoice altında).
    const needsAutoInvoice = isAutoInvoiceMethod(input.method);
    const payment = await prisma.payment.create({
      data: { deviceId: req.params.id, ...input, invoiceStatus: needsAutoInvoice ? 'TASLAK' : 'YOK' },
    });
    res.status(201).json(payment);
  } catch (e) {
    next(e);
  }
});

// PATCH /api/devices/:id/payments/:paymentId/invoice-draft — personel faturayı
// onaylamadan önce (TASLAK) ya da bir hatadan sonra tekrar denemeden önce (HATA)
// açıklama/müşteri adı/tutarı düzenleyip kaydeder. Ödeal'e hiçbir şey göndermez —
// sadece taslağı günceller, cihaza gönderme işi approve-invoice'ta.
// requireAdmin: fatura kesme yalnızca yöneticide — bkz. approve-invoice altındaki not.
router.patch('/:id/payments/:paymentId/invoice-draft', requireAdmin, async (req, res, next) => {
  try {
    const payment = await prisma.payment.findUnique({ where: { id: req.params.paymentId } });
    if (!payment || payment.deviceId !== req.params.id) {
      return res.status(404).json({ error: 'Ödeme kaydı bulunamadı' });
    }
    if (!['TASLAK', 'HATA'].includes(payment.invoiceStatus)) {
      return res.status(400).json({ error: 'Fatura zaten gönderildi/kesildi, taslak düzenlenemez' });
    }
    const input = invoiceDraftSchema.parse(req.body);
    const updated = await prisma.payment.update({ where: { id: payment.id }, data: input });
    res.json(updated);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/payments/:paymentId/approve-invoice — personel panelde
// faturayı (varsa düzenledikten sonra) onayladığında çağrılır: 'TASLAK'/'HATA'
// durumundaki bir ödemeyi 'BEKLIYOR'a çekip ANCAK O ZAMAN Ödeal'e sepet isteği
// gönderir (bkz. services/odeal.js requestInvoiceForPayment). Body ile son anda
// düzenlenen taslak alanları da (isteğe bağlı) tek istekte gönderilebilir —
// panel "Onayla ve Fatura Kes" butonunda ikisini birleştirip tek çağrı yapıyor.
// requireAdmin: gerçek fatura kesme (para/vergi sonucu doğuran işlem) sadece
// yöneticide — kısıtlı personel "Fatura Onayı" kartını panelde hiç görmüyor
// (bkz. yonetici-paneli.html odealInvoiceCard), ama uç nokta da ayrıca
// kilitli: biri doğrudan API'ye istek atsa bile yönetici değilse reddedilir.
router.post('/:id/payments/:paymentId/approve-invoice', requireAdmin, async (req, res, next) => {
  try {
    const payment = await prisma.payment.findUnique({ where: { id: req.params.paymentId } });
    if (!payment || payment.deviceId !== req.params.id) {
      return res.status(404).json({ error: 'Ödeme kaydı bulunamadı' });
    }
    if (!isAutoInvoiceMethod(payment.method)) {
      return res.status(400).json({ error: 'Bu ödeme yöntemi için otomatik fatura uygulanmıyor' });
    }
    if (!['TASLAK', 'HATA'].includes(payment.invoiceStatus)) {
      return res.status(400).json({ error: 'Bu ödemenin faturası zaten gönderilmiş/kesilmiş' });
    }
    const device = await prisma.device.findUnique({ where: { id: req.params.id }, include: { customer: true } });
    if (!device) return res.status(404).json({ error: 'Cihaz bulunamadı' });

    const draftEdits = invoiceDraftSchema.parse(req.body || {});

    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: { ...draftEdits, invoiceStatus: 'BEKLIYOR', invoiceError: null },
    });
    res.json(updated);
    // Yanıt gönderildikten sonra fire-and-forget — hata olursa odeal.js zaten
    // ödemeyi kendi içinde 'HATA'ya çekip logluyor, burada next(e) çağırıp
    // yanıt gönderildikten sonra ikinci kez cevap vermeye çalışmıyoruz.
    requestInvoiceForPayment(updated, device).catch((e) =>
      console.error(`[odeal] approve-invoice sırasında beklenmeyen hata (ödeme ${updated.id}): ${e.message}`)
    );
  } catch (e) {
    next(e);
  }
});

router.delete('/:id/payments/:paymentId', async (req, res, next) => {
  try {
    await prisma.payment.delete({ where: { id: req.params.paymentId } });
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    await prisma.device.delete({ where: { id: req.params.id } });
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

// --- iPhone USB inceleme raporları (masaüstü uygulaması / cihaz-tarayici/tara.py) ---

const inspectionSchema = z.object({
  stage: z.enum(['RECEIVED', 'DIAGNOSING', 'TESTING', 'READY', 'DELIVERED']).default('DIAGNOSING'),
  // tara.py çıktısı + personel girdileri. Yapısı tarayıcı sürümüyle değişebileceği için
  // burada yalnızca karşılaştırma için gereken alanları doğruluyoruz.
  data: z.object({
    cihaz: z.object({
      seriNo: z.string().max(64).nullable().optional(),
      imei1: z.string().max(32).nullable().optional(),
      imei2: z.string().max(32).nullable().optional(),
    }).passthrough(),
  }).passthrough(),
});

// POST /api/devices/panic-analysis — iPhone panic-full kaydını Claude ile yorumlatır.
// Masaüstü uygulaması dosyanın tamamını gönderir; sonuç panelde gösterilip tarama
// raporuna eklenir (burada saklanmaz). Her çağrı ücretli olduğu için personel başına
// sınırlı: 10 dakikada 20 istek.
const panicLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user.sub,
  message: { error: 'Çok fazla AI isteği — birkaç dakika sonra tekrar deneyin' },
});
const panicAnalysisSchema = z.object({
  metin: z.string().min(20).max(1_800_000), // express.json sınırı 2 MB
  model: z.string().max(100).optional(),
  iosSurumu: z.string().max(100).optional(),
  kuralYorumu: z.string().max(2000).optional(),
});
router.post('/panic-analysis', panicLimiter, async (req, res, next) => {
  try {
    const input = panicAnalysisSchema.parse(req.body);
    const sonuc = await panicAnalizEt(input);
    res.json(sonuc);
  } catch (e) {
    // Servisin bilerek yazdığı mesajlar (anahtar yok, AI yoğun vb.) panele ulaşsın —
    // errorHandler 5xx mesajlarını gizliyor.
    if (e && e.status && e.message && !(e instanceof z.ZodError)) return res.status(e.status).json({ error: e.message });
    next(e);
  }
});

// GET /api/devices/:id/inspections — bu cihaza ait raporlar (en yeni önce)
router.get('/:id/inspections', async (req, res, next) => {
  try {
    const list = await prisma.deviceInspection.findMany({
      where: { deviceId: req.params.id },
      orderBy: { createdAt: 'desc' },
      include: { createdByEmployee: { select: { id: true, name: true } } },
    });
    res.json(list);
  } catch (e) {
    next(e);
  }
});

// GET /api/devices/inspections/previous?serial=..&imei=.. — aynı seri no / IMEI ile
// daha önce alınmış en son rapor (bu cihaz kaydı dahil — ör. cihaz kabulde alınmış rapor).
// Panel, yeni taramayı kaydetmeden önce parça seri numaralarını bununla karşılaştırır.
// Cihaz kabulde henüz kayıt olmadığı için cihaz id'si gerekmez; eski /:id/... yolu da
// geriye dönük uyumluluk için duruyor.
router.get(['/inspections/previous', '/:id/inspections/previous'], async (req, res, next) => {
  try {
    const serial = typeof req.query.serial === 'string' ? req.query.serial.trim() : '';
    const imei = typeof req.query.imei === 'string' ? req.query.imei.trim() : '';
    const or = [];
    if (serial) or.push({ serialNumber: serial });
    if (imei) or.push({ imei1: imei }, { imei2: imei });
    if (!or.length) return res.json(null);
    const prev = await prisma.deviceInspection.findFirst({
      where: { OR: or },
      orderBy: { createdAt: 'desc' },
      omit: { reportImage: true },
      include: { device: { select: { id: true, trackingCode: true, receivedAt: true } } },
    });
    res.json(prev);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/:id/inspections — taramayı kaydeder
router.post('/:id/inspections', async (req, res, next) => {
  try {
    const { stage, data } = inspectionSchema.parse(req.body);
    if (JSON.stringify(data).length > 300_000) return res.status(413).json({ error: 'Rapor verisi çok büyük' });
    const device = await prisma.device.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!device) return res.status(404).json({ error: 'Cihaz bulunamadı' });
    const inspection = await prisma.deviceInspection.create({
      data: {
        deviceId: device.id,
        stage,
        serialNumber: data.cihaz.seriNo || null,
        imei1: data.cihaz.imei1 || null,
        imei2: data.cihaz.imei2 || null,
        data,
        createdByEmployeeId: req.user.sub,
      },
    });
    res.status(201).json(inspection);
  } catch (e) {
    next(e);
  }
});

// --- Ayrı Cihaz Analiz programı (analiz-programi/) ---
// Program taradığı cihazın IMEI/seri numarasıyla açık servis kaydı arar; bulursa raporu
// o kayda ekler (görsel, kaydın o anki aşamasının görsellerine), bulamazsa "bekleyen"
// olarak gönderir — panelde Cihaz Kabul ekranında listelenir.

const KAPALI_DURUMLAR = ['DELIVERED', 'RETURNED', 'CANCELLED'];
const ESLESME_SELECT = {
  id: true, trackingCode: true, model: true, imeiSerial: true, status: true, receivedAt: true,
  customer: { select: { fullName: true } },
  dealer: { select: { name: true } },
};
// Kaydın durumuna göre rapor görselinin ekleneceği alan
function gorselAlani(status) {
  if (status === 'RECEIVED') return 'intakeImages';
  if (status === 'TESTING' || status === 'READY') return 'readyImages';
  return 'diagnosingImages';
}
function kimlikListesi(q) {
  return [q.serial, q.imei1, q.imei2]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter((v) => v.length >= 8 && v.length <= 32);
}

// GET /api/devices/inspections/match?serial=..&imei1=..&imei2=.. — eşleşen açık kayıtlar
router.get('/inspections/match', async (req, res, next) => {
  try {
    const ids = kimlikListesi(req.query);
    if (!ids.length) return res.json([]);
    const list = await prisma.device.findMany({
      where: {
        status: { notIn: KAPALI_DURUMLAR },
        OR: ids.map((v) => ({ imeiSerial: { equals: v, mode: 'insensitive' } })),
      },
      orderBy: { receivedAt: 'desc' },
      take: 5,
      select: ESLESME_SELECT,
    });
    res.json(list);
  } catch (e) {
    next(e);
  }
});

// GET /api/devices/inspections/search?q=.. — IMEI eşleşmeyince personelin kaydı elle
// bulması için: takip kodu, müşteri adı, telefon veya IMEI ile açık kayıtlar
router.get('/inspections/search', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 64) : '';
    if (q.length < 2) return res.json([]);
    const or = [
      { trackingCode: { contains: q, mode: 'insensitive' } },
      { customer: { fullName: { contains: q, mode: 'insensitive' } } },
      { imeiSerial: { contains: q, mode: 'insensitive' } },
    ];
    const rakam = q.replace(/\D/g, '');
    if (rakam.length >= 4) or.push({ customer: { phone: { contains: rakam.slice(-10) } } });
    const list = await prisma.device.findMany({
      where: { status: { notIn: KAPALI_DURUMLAR }, OR: or },
      orderBy: { receivedAt: 'desc' },
      take: 10,
      select: ESLESME_SELECT,
    });
    res.json(list);
  } catch (e) {
    next(e);
  }
});

// GET /api/devices/inspections/pending — kayda bağlanmamış raporlar (son 30 gün, özet)
router.get('/inspections/pending', async (req, res, next) => {
  try {
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const list = await prisma.deviceInspection.findMany({
      where: { deviceId: null, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: {
        id: true, createdAt: true, serialNumber: true, imei1: true, imei2: true, data: true,
        createdByEmployee: { select: { name: true } },
      },
    });
    res.json(list.map((r) => ({
      id: r.id,
      createdAt: r.createdAt,
      serialNumber: r.serialNumber,
      imei1: r.imei1,
      imei2: r.imei2,
      urunTipi: r.data?.cihaz?.urunTipi || null,
      uyariSayisi: Array.isArray(r.data?.uyarilar) ? r.data.uyarilar.length : 0,
      inceleyen: r.createdByEmployee?.name || r.data?.personel?.inceleyen || null,
    })));
  } catch (e) {
    next(e);
  }
});

const standaloneSchema = z.object({
  deviceId: z.string().uuid().nullable().optional(),
  reportImage: dataUrlImage.refine((v) => v.length <= 1_500_000, 'Rapor görseli çok büyük'),
  data: inspectionSchema.shape.data,
});

// POST /api/devices/inspections/standalone — analiz programından rapor
router.post('/inspections/standalone', async (req, res, next) => {
  try {
    const { deviceId, reportImage, data } = standaloneSchema.parse(req.body);
    if (JSON.stringify(data).length > 300_000) return res.status(413).json({ error: 'Rapor verisi çok büyük' });
    const kimlik = {
      serialNumber: data.cihaz.seriNo || null,
      imei1: data.cihaz.imei1 || null,
      imei2: data.cihaz.imei2 || null,
    };

    if (!deviceId) {
      const inspection = await prisma.deviceInspection.create({
        data: { deviceId: null, stage: 'RECEIVED', ...kimlik, data, reportImage, createdByEmployeeId: req.user.sub },
        omit: { reportImage: true, data: true },
      });
      return res.status(201).json({ inspection, bekleyen: true });
    }

    const device = await prisma.device.findUnique({
      where: { id: deviceId },
      select: { id: true, status: true, trackingCode: true, imeiSerial: true, intakeImages: true, diagnosingImages: true, readyImages: true },
    });
    if (!device) return res.status(404).json({ error: 'Servis kaydı bulunamadı' });
    if (KAPALI_DURUMLAR.includes(device.status)) return res.status(409).json({ error: 'Bu servis kaydı kapanmış' });

    const alan = gorselAlani(device.status);
    const mevcut = Array.isArray(device[alan]) ? device[alan] : [];
    const gorselEklendi = mevcut.length < 4;
    const guncelle = {};
    if (gorselEklendi) guncelle[alan] = [...mevcut, reportImage];
    if (!device.imeiSerial && (kimlik.imei1 || kimlik.serialNumber)) guncelle.imeiSerial = kimlik.imei1 || kimlik.serialNumber;

    const [inspection] = await prisma.$transaction([
      prisma.deviceInspection.create({
        data: { deviceId: device.id, stage: device.status, ...kimlik, data, createdByEmployeeId: req.user.sub },
        omit: { data: true },
      }),
      ...(Object.keys(guncelle).length ? [prisma.device.update({ where: { id: device.id }, data: guncelle, select: { id: true } })] : []),
    ]);
    res.status(201).json({ inspection, bekleyen: false, trackingCode: device.trackingCode, status: device.status, gorselEklendi });
  } catch (e) {
    next(e);
  }
});

// GET /api/devices/inspections/:inspId — tek rapor (görsel dahil)
router.get('/inspections/:inspId', async (req, res, next) => {
  try {
    const r = await prisma.deviceInspection.findUnique({ where: { id: req.params.inspId } });
    if (!r) return res.status(404).json({ error: 'Rapor bulunamadı' });
    res.json(r);
  } catch (e) {
    next(e);
  }
});

// POST /api/devices/inspections/:inspId/attach { deviceId } — bekleyen raporu yeni kayda bağla
// (görseli panel, kabul formunda kaydın intakeImages alanıyla zaten gönderiyor)
router.post('/inspections/:inspId/attach', async (req, res, next) => {
  try {
    const { deviceId } = z.object({ deviceId: z.string().uuid() }).parse(req.body);
    const device = await prisma.device.findUnique({ where: { id: deviceId }, select: { id: true, status: true } });
    if (!device) return res.status(404).json({ error: 'Servis kaydı bulunamadı' });
    const sonuc = await prisma.deviceInspection.updateMany({
      where: { id: req.params.inspId, deviceId: null },
      data: { deviceId: device.id, stage: device.status, reportImage: null },
    });
    if (!sonuc.count) return res.status(409).json({ error: 'Rapor bulunamadı veya zaten bir kayda bağlı' });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

// DELETE /api/devices/inspections/:inspId — yalnızca bekleyen (kayda bağlanmamış) rapor silinir
router.delete('/inspections/:inspId', async (req, res, next) => {
  try {
    const sonuc = await prisma.deviceInspection.deleteMany({ where: { id: req.params.inspId, deviceId: null } });
    if (!sonuc.count) return res.status(404).json({ error: 'Bekleyen rapor bulunamadı' });
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

module.exports = router;
