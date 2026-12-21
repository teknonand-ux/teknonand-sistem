// e-Devlet IMEI sorgusu (turkiye.gov.tr/imei-sorgulama) — gerçek pencerede açılır, IMEI
// yazılıp gönderilir, sonuç görünene kadar beklenir; metin + ekran görüntüsü döner.
const { BrowserWindow, shell } = require('electron');

const EDEVLET_URL = 'https://www.turkiye.gov.tr/imei-sorgulama';

// e-Devlet sayfası sonucu kendi JavaScript'iyle (sıra/bekleme ekranından sonra) getirir;
// bu yüzden gerçek bir pencerede açıp sonucun görünmesini bekliyoruz.
const EDEVLET_OKU_JS = `(() => {
  const vis = (el) => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const bekliyor = [...document.querySelectorAll('.asyncRequired, .progressContainer, .asyncText')].some(vis);
  const icerik = document.querySelector('#contentStart') || document.querySelector('main') || document.body;
  const kopya = icerik.cloneNode(true);
  // "Önerilen hizmetler" (Kayıp/Çalıntı İhbar vb. bağlantılar), paylaş butonları ve
  // breadcrumb sonucu yorumlarken yanıltmasın.
  kopya.querySelectorAll('nav, .breadcrumbs, .share, .shareContainer, .relatedServices, .suggestedServices, script, style').forEach(e => e.remove());
  [...kopya.querySelectorAll('*')].forEach(e => {
    if (/^\\s*ÖNERİLEN HİZMETLER/i.test(e.textContent || '') && e.children.length < 40 && e.parentElement) e.remove();
  });
  const metin = (kopya.innerText || kopya.textContent || '').replace(/\\n{3,}/g, '\\n\\n').trim();
  const hata = [...document.querySelectorAll('.errorContainer, .fieldError, .warningContainer')].filter(vis).map(e => e.innerText.trim()).join(' | ');
  const sonucAsamasi = /submit/.test(location.search) || /2\\s*\\.\\s*aşamadasınız/i.test(document.body.innerText);
  return { bekliyor, metin, hata, sonucAsamasi, url: location.href };
})()`;

// Sonuç tablosu: IMEI / Durum / Kaynak / Sorgu Tarihi / Marka/Model (etiket satırı + değer satırı)
function alanlar(metin) {
  const satirlar = (metin || '').split('\n').map((x) => x.trim()).filter(Boolean);
  const al = (etiket) => {
    const i = satirlar.findIndex((x) => x.toLocaleLowerCase('tr-TR') === etiket);
    return i >= 0 && satirlar[i + 1] ? satirlar[i + 1] : null;
  };
  return { durumMetni: al('durum'), kaynak: al('kaynak'), markaModel: al('marka/model'), sorguTarihi: al('sorgu tarihi') };
}

function edevletDurum(metin) {
  const t = (metin || '').toLocaleLowerCase('tr-TR');
  // "Kayıp/çalıntı kaydı bulunmamaktadır" gibi olumsuz cümleler kayıp sayılmasın
  const kayipOlumsuz = /(kayıp|çalıntı)[^.\n]{0,60}(bulunmamaktadır|bulunmamakta|yoktur|değildir|bulunamadı)/.test(t);
  if (!kayipOlumsuz && /kayıp|çalıntı/.test(t)) return 'KAYIP_CALINTI';
  if (/kayıtlı değil|kayıtsız|kayıt dışı|kaçak|bulunamadı|kayıt bulunmamaktadır|sistemde yer almamaktadır/.test(t)) return 'KAYITSIZ';
  if (/kayıtlı|kayıt edilmiş|ithal edilmiş|yasal/.test(t)) return 'KAYITLI';
  return 'BILINMIYOR';
}

