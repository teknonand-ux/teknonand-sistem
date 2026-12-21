// Teknonand Cihaz Analiz — teknik servis programından ayrı, yalnızca iPhone USB inceleme
// programı. Arayüz bu klasördeki index.html (yerel; internetten panel yüklemez), rapor
// ekranı ve görseli ../cihaz-analiz-ortak.js (panelle ortak). Tarama köprüsü
// ../masaustu/ajan.js + ../masaustu/preload.js (servis programıyla aynı).
// Rapor backend'e gönderilir: IMEI'si eşleşen açık servis kaydına eklenir ya da
// servis programında Cihaz Kabul ekranında "gelen raporlar" listesine düşer.
const { app, BrowserWindow, shell } = require('electron');
const path = require('path');
const ajan = require('../masaustu/ajan');

// e-Devlet penceresinin ekran görüntüsü için (bkz. masaustu/main.js)
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 900,
    icon: path.join(__dirname, '..', 'icon-512.png'),
    title: 'Teknonand Cihaz Analiz',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'masaustu', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // claude.ai vb. bağlantılar normal tarayıcıda açılsın
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Yerel sayfadan başka yere gidilmesin
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

ajan.kur(() => mainWindow);

// Aynı anda iki kopya açılmasın (ikisi aynı USB cihazı okumaya çalışır)
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });
  app.whenReady().then(createWindow);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
