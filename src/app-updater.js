// One-click app updates: the installed exe replaces itself with the newest installer.
// The app reads manifest.json from DESKTOP_UPDATE_URL (written to update-config.json by sync-env.js; the backend
// keeps it current when a super admin uploads an installer). manifest.exe names the newest installer:
//   { version, url (relative to manifest.json), sha256, size, notes }
// apply() downloads that installer, checks its sha256, runs it silently (the NSIS installer removes the old version
// and installs the new one in the same folder), and quits so the installer can replace the files. The installer
// relaunches the app when it is done (--force-run). Orders saved offline live in userData, which the installer
// leaves alone.
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { app, net } = require("electron");

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // the POS can stay open for days
const STALL_MS = 60 * 1000; // a download that receives nothing for this long has failed
const BUNDLED_DIR = path.join(__dirname, "..", "dist");

let checking = false;
let applying = false;
const state = { status: "idle", error: null, lastChecked: null, latest: null, progress: 0 };

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function manifestUrl() {
  const config = readJson(path.join(__dirname, "..", "update-config.json"));
  return (config && config.manifestUrl) || "";
}

/** -1 / 0 / 1 for "1.0.1"-style versions */
function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/** The installer swaps the installed app, so it only works from an installed Windows build (not portable / dev). */
function canSelfUpdate() {
  return process.platform === "win32" && app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE;
}

/** build stamp + release of the screens inside this exe (reported at login so the super admin sees versions) */
function bundledScreens() {
  const info = readJson(path.join(BUNDLED_DIR, "renderer-version.json")) || {};
  return { version: Number(info.version) || 0, release: info.release || null };
}

/** everything the "App & Updates" screen shows (see fyndyneDesktop.updates in preload.js) */
function getInfo() {
  const screens = bundledScreens();
  return {
    enabled: !!manifestUrl(),
    canUpdate: canSelfUpdate(),
    shellVersion: app.getVersion(),
    current: { version: screens.version, label: String(screens.version || "-"), release: screens.release },
    latestVersion: state.latest ? state.latest.version : null,
    notes: state.latest ? state.latest.notes : "",
    status: state.status,
    progress: state.progress,
    error: state.error,
    lastChecked: state.lastChecked,
  };
}

/** Reads the manifest. status afterwards: idle (up to date) | available | error. Never downloads. */
async function checkForUpdate() {
  const url = manifestUrl();
  if (!url || checking || applying) return getInfo();
  checking = true;
  state.status = "checking";
  state.error = null;
  try {
    const res = await net.fetch(url, { cache: "no-store", signal: AbortSignal.timeout(30 * 1000) });
    if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
    const manifest = await res.json();
    state.lastChecked = new Date().toISOString();
    const exe = manifest.exe;
    if (exe && exe.version && exe.url && exe.sha256 && compareVersions(exe.version, app.getVersion()) > 0) {
      state.latest = { version: String(exe.version), url: new URL(exe.url, url).toString(), sha256: exe.sha256, notes: exe.notes || "" };
      state.status = "available";
    } else {
      state.latest = null;
      state.status = "idle";
    }
  } catch (error) {
    state.status = "error";
    state.error = error.message;
    console.warn(`[app-updater] update check failed: ${error.message}`);
  } finally {
    checking = false;
  }
  return getInfo();
}

/** streams the installer to a temp file, reporting progress, and returns its path once the checksum matches */
async function downloadInstaller(latest) {
  // the installer is run on this PC: never take it over a connection that can be tampered with
  if (new URL(latest.url).protocol !== "https:") throw new Error("installer address is not https");
  const stalled = new AbortController();
  let stallTimer;
  const alive = () => { clearTimeout(stallTimer); stallTimer = setTimeout(() => stalled.abort(new Error("the download stopped, check the internet and try again")), STALL_MS); };
  alive();
  try {
    return await receiveInstaller(latest, stalled.signal, alive);
  } finally {
    clearTimeout(stallTimer);
  }
}

async function receiveInstaller(latest, signal, alive) {
  const res = await net.fetch(latest.url, { cache: "no-store", signal });
  if (!res.ok) throw new Error(`installer HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;

  const dir = path.join(os.tmpdir(), "fyndyne-admin-update");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `FYNDYNE-Admin-Setup-${latest.version}.exe`);

  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(file);
  let received = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    alive();
    hash.update(value);
    received += value.length;
    if (!out.write(value)) await new Promise((resolve) => out.once("drain", resolve));
    if (total) state.progress = Math.min(99, Math.round((received / total) * 100));
  }
  await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));

  if (hash.digest("hex") !== latest.sha256) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error("installer checksum mismatch");
  }
  return file;
}

/**
 * Downloads the newest installer and starts it silently. `beforeQuit` closes the local server and the SQLite file;
 * the app exits right after so the installer can replace it.
 */
async function applyUpdate(beforeQuit) {
  if (applying) return getInfo();
  if (!canSelfUpdate()) throw new Error("This copy of the app cannot update itself. Install the FYNDYNE Admin setup file instead.");
  if (!state.latest) await checkForUpdate();
  if (!state.latest) throw new Error("No update available");

  applying = true;
  state.status = "downloading";
  state.progress = 0;
  state.error = null;
  try {
    const installer = await downloadInstaller(state.latest);
    state.status = "installing";
    state.progress = 100;
    // /S silent; --updated + --force-run: keep the user's settings and start the app again when done
    const child = spawn(installer, ["/S", "--updated", "--force-run"], { detached: true, stdio: "ignore" });
    child.unref();
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      setTimeout(resolve, 1000); // the installer is running; let go of the app files
    });
    if (beforeQuit) await beforeQuit();
    app.exit(0);
  } catch (error) {
    applying = false;
    state.status = "error";
    state.error = error.message;
    console.warn(`[app-updater] update failed: ${error.message}`);
    throw error;
  }
  return getInfo();
}

function startUpdateChecks() {
  const background = () => checkForUpdate();
  background();
  setInterval(background, CHECK_INTERVAL_MS).unref();
}

module.exports = { startUpdateChecks, checkForUpdate, applyUpdate, getInfo, BUNDLED_DIR };