async function sorgula(imei, parent) {
  imei = String(imei || '').replace(/\D/g, '');
  if (imei.length !== 15) return { ok: false, hata: 'IMEI 15 haneli olmalı' };

  const win = new BrowserWindow({
    width: 1100, height: 860, ...(parent ? { parent } : {}), title: `e-Devlet IMEI Sorgulama — ${imei}`,
    autoHideMenuBar: true,
    webPreferences: { partition: 'edevlet', contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });

  return new Promise((resolve) => {
    let bitti = false;
    let gonderildi = false;
    const bitir = (sonuc) => {
      if (bitti) return;
      bitti = true;
      clearInterval(timer);
      clearTimeout(zamanAsimi);
      resolve(sonuc);
      // Personel sonucu görsün diye pencere kısa süre açık kalır.
      setTimeout(() => { if (!win.isDestroyed()) win.close(); }, 2500);
    };

    win.on('closed', () => bitir({ ok: false, hata: 'e-Devlet penceresi kapatıldı' }));

    win.webContents.on('did-finish-load', async () => {
      if (gonderildi || win.isDestroyed()) return;
      if (!/imei-sorgulama/.test(win.webContents.getURL())) return;
      gonderildi = true;
      try {
        await win.webContents.executeJavaScript(`(() => {
          const i = document.getElementById('txtImei');
          if (!i) return false;
          i.value = ${JSON.stringify(imei)};
          i.dispatchEvent(new Event('input', { bubbles: true }));
          // Güvenlik kodu alanı varsa otomatik göndermiyoruz — personel tamamlasın.
          const captcha = document.querySelector('input[name*="captcha" i], img[src*="captcha" i], .g-recaptcha');
          if (captcha) { (document.querySelector('input[name*="captcha" i]') || i).focus(); return 'captcha'; }
          const b = document.querySelector('form[name="mainForm"] input[type="submit"], form[name="mainForm"] button[type="submit"]');
          if (b) b.click(); else i.form && i.form.submit();
          return true;
        })()`);
      } catch (e) { /* sayfa değişti — yoklama devam eder */ }
    });

    let mesgul = false; // önceki yoklama (ör. ekran görüntüsü) bitmeden yenisi başlamasın
    const timer = setInterval(async () => {
      if (win.isDestroyed() || mesgul || bitti) return;
      mesgul = true;
      try {
        const r = await win.webContents.executeJavaScript(EDEVLET_OKU_JS);
        if (!r.sonucAsamasi || r.bekliyor) return;
        if (/teknik aksaklık|tamamlanamadı/i.test(r.metin) && !/kayıt/i.test(r.metin.replace(/teknik aksaklık[^\n]*/gi, ''))) {
          return bitir({ ok: false, hata: 'e-Devlet: teknik aksaklık nedeniyle sorgu tamamlanamadı. Biraz sonra tekrar deneyin.' });
        }
        // Yalnızca sonuç tablosunu (IMEI/Durum/Kaynak/.../uyarı notu) kırp — tam sayfa
        // görüntüsünde tablo rapora küçülünce okunmuyor. Bulunamazsa tam sayfa.
        // 1) tabloyu bul, işaretle, (yumuşak kaydırmayı atlayarak) görünür alana getir
        const bulundu = await win.webContents.executeJavaScript(`(() => {
          const adaylar = [...document.querySelectorAll('div, section, form, dl, table')].filter((e) => {
            const t = e.innerText || '';
            return /\\bDurum\\b/.test(t) && /Kaynak/.test(t) && /Marka\\/Model/.test(t) && e.offsetWidth > 0;
          });
          if (!adaylar.length) return false;
          const el = adaylar.sort((a, b) => a.offsetWidth * a.offsetHeight - b.offsetWidth * b.offsetHeight)[0];
          el.setAttribute('data-tkn-sonuc', '1');
          document.documentElement.style.scrollBehavior = 'auto';
          window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 180, behavior: 'instant' }); // üstteki sabit başlık çubuğunun altına
          return true;
        })()`).catch(() => false);
        // 2) kaydırma oturup sayfa boyandıktan sonra konumu ölç
        let alan = null;
        if (bulundu) {
          await new Promise((res) => setTimeout(res, 500));
          alan = await win.webContents.executeJavaScript(`(() => {
            const r = document.querySelector('[data-tkn-sonuc]').getBoundingClientRect();
            const x = Math.max(0, Math.floor(r.left) - 12), y = Math.max(0, Math.floor(r.top) - 12);
            return { x, y, width: Math.min(Math.ceil(r.width) + 24, window.innerWidth - x),
                     height: Math.min(Math.ceil(r.height) + 24, window.innerHeight - y) };
          })()`).catch(() => null);
          if (alan && (alan.width < 100 || alan.height < 60)) alan = null;
        }
        // Ekran görüntüsü alınamazsa (pencere küçültülmüş/örtülü — UnknownVizError) sonuç
        // yine de döner; görüntü sadece rapordaki kanıt.
        let ekranGoruntusu = null;
        try {
          if (!win.isVisible() || win.isMinimized()) { win.restore(); win.show(); }
          const img = await Promise.race([
            win.webContents.capturePage(alan || undefined),
            new Promise((_, rej) => setTimeout(() => rej(new Error('4 sn zaman aşımı')), 4000)),
          ]);
          const kucuk = img.getSize().width > 900 ? img.resize({ width: 900 }) : img;
          if (!kucuk.isEmpty()) ekranGoruntusu = 'data:image/jpeg;base64,' + kucuk.toJPEG(70).toString('base64');
        } catch (e) { console.error('[edevlet] ekran görüntüsü alınamadı:', e.message); }
        const f = alanlar(r.metin);
        bitir({
          ok: true,
          imei,
          durum: edevletDurum(f.durumMetni || r.metin),
          ...f,
          metin: r.metin.slice(0, 2000),
          ekranGoruntusu,
          sorguZamani: new Date().toISOString(),
        });
      } catch (e) {
        if (process.env.EDEVLET_DEBUG) console.error('[edevlet]', e.message);
      } finally {
        mesgul = false;
      }
    }, 1200);

    const zamanAsimi = setTimeout(() => bitir({ ok: false, hata: 'e-Devlet yanıt vermedi (90 sn). Pencereden sonucu kontrol edin.' }), 90000);

    win.loadURL(EDEVLET_URL);
  });
}

module.exports = { sorgula, edevletDurum, alanlar };
