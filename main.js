const { app, BrowserWindow, shell, ipcMain, dialog } = require("electron");
const path = require("path");
const express = require("express");
const offlineStore = require("./offline-store");
const { printHtmlSilently, warmUp: warmUpPrinting, closeAll: closePrintWindows } = require("./silent-print");
const printerHost = require("./printer-host");
const appUpdater = require("./app-updater");

const PORT = 47821; // fixed local port for the embedded static server

// Production build of fyndyne-admin bundled in the exe (copied at build time - see copy-dist.js).
// Updating replaces the whole exe (app-updater.js), so there is no separate downloaded frontend.
const distDir = appUpdater.BUNDLED_DIR;
let mainWindow;
let server;

// index.html must never come from the HTTP cache, or a downloaded frontend would keep loading the old
// hashed assets. The assets themselves have content hashes, so they can be cached.
function noCacheIndex(res) {
  res.setHeader("Cache-Control", "no-cache");
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const staticApp = express();
    staticApp.use(express.static(distDir, {
      setHeaders: (res, filePath) => {
        if (path.basename(filePath) === "index.html") noCacheIndex(res);
      },
    }));
    // SPA fallback: BrowserRouter needs every unknown path to resolve to index.html
    staticApp.get("*", (req, res) => {
      noCacheIndex(res);
      res.sendFile(path.join(distDir, "index.html"));
    });

    server = staticApp.listen(PORT, "127.0.0.1", resolve);
    // listen() reports a busy port as an 'error' event, not through the callback
    server.on("error", reject);
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: "FYNDYNE Admin",
    icon: path.join(__dirname, "build", process.platform === "darwin" ? "icon.icns" : "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  printerHost.registerDevicePickers(mainWindow, (origin) => origin === `http://127.0.0.1:${PORT}`);
  mainWindow.loadURL(`http://127.0.0.1:${PORT}`);

  // Open any target="_blank" / window.open() links in the OS default browser
  // instead of inside the app window (e.g. maps links, payment provider pages).
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  // Block in-window navigation away from our local server to any external
  // http(s) origin — send those to the OS browser instead.
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const target = new URL(url);
    if (target.hostname !== "127.0.0.1") {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on("closed", () => {
    closePrintWindows();
    mainWindow = null;
  });
}

/** only our own page (served from the embedded local server) may use the desktop IPC channels */
function assertOwnPage(event) {
  const sender = new URL(event.senderFrame.url);
  if (sender.hostname !== "127.0.0.1" || sender.port !== String(PORT)) {
    throw new Error("Desktop API access denied");
  }
}

// POS offline mode: the renderer reads/writes its local SQLite store through this single channel.
function registerOfflineStoreIpc() {
  ipcMain.handle("offline-store", (event, name, args) => {
    assertOwnPage(event);
    return offlineStore.call(name, args);
  });
}

function registerPrintIpc() {
  ipcMain.handle("desktop-print", (event, html, options) => {
    assertOwnPage(event);
    if (typeof html !== "string" || html.length > 500000) throw new Error("Invalid print document");
    return printHtmlSilently(html, options || {});
  });

  ipcMain.handle("desktop-printers", async (event) => {
    assertOwnPage(event);
    if (!mainWindow) return [];
    const printers = await mainWindow.webContents.getPrintersAsync();
    return printers.map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!p.isDefault }));
  });

  // Driver paper sizes and Bluetooth printers: built in, so no separate printer service is needed on this PC.
  ipcMain.handle("desktop-printer-capabilities", (event, printerName) => {
    assertOwnPage(event);
    return printerHost.printerCapabilities(printerName);
  });
  ipcMain.handle("desktop-bluetooth-list", (event) => {
    assertOwnPage(event);
    return printerHost.listBluetooth();
  });
  ipcMain.handle("desktop-bluetooth-print", (event, job) => {
    assertOwnPage(event);
    return printerHost.printBluetooth(job);
  });
}

// "App & Updates" screen: check, and one-click update (download the newest installer, run it, quit).
function registerUpdateIpc() {
  ipcMain.handle("desktop-update-info", (event) => {
    assertOwnPage(event);
    return appUpdater.getInfo();
  });
  ipcMain.handle("desktop-update-check", (event) => {
    assertOwnPage(event);
    return appUpdater.checkForUpdate();
  });
  ipcMain.handle("desktop-update-apply", (event) => {
    assertOwnPage(event);
    // returns once the installer has started; the app then exits. Close the local server and the SQLite file cleanly first.
    return appUpdater.applyUpdate(async () => {
      if (server) server.close();
      await offlineStore.close();
    });
  });
}

// Only one copy of the app may run: a second one would clash on the fixed port and write to the same SQLite file.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    try {
      await offlineStore.open(app.getPath("userData"));
    } catch (error) {
      dialog.showErrorBox("FYNDYNE Admin", `The offline database could not be opened. Offline orders are unavailable.

${error.message}`);
    }
    registerOfflineStoreIpc();
    registerPrintIpc();
    registerUpdateIpc();

    try {
      await startStaticServer();
    } catch (error) {
      dialog.showErrorBox("FYNDYNE Admin", `Could not start on port ${PORT} (${error.code || error.message}). Close any other copy of FYNDYNE Admin and try again.`);
      app.quit();
      return;
    }
    createWindow();
    appUpdater.startUpdateChecks();
    warmUpPrinting();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on("window-all-closed", () => {
  if (server) server.close();
  // closes the database cleanly in the worker; the quit waits for it (3 s at most)
  offlineStore.close().finally(() => { if (process.platform !== "darwin") app.quit(); });
});
