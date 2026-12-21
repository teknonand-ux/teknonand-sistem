// Panele yalnızca bu iki fonksiyon açılır (Node/Electron API'lerine erişim yok).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('teknonandAgent', {
  surum: '1.0.0',
  tara: () => ipcRenderer.invoke('tara'),
  edevletImei: (imei) => ipcRenderer.invoke('edevlet-imei', imei),
});
