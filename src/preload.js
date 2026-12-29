// The app runs as a straight web wrapper with no general Node/Electron API surface exposed to the
// renderer. The only bridges are:
//   - fyndyneOffline: the POS offline store - named operations on the local SQLite database (offline/offline-store.js)
//   - fyndyneDesktop: silent printing (receipts / KOT), the list of installed printers, driver paper sizes and
//     Bluetooth printers paired with this PC (no separate printer service needed), and the
//     "App & Updates" bridge (check, one-click update)
// used by fyndyne-admin/src/offline when running inside this desktop app.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("fyndyneOffline", {
  call: (name, args) => ipcRenderer.invoke("offline-store", name, args),
});

contextBridge.exposeInMainWorld("fyndyneDesktop", {
  printHtml: (html, options) => ipcRenderer.invoke("desktop-print", html, options),
  // Windows only: receipt text drawn like the website's printer service does (printing/receipt-printer.js)
  ...(process.platform === "win32" ? { printText: (job) => ipcRenderer.invoke("desktop-print-text", job) } : {}),
  listPrinters: () => ipcRenderer.invoke("desktop-printers"),
  printerCapabilities: (printerName) => ipcRenderer.invoke("desktop-printer-capabilities", printerName),
  listBluetooth: () => ipcRenderer.invoke("desktop-bluetooth-list"),
  printBluetooth: (job) => ipcRenderer.invoke("desktop-bluetooth-print", job),
  updates: {
    getInfo: () => ipcRenderer.invoke("desktop-update-info"),
    check: () => ipcRenderer.invoke("desktop-update-check"),
    apply: () => ipcRenderer.invoke("desktop-update-apply"),
  },
});
