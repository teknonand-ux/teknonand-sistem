// Panele yalnızca bu fonksiyonlar açılır (Node/Electron API'lerine erişim yok).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('teknonandAgent', {
  surum: '1.1.0',
  tara: () => ipcRenderer.invoke('tara'),
  edevletImei: (imei) => ipcRenderer.invoke('edevlet-imei', imei),
  panicMetni: (seriNo, dosya) => ipcRenderer.invoke('panic-metni', seriNo, dosya),
});
