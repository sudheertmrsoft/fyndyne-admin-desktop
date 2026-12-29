const { app, BrowserWindow, shell, ipcMain, dialog } = require("electron");
const path = require("path");
const express = require("express");
const offlineStore = require("./offline/offline-store");
const { printHtmlSilently, warmUp: warmUpPrinting, closeAll: closePrintWindows } = require("./printing/silent-print");
const { createReceiptPrinter } = require("./printing/receipt-printer");
const printerHost = require("./printing/printer-host");
const appUpdater = require("./app-updater");
const appLog = require("./app-log");
const { isSafeExternalUrl, isOwnUrl, reloadLimiter, closeQuestion } = require("./window-guard");

const PORT = 47821; // fixed local port for the embedded static server

// Production build of fyndyne-admin bundled in the exe (copied at build time - see scripts/copy-dist.js).
// Updating replaces the whole exe (app-updater.js), so there is no separate downloaded frontend.
const distDir = appUpdater.BUNDLED_DIR;
let mainWindow;
let server;
// Windows: KOTs and bills print the way the website's printer service does; Linux / macOS use silent-print.js
const receiptPrinter = process.platform === "win32" ? createReceiptPrinter({ defaultPrinter: defaultPrinterName }) : null;
let closing = false; // true once closing was agreed (or Windows is shutting down): do not ask again

// index.html must never come from the HTTP cache, or an updated app would keep loading the old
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

/** a crashed or frozen page is loaded again; saved orders are in SQLite, so nothing is lost with it */
function keepPageAlive(window) {
  const mayReload = reloadLimiter();
  const recover = (reason) => {
    if (closing || window.isDestroyed()) return;
    console.error(`[window] ${reason}`);
    if (mayReload()) { setTimeout(() => { if (!window.isDestroyed()) window.loadURL(`http://127.0.0.1:${PORT}`); }, 1000); return; }
    const choice = dialog.showMessageBoxSync(window, {
      type: "error", title: "FYNDYNE Admin", buttons: ["Try again", "Close the app"], defaultId: 0, cancelId: 0,
      message: "The screen keeps stopping.", detail: "Orders already saved on this PC are safe. If this goes on, contact the Fyndyne support team.",
    });
    if (choice === 0) window.loadURL(`http://127.0.0.1:${PORT}`);
    else { closing = true; window.close(); }
  };
  window.webContents.on("render-process-gone", (_event, details) => { if (details.reason !== "clean-exit") recover(`page process gone: ${details.reason} (${details.exitCode})`); });
  window.webContents.on("did-fail-load", (_event, code, text, url, isMainFrame) => {
    // -3 = the load was replaced by another one
    if (isMainFrame && code !== -3) recover(`page did not load: ${text} (${code}) ${url}`);
  });

  let asking = false;
  window.on("unresponsive", async () => {
    if (asking || closing) return;
    asking = true;
    console.error("[window] page not responding");
    const { response } = await dialog.showMessageBox(window, {
      type: "warning", title: "FYNDYNE Admin", buttons: ["Wait", "Reload the screen"], defaultId: 0, cancelId: 0,
      message: "The screen is not responding.", detail: "Reloading clears an order that is still being typed. Orders already saved are safe.",
    });
    asking = false;
    if (response === 1 && !window.isDestroyed()) window.webContents.forcefullyCrashRenderer(); // -> render-process-gone -> reload
  });
}

