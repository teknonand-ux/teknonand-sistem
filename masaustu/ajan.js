// iPhone tarama köprüsünün ana süreç tarafı — hem Teknonand Servis (masaustu/main.js)
// hem ayrı Cihaz Analiz programı (analiz-programi/main.js) bunu kullanır.
// Pencere tarafındaki karşılığı preload.js (window.teknonandAgent).
const { ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const edevlet = require('./edevlet');

const TARAYICI_DIR = process.env.TEKNONAND_TARAYICI_DIR || path.join(__dirname, '..', 'cihaz-tarayici');

function pythonYolu() {
  const venv = path.join(TARAYICI_DIR, '.venv', 'Scripts', 'python.exe');
  return fs.existsSync(venv) ? venv : 'python';
}

function hataMesaji(ham) {
  const s = String(ham || '');
  if (/NoDeviceConnected|Device is not connected/i.test(s)) return 'iPhone bağlı değil. Kabloyu takıp telefonun kilidini açın.';
  if (/PairingDialogResponsePending|NotPaired|UserDeniedPairing|PasswordProtected|InvalidHostID/i.test(s)) {
    return "Telefonda 'Bu Bilgisayara Güven' onayı bekleniyor. Telefonun kilidini açıp 'Güven' deyin, sonra tekrar tarayın.";
  }
  if (/ConnectionFailed|usbmux|Apple Mobile Device/i.test(s)) return 'iPhone sürücüsüne bağlanılamadı. iTunes / Apple Devices kurulu ve açık mı?';
  return s || 'Bilinmeyen hata';
}

// getMainWindow: köprüyü yalnızca bu pencerenin ana çerçevesi çağırabilir
function kur(getMainWindow) {
  const yetkiliMi = (event) => {
    const w = getMainWindow();
    return w && event.sender === w.webContents && event.senderFrame === w.webContents.mainFrame;
  };

  ipcMain.handle('tara', async (event) => {
    if (!yetkiliMi(event)) throw new Error('Yetkisiz');
    const script = path.join(TARAYICI_DIR, 'tara.py');
    if (!fs.existsSync(script)) return { ok: false, hata: `Tarayıcı bulunamadı: ${script}` };
    return new Promise((resolve) => {
      execFile(pythonYolu(), [script], {
        timeout: 180000, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      }, (err, stdout, stderr) => {
        let json = null;
        try { json = JSON.parse(stdout); } catch (e) { /* aşağıda ele alınıyor */ }
        if (json && !json._hata && !err) return resolve({ ok: true, rapor: json });
        const ham = (json && json._hata) || stderr || (err && err.message) || '';
        console.error('[tara]', ham);
        resolve({ ok: false, hata: hataMesaji(ham), ham: String(ham).slice(0, 500) });
      });
    });
  });

  // AI incelemesi için panic-full dosyasının tam metni (tara.py taramada raporlar/panic/ altına yazar)
  ipcMain.handle('panic-metni', async (event, seriNo, dosya) => {
    if (!yetkiliMi(event)) throw new Error('Yetkisiz');
    if (!/^[\w-]+$/.test(String(seriNo || '')) || !/^[\w.-]+$/.test(String(dosya || ''))) return { ok: false, hata: 'Geçersiz dosya' };
    const script = path.join(TARAYICI_DIR, 'tara.py');
    return new Promise((resolve) => {
      execFile(pythonYolu(), [script, '--panic-oku', seriNo, dosya], {
        timeout: 30000, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      }, (err, stdout) => {
        if (err) {
          let h = err.message;
          try { h = JSON.parse(stdout)._hata || h; } catch (e) { /* düz hata */ }
          return resolve({ ok: false, hata: h });
        }
        resolve({ ok: true, metin: stdout });
      });
    });
  });

  ipcMain.handle('edevlet-imei', async (event, imei) => {
    if (!yetkiliMi(event)) throw new Error('Yetkisiz');
    return edevlet.sorgula(imei, getMainWindow());
  });
}

module.exports = { kur };
