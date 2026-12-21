// Teknonand Servis — masaüstü uygulaması.
//
// Yönetici panelini (GitHub Pages'teki canlı sürüm) açar ve panele `window.teknonandAgent`
// köprüsünü verir (bkz. preload.js). Panel bu köprüyü görünce "İnceleniyor" aşamasında
// "📱 Cihazı Tara" butonunu gösterir:
//   - tara()            -> USB ile bağlı iPhone'u ../cihaz-tarayici/tara.py ile tarar
//   - edevletImei(imei) -> e-Devlet IMEI sorgusunu ayrı pencerede yapar, sonucu ve ekran
//                          görüntüsünü döndürür (güvenlik kodu çıkarsa personel girer)
//
// Geliştirme: `npm start -- --yerel` paneli bu repodaki yonetici-paneli.html'den açar.
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const edevlet = require('./edevlet');

// Windows başka pencerelerin altında kalan pencereyi boyamayı bırakır; e-Devlet
// penceresinin ekran görüntüsü (capturePage) o zaman takılıyor/UnknownVizError veriyor.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const YEREL = process.argv.includes('--yerel');
const PANEL_URL = process.env.TEKNONAND_PANEL_URL || 'https://teknonand-ux.github.io/teknonand-sistem/yonetici-paneli.html';
const PANEL_FILE = path.join(__dirname, '..', 'yonetici-paneli.html');
const TARAYICI_DIR = process.env.TEKNONAND_TARAYICI_DIR || path.join(__dirname, '..', 'cihaz-tarayici');

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 860,
    icon: path.join(__dirname, '..', 'icon-512.png'),
    title: 'Teknonand Servis',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Panelin açtığı http(s) bağlantıları (wa.me, kargo takip, WhatsApp Web) normal
  // tarayıcıda açılsın; data:/blob: (ör. fatura PDF) köprüsüz ayrı pencerede.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        autoHideMenuBar: true,
        webPreferences: { preload: undefined, contextIsolation: true, nodeIntegration: false, sandbox: true },
      },
    };
  });

  if (YEREL) {
    mainWindow.loadFile(PANEL_FILE);
  } else {
    // GitHub Pages paneli 10 dk önbellekletiyor (max-age=600); yeni sürüm yayınlandıktan
    // hemen sonra açılınca eski panel gelmesin diye HTTP önbelleğini temizleyip
    // sayfayı önbelleksiz istiyoruz (oturum/giriş bilgisi silinmez).
    mainWindow.webContents.session.clearCache()
      .catch(() => {})
      .then(() => mainWindow.loadURL(PANEL_URL, { extraHeaders: 'Cache-Control: no-cache\nPragma: no-cache\n' }));
  }
}

// Köprü yalnızca ana pencerenin ana çerçevesinden çağrılabilir.
function yetkiliMi(event) {
  return mainWindow && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame;
}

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
  return edevlet.sorgula(imei, mainWindow);
});

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