/** orders that are not on the server yet: say so before the app is closed for the day */
function askBeforeClose(window) {
  let asking = false;
  // Windows is shutting down or signing out: never hold it up
  window.on("session-end", () => { closing = true; });
  window.on("close", async (event) => {
    if (closing) return;
    event.preventDefault();
    if (asking) return;
    asking = true;
    let question = null;
    try {
      // a store that does not answer must not keep the window open
      const stats = await Promise.race([offlineStore.call("outbox.stats", {}), new Promise((resolve) => setTimeout(resolve, 2000, null))]);
      question = stats && closeQuestion(stats);
    } catch { /* store not available: nothing to warn about */ }
    if (question && !window.isDestroyed()) {
      const { response } = await dialog.showMessageBox(window, {
        type: "warning", title: "FYNDYNE Admin", buttons: ["Keep open", "Close anyway"], defaultId: 0, cancelId: 0, ...question,
      });
      if (response === 0) { asking = false; return; }
    }
    closing = true;
    if (!window.isDestroyed()) window.close();
  });
}

function createWindow() {
  closing = false;
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: "FYNDYNE Admin",
    icon: path.join(__dirname, "..", "build", process.platform === "darwin" ? "icon.icns" : "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false, // offline orders keep syncing while the window is minimised
    },
  });

  mainWindow.setMenuBarVisibility(false);
  keepPageAlive(mainWindow);
  askBeforeClose(mainWindow);
  printerHost.registerDevicePickers(mainWindow, (origin) => origin === `http://127.0.0.1:${PORT}`);
  mainWindow.loadURL(`http://127.0.0.1:${PORT}`);

  // Open any target="_blank" / window.open() links in the OS default browser
  // instead of inside the app window (e.g. maps links, payment provider pages).
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  // Block in-window navigation away from our local server to any external
  // http(s) origin — send those to the OS browser instead.
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isOwnUrl(url, PORT)) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) shell.openExternal(url);
  });

  mainWindow.on("closed", () => {
    closePrintWindows();
    mainWindow = null;
  });
}

/** only our own page (served from the embedded local server) may use the desktop IPC channels */
function assertOwnPage(event) {
  if (!event.senderFrame || !isOwnUrl(event.senderFrame.url, PORT)) {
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

async function defaultPrinterName() {
  const printers = mainWindow ? await mainWindow.webContents.getPrintersAsync() : [];
  return printers.find((p) => p.isDefault)?.name;
}

function registerPrintIpc() {
  ipcMain.handle("desktop-print", (event, html, options) => {
    assertOwnPage(event);
    if (typeof html !== "string" || html.length > 500000) throw new Error("Invalid print document");
    return printHtmlSilently(html, options || {});
  });

  ipcMain.handle("desktop-print-text", (event, job) => {
    assertOwnPage(event);
    if (!receiptPrinter) return { ok: false, sent: false, reason: "Not available on this computer." };
    return receiptPrinter.print(job);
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

  appLog.start(app.getPath("userData"));
  console.log(`[app] FYNDYNE Admin ${app.getVersion()} started (${process.platform} ${process.getSystemVersion()})`);
  // an unexpected error in the background (printer, network) is logged; the POS stays open
  process.on("uncaughtException", (error) => console.error("[app] uncaught error", error));
  process.on("unhandledRejection", (error) => console.error("[app] unhandled rejection", error));

  app.whenReady().then(async () => {
    try {
      const recovery = await offlineStore.open(app.getPath("userData"));
      if (recovery) {
        console.error("[offline-store] rebuilt after damage", recovery);
        dialog.showMessageBoxSync({
          type: "warning", title: "FYNDYNE Admin", buttons: ["OK"],
          message: "The offline database on this PC was damaged and has been rebuilt.",
          detail: `Please compare today's offline bills with the list under the connection badge. The damaged file was kept for support:\n${recovery.damaged_file}`,
        });
      }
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
    // the hidden HTML print window is only kept ready where it is the normal way to print
    if (!receiptPrinter || !(await receiptPrinter.warmUp())) warmUpPrinting();
  });
}

app.on("window-all-closed", () => {
  if (server) server.close();
  // closes the database cleanly in the worker; the quit waits for it (3 s at most)
  // (on macOS too: the local server and the database are closed, so the app can not stay open without a window)
  offlineStore.close().catch(() => {}).finally(() => app.quit());
});
