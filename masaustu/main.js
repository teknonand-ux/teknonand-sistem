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
const { app, BrowserWindow, shell } = require('electron');
const path = require('path');
const ajan = require('./ajan');

// Windows başka pencerelerin altında kalan pencereyi boyamayı bırakır; e-Devlet
// penceresinin ekran görüntüsü (capturePage) o zaman takılıyor/UnknownVizError veriyor.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const YEREL = process.argv.includes('--yerel');
const PANEL_URL = process.env.TEKNONAND_PANEL_URL || 'https://teknonand-ux.github.io/teknonand-sistem/yonetici-paneli.html';
const PANEL_FILE = path.join(__dirname, '..', 'yonetici-paneli.html');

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

// tara / panic-metni / edevlet-imei köprüsü (ortak: ajan.js)
ajan.kur(() => mainWindow);

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

