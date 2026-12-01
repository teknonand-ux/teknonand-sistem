// Web sitesinden alınan randevular için saat kuralları (teknonand.com/destek/randevu/).
// Panelden elle girilen randevular bu kurallara tabi değildir ama içinde bulundukları saati "dolu" yapar.

const AYAR = {
  // gün numarası (0 = Pazar … 6 = Cumartesi) => [açılış, kapanış]. Listede olmayan gün kapalıdır.
  saatler: {
    1: ['09:00', '20:00'], 2: ['09:00', '20:00'], 3: ['09:00', '20:00'],
    4: ['09:00', '20:00'], 5: ['09:00', '20:00'], 6: ['09:00', '20:00'],
  },
  aralikDk: 30, // randevu aralığı
  kapasite: 1, // aynı saate alınabilecek randevu sayısı
  ileriGun: 14, // bugünden itibaren kaç gün sonrasına randevu verilir
  enErkenDk: 120, // en az kaç dakika sonrasına alınabilir
};

// Türkiye 2016'dan beri yaz saati uygulamıyor: sabit UTC+3. Sunucu saat diliminden bağımsız çalışır.
const OFSET = '+03:00';
const OFSET_MS = 3 * 60 * 60 * 1000;
const GUN_MS = 24 * 60 * 60 * 1000;

// Tatil günleri: Railway'de APPOINTMENT_CLOSED_DATES="2027-01-01,2027-04-23" biçiminde tanımlanır.
function kapaliGunler() {
  return (process.env.APPOINTMENT_CLOSED_DATES || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** Verilen anın İstanbul'daki tarihi: "YYYY-MM-DD" */
function istanbulTarihi(an) {
  return new Date(an.getTime() + OFSET_MS).toISOString().slice(0, 10);
}

const dakika = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const saatYazi = (d) => `${String(Math.floor(d / 60)).padStart(2, '0')}:${String(d % 60).padStart(2, '0')}`;

/** Bir günde alınabilecek saatler (doluluk hesaba katılmaz): [{ saat: "09:00", an: Date }] */
function gununSaatleri(tarih, simdi = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tarih)) return [];
  const gunBasi = new Date(`${tarih}T00:00:00Z`);
  if (Number.isNaN(gunBasi.getTime()) || gunBasi.toISOString().slice(0, 10) !== tarih) return [];
  const bugun = new Date(`${istanbulTarihi(simdi)}T00:00:00Z`);
  const fark = Math.round((gunBasi - bugun) / GUN_MS);
  if (fark < 0 || fark > AYAR.ileriGun) return [];
  const calisma = AYAR.saatler[gunBasi.getUTCDay()];
  if (!calisma || kapaliGunler().includes(tarih)) return [];

  const esik = simdi.getTime() + AYAR.enErkenDk * 60 * 1000;
  const sonuc = [];
  for (let d = dakika(calisma[0]); d + AYAR.aralikDk <= dakika(calisma[1]); d += AYAR.aralikDk) {
    const an = new Date(`${tarih}T${saatYazi(d)}:00${OFSET}`);
    if (an.getTime() >= esik) sonuc.push({ saat: saatYazi(d), an });
  }
  return sonuc;
}

/** [an, an + aralık) dilimine düşen randevu sayısı (panelden 14:10 girilen kayıt 14:00 dilimini doldurur) */
function dilimdekiSayi(an, doluAnlar) {
  const bas = an.getTime();
  const son = bas + AYAR.aralikDk * 60 * 1000;
  return doluAnlar.filter((d) => d.getTime() >= bas && d.getTime() < son).length;
}

/** Doluluk sorgusu için zaman aralığı */
function pencere(simdi = new Date()) {
  const bas = new Date(`${istanbulTarihi(simdi)}T00:00:00${OFSET}`);
  return { bas, son: new Date(bas.getTime() + (AYAR.ileriGun + 1) * GUN_MS) };
}

/** Siteye gönderilen liste. Yalnızca tarih/saat ve boş/dolu bilgisi içerir, müşteri bilgisi içermez. */
function uygunGunler(doluAnlar, simdi = new Date()) {
  const { bas } = pencere(simdi);
  const gunler = [];
  for (let i = 0; i <= AYAR.ileriGun; i += 1) {
    const tarih = istanbulTarihi(new Date(bas.getTime() + i * GUN_MS));
    const saatler = gununSaatleri(tarih, simdi).map((s) => [s.saat, dilimdekiSayi(s.an, doluAnlar) < AYAR.kapasite]);
    if (saatler.some((s) => s[1])) gunler.push({ date: tarih, slots: saatler });
  }
  return { today: istanbulTarihi(simdi), days: gunler };
}

module.exports = { AYAR, gununSaatleri, dilimdekiSayi, pencere, uygunGunler };
