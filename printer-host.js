// Printer features the web app normally gets from the separate Fyndyne printer service (fyndyne-printer, Windows only), built into the
// desktop app (Windows, Ubuntu/Linux, macOS) so a PC with only this app installed - online or offline - can set up and use its printers:
//   - paper sizes / printable width reported by the Windows driver
//   - Bluetooth printers paired with this PC (listing + raw ESC/POS over their serial port)
//   - device pickers for the web app's USB (WebUSB) and Bluetooth LE (Web Bluetooth) printers
// Nothing here needs the internet.
const { spawn } = require("child_process");
const { dialog } = require("electron");
const { open } = require("fs/promises");
const path = require("path");
const posix = require("./printer-host-posix");

// Windows drives its queues and Bluetooth through printer-host.ps1; Linux and macOS use CUPS / BlueZ (printer-host-posix.js).
const isWindows = process.platform === "win32";

// Packaged: electron-builder copies the script next to the app (extraResources); dev: it sits beside this file.
const scriptPath = () => {
  const packaged = path.join(process.resourcesPath || "", "printer-host.ps1");
  return require("fs").existsSync(packaged) ? packaged : path.join(__dirname, "printer-host.ps1");
};

function run(action, input) {
  return new Promise((resolve, reject) => {
    if (!isWindows) {
      reject(new Error("This printer feature is only available on Windows."));
      return;
    }
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath(), action], { windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("Printer operation timed out. Check the printer and try again.")); }, 30000);
    child.stdout.on("data", (data) => { out += data; });
    child.stderr.on("data", (data) => { err += data; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) { reject(new Error(err.trim().split("\n")[0] || "Printer operation failed")); return; }
      try { resolve(JSON.parse(out.replace(/^﻿/, ""))); } catch (error) { reject(error); }
    });
    child.stdin.end(input ? JSON.stringify(input) : "");
  });
}

/** Paper sizes, custom forms and default paper of a Windows printer queue, as its driver reports them. */
function printerCapabilities(printerName) {
  if (typeof printerName !== "string" || !printerName.trim() || printerName.length > 300) throw new Error("Choose a printer");
  if (!isWindows) return posix.printerCapabilities(printerName);
  return run("capabilities", { printerName });
}

/** Bluetooth devices paired with this PC: { name, address, connected, port, printable }. */
async function listBluetooth() {
  if (!isWindows) return posix.listBluetooth();
  const devices = await run("bluetooth");
  for (const device of devices) if (device.printable && device.port) btPorts.set(device.address.toUpperCase(), device.port);
  return devices;
}

// Same fast path as the printer service: the address -> COM port answer is cached and the port stays open between
// receipts (a PowerShell lookup costs ~5 s and a fresh open makes Windows reconnect the printer).
const btPorts = new Map();   // address -> COM port
const btHandles = new Map(); // COM port -> { file, timer }
const BT_IDLE_MS = 10 * 60 * 1000;
let btQueue = Promise.resolve();

function closeBtHandle(port) {
  const entry = btHandles.get(port);
  if (!entry) return;
  btHandles.delete(port);
  clearTimeout(entry.timer);
  entry.file.close().catch(() => {});
}

async function btHandle(port) {
  let entry = btHandles.get(port);
  if (!entry) {
    entry = { file: await open(`\\\\.\\${port}`, "w"), timer: null };
    btHandles.set(port, entry);
  }
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => closeBtHandle(port), BT_IDLE_MS);
  entry.timer.unref();
  return entry.file;
}

async function btPortFor(address, refresh) {
  const key = address.toUpperCase();
  if (!refresh && btPorts.has(key)) return btPorts.get(key);
  await listBluetooth();
  return btPorts.get(key);
}

async function writeBluetooth({ address, data }) {
  if (!isWindows) return posix.writeBluetooth({ address, data });
  const bytes = Buffer.from(data, "base64");
  let port = await btPortFor(address, false);
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (!port) break;
    try {
      const file = await btHandle(port);
      for (let offset = 0; offset < bytes.length; offset += 1024) await file.write(bytes, offset, Math.min(1024, bytes.length - offset));
      return { status: "queued", transport: "bluetooth-serial", port };
    } catch {
      // Stale handle (printer off/asleep) or wrong cached port: reopen once with a fresh lookup
      closeBtHandle(port);
      if (attempt === 1) port = await btPortFor(address, true);
    }
  }
  // Last resort: the slower PowerShell route reports a precise error (not paired, port busy, ...)
  return run("bluetooth-print", { address, data });
}

/** Raw ESC/POS bytes (base64) to a Classic Bluetooth printer paired with this PC. One job at a time. */
function printBluetooth(job) {
  if (!job || typeof job.address !== "string" || !/^[0-9A-Fa-f]{12}$/.test(job.address) || typeof job.data !== "string" || !job.data) {
    throw new Error("Invalid Bluetooth receipt");
  }
  if (job.data.length > 400000) throw new Error("Receipt too large");
  const task = btQueue.then(() => writeBluetooth(job));
  btQueue = task.catch(() => {});
  return task;
}

/**
 * Lets the web app's navigator.usb / navigator.bluetooth work in this window. Electron shows no picker by itself, so the
 * user chooses the printer in a small native dialog; USB devices the user already allowed stay allowed after a restart
 * (the web app reconnects to its saved printer without asking again).
 */
function registerDevicePickers(mainWindow, isOwnPage) {
  const session = mainWindow.webContents.session;

  session.setPermissionCheckHandler((_contents, permission, origin) => !["usb", "bluetooth"].includes(permission) || isOwnPage(origin));
  session.setDevicePermissionHandler((details) => ["usb", "bluetooth"].includes(details.deviceType) && isOwnPage(details.origin));

  const choose = async (title, labels) => {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: "question",
      title,
      message: title,
      detail: labels.length ? "Switch the printer on, then choose it." : "No device found. Check that the printer is switched on and connected.",
      buttons: [...labels.slice(0, 8), "Cancel"],
      cancelId: Math.min(labels.length, 8),
      noLink: true,
    });
    return response < Math.min(labels.length, 8) ? response : -1;
  };

  session.on("select-usb-device", async (event, details, callback) => {
    event.preventDefault();
    try {
      const list = details.deviceList || [];
      const index = await choose("Choose the USB printer", list.map((d) => `${d.productName || "USB device"} (${d.vendorId.toString(16)}:${d.productId.toString(16)})`));
      callback(index >= 0 ? list[index].deviceId : undefined);
    } catch {
      callback(undefined);
    }
  });

  // Web Bluetooth reports devices as they are discovered: wait for the scan to settle, then ask once.
  let pending = null;
  mainWindow.webContents.on("select-bluetooth-device", (event, deviceList, callback) => {
    event.preventDefault();
    if (pending) {
      pending.list = deviceList;
      pending.callback = callback;
      return;
    }
    pending = { list: deviceList, callback };
    setTimeout(async () => {
      const { list, callback: done } = pending;
      try {
        const index = await choose("Choose the Bluetooth printer", list.map((d) => d.deviceName || d.deviceId));
        done(index >= 0 ? list[index].deviceId : "");
      } catch {
        done("");
      } finally {
        pending = null;
      }
    }, 4000);
  });
}

module.exports = { printerCapabilities, listBluetooth, printBluetooth, registerDevicePickers };
