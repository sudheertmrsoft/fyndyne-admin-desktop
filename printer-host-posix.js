// Linux (Ubuntu, Debian, Fedora, ...) and macOS side of printer-host.js. Windows uses printer-host.ps1; here the same
// answers come from CUPS (paper sizes of a print queue) and from BlueZ / macOS Bluetooth (paired receipt printers).
// Everything is read-only discovery plus one raw write for Bluetooth, and needs no internet.
const { execFile, spawn } = require("child_process");
const fs = require("fs");
const { open } = require("fs/promises");

const MM_PER_INCH = 25.4;
const MM_PER_POINT = MM_PER_INCH / 72;

function exec(file, args, { timeout = 15000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        if (error.code === "ENOENT") reject(new Error(`"${file}" is not installed on this computer.`));
        else reject(new Error((stderr || error.message).trim().split("\n")[0]));
        return;
      }
      resolve(stdout);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const round1 = (value) => Math.round(value * 10) / 10;

/**
 * Width/height in mm of a CUPS/PPD media name, or null when the name does not carry a size.
 * Handles: A4, Letter, Legal, A5..., 80x297mm, 3.15x11in, X58MMY210MM, RP80x297, w226h226 (points), Custom.58x200mm.
 */
function parseMediaName(rawName) {
  const name = String(rawName).trim();
  const key = name.toLowerCase();
  const sheets = {
    a3: [297, 420], a4: [210, 297], a5: [148, 210], a6: [105, 148],
    b4: [250, 353], b5: [176, 250], letter: [215.9, 279.4], legal: [215.9, 355.6],
    executive: [184.2, 266.7], tabloid: [279.4, 431.8], statement: [139.7, 215.9],
  };
  const sheet = key.replace(/\.(fullbleed|borderless)$/, "").replace(/^(iso_|na_)/, "").match(/^(a[3-6]|b[45]|letter|legal|executive|tabloid|statement)\b/);
  if (sheet) return { widthMm: sheets[sheet[1]][0], heightMm: sheets[sheet[1]][1] };

  const points = key.match(/^w(\d+(?:\.\d+)?)h(\d+(?:\.\d+)?)$/);
  if (points) return { widthMm: round1(Number(points[1]) * MM_PER_POINT), heightMm: round1(Number(points[2]) * MM_PER_POINT) };

  // X58MMY210MM (Star/Epson CUPS drivers): width and length in mm
  const xy = key.match(/x(\d+(?:\.\d+)?)mmy(\d+(?:\.\d+)?)mm/);
  if (xy) return { widthMm: Number(xy[1]), heightMm: Number(xy[2]) };

  // 80x297mm, 3.15x11in, RP80x297, 58mmx3276mm, 80mm (width only: a roll)
  const pair = key.match(/(\d+(?:\.\d+)?)\s*(mm|in|cm)?\s*x\s*(\d+(?:\.\d+)?)\s*(mm|in|cm)?/);
  if (pair) {
    const unit = pair[4] || pair[2] || "mm";
    const factor = unit === "in" ? MM_PER_INCH : unit === "cm" ? 10 : 1;
    return { widthMm: round1(Number(pair[1]) * factor), heightMm: round1(Number(pair[3]) * factor) };
  }
  const widthOnly = key.match(/^(?:custom\.)?(\d+(?:\.\d+)?)\s*mm$/);
  if (widthOnly) return { widthMm: Number(widthOnly[1]), heightMm: 0 };
  return null;
}

/** Parses `lpoptions -p NAME -l` into the paper sizes of the queue. */
function parsePaperOptions(text) {
  const line = String(text).split("\n").find((entry) => /^(PageSize|PageRegion|media)\b/.test(entry));
  if (!line) return { papers: [], defaultName: null };
  const values = line.slice(line.indexOf(":") + 1).trim().split(/\s+/).filter(Boolean);
  const papers = [];
  let defaultName = null;
  for (const value of values) {
    const isDefault = value.startsWith("*");
    const name = value.replace(/^\*/, "");
    if (isDefault) defaultName = name;
    const isCustomEntry = /^custom/i.test(name);
    const size = parseMediaName(name);
    if (!size) continue;
    // Roll forms have no real length: a very long one (>= 15 in), or one without a length
    const continuous = size.heightMm === 0 || size.heightMm >= 381 || /roll|continuous/i.test(name);
    papers.push({
      name,
      widthMm: size.widthMm,
      heightMm: continuous ? 0 : size.heightMm,
      kind: "Custom",
      custom: isCustomEntry || continuous,
      continuous,
    });
  }
  return { papers, defaultName };
}

/** Paper sizes and default paper of a CUPS queue, in the same shape printer-host.ps1 returns. */
async function printerCapabilities(printerName) {
  const [options, status] = await Promise.all([
    exec("lpoptions", ["-p", printerName, "-l"]),
    exec("lpstat", ["-p", printerName, "-l"]).catch(() => ""),
  ]);
  const { papers, defaultName } = parsePaperOptions(options);
  const defaultPaper = papers.find((paper) => paper.name === defaultName) || papers[0] || null;
  const driverName = (status.match(/Make and model:\s*(.+)/i) || status.match(/Description:\s*(.+)/i) || [])[1];
  return {
    name: printerName,
    driverName: driverName ? driverName.trim() : "",
    port: "",
    papers,
    defaultPaper,
    // CUPS does not report the hardware margin; the admin app falls back to its own table for common roll widths.
    printableWidthMm: 0,
    hardMarginXmm: 0,
  };
}

// ---- Bluetooth ----------------------------------------------------------------------------------------------------

const toAddress = (value) => value.replace(/[:\-]/g, "").toUpperCase();
const toColonAddress = (address) => address.match(/.{2}/g).join(":");

async function listBluetoothLinux() {
  let output;
  try {
    output = await exec("bluetoothctl", ["devices", "Paired"]);
  } catch (error) {
    // BlueZ before 5.65 only knows "paired-devices"
    output = await exec("bluetoothctl", ["paired-devices"]).catch(() => { throw error; });
  }
  const devices = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^Device\s+((?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2})\s+(.*)$/);
    if (!match) continue;
    const info = await exec("bluetoothctl", ["info", match[1]]).catch(() => "");
    // A receipt printer exposes the Serial Port Profile (UUID 1101); phones and headsets do not.
    const printable = /UUID:.*(Serial Port|00001101-)/i.test(info);
    devices.push({
      name: match[2].trim(),
      address: toAddress(match[1]),
      connected: /Connected:\s*yes/i.test(info),
      port: printable ? "rfcomm" : null,
      printable,
    });
  }
  return devices;
}

async function listBluetoothMac() {
  const json = JSON.parse(await exec("system_profiler", ["SPBluetoothDataType", "-json"], { timeout: 30000 }));
  const root = (json.SPBluetoothDataType || [])[0] || {};
  const groups = [...(root.device_connected || []), ...(root.device_not_connected || [])];
  const ports = fs.existsSync("/dev") ? fs.readdirSync("/dev").filter((entry) => entry.startsWith("cu.")) : [];
  const devices = [];
  for (const group of groups) {
    for (const [name, info] of Object.entries(group)) {
      const address = toAddress(String(info.device_address || ""));
      if (!/^[0-9A-F]{12}$/.test(address)) continue;
      // macOS creates /dev/cu.<device name> for every paired Serial Port Profile device
      const compact = name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
      const port = ports.find((entry) => entry.replace(/^cu\./, "").replace(/[^A-Za-z0-9]/g, "").toLowerCase() === compact);
      devices.push({
        name,
        address,
        connected: String(info.device_connected || "").toLowerCase() === "attrib_yes",
        port: port ? `/dev/${port}` : null,
        printable: Boolean(port),
      });
    }
  }
  return devices;
}

// ---- USB serial (CDC) printers ------------------------------------------------------------------------------------
// Receipt printers that show up as a serial port (/dev/ttyACM0 on Linux, /dev/cu.usbmodem* on macOS; COM3 on Windows) cannot be
// claimed by WebUSB because the OS driver owns them, so they are listed with the paired devices and written like a serial port.

const SERIAL_PORT_PATTERN = process.platform === "darwin" ? /^cu\.(usbmodem|usbserial)/ : /^tty(ACM|USB)\d+$/;

// The web app identifies a device by a 12-hex address; derive a stable one from the port so a saved printer is found again.
const serialAddress = (port) => require("crypto").createHash("md5").update(port).digest("hex").slice(0, 12).toUpperCase();

function listSerialPrinters() {
  if (!fs.existsSync("/dev")) return [];
  return fs.readdirSync("/dev")
    .filter((entry) => SERIAL_PORT_PATTERN.test(entry))
    .sort()
    .map((entry) => ({
      name: `USB serial printer (${entry})`,
      address: serialAddress(`/dev/${entry}`),
      connected: true,
      port: `/dev/${entry}`,
      printable: true,
    }));
}

async function listBluetooth() {
  const serial = listSerialPrinters();
  const paired = await (process.platform === "darwin" ? listBluetoothMac() : listBluetoothLinux()).catch((error) => {
    // No BlueZ / Bluetooth is fine when a USB serial printer is plugged in
    if (serial.length) return [];
    throw error;
  });
  return [...paired, ...serial];
}

// Python 3 ships with Ubuntu and macOS; its socket module is the only dependency-free way to open an RFCOMM link.
const RFCOMM_SCRIPT = `
import socket, sys, time
address, channel = sys.argv[1], int(sys.argv[2])
data = sys.stdin.buffer.read()
s = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
s.settimeout(15)
s.connect((address, channel))
time.sleep(0.3)
for i in range(0, len(data), 512):
    s.sendall(data[i:i + 512])
    time.sleep(0.03)
time.sleep(0.8)
s.close()
`;

/** RFCOMM channel of the printer's Serial Port service (sdptool when present, else the usual channel 1). */
async function rfcommChannel(colonAddress) {
  try {
    const out = await exec("sdptool", ["search", "--bdaddr", colonAddress, "SP"], { timeout: 10000 });
    const match = out.match(/Channel:\s*(\d+)/i);
    if (match) return Number(match[1]);
  } catch { /* sdptool is optional */ }
  return 1;
}

async function writeBluetoothLinux({ address, data }) {
  const colon = toColonAddress(address);
  const channel = await rfcommChannel(colon);
  const bytes = Buffer.from(data, "base64");
  await new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", RFCOMM_SCRIPT, colon, String(channel)], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("Bluetooth printer did not respond. Switch it on and keep it close to this computer.")); }, 30000);
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", (error) => { clearTimeout(timer); reject(error.code === "ENOENT" ? new Error('"python3" is required for Bluetooth printing on Linux (sudo apt install python3).') : error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(/Permission|denied/i.test(err) ? "Bluetooth permission denied. Pair the printer in Bluetooth settings and try again." : (err.trim().split("\n").pop() || "Bluetooth print failed")));
    });
    child.stdin.end(bytes);
  });
  return { status: "queued", transport: "bluetooth-rfcomm", port: `rfcomm:${channel}` };
}

async function writeBluetoothMac({ address, data }) {
  const device = (await listBluetoothMac()).find((entry) => entry.address === address.toUpperCase() && entry.printable);
  if (!device) throw new Error("Bluetooth printer is not paired with this Mac or has no serial port. Pair it in Bluetooth settings.");
  const bytes = Buffer.from(data, "base64");
  const file = await open(device.port, "w");
  try {
    for (let offset = 0; offset < bytes.length; offset += 512) {
      await file.write(bytes, offset, Math.min(512, bytes.length - offset));
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
  } finally {
    await file.close();
  }
  return { status: "queued", transport: "bluetooth-serial", port: device.port };
}

async function writeSerial(device, data) {
  const bytes = Buffer.from(data, "base64");
  // A fresh tty translates \n to \r\n and may echo; receipt bytes must pass through untouched.
  await exec("stty", [process.platform === "darwin" ? "-f" : "-F", device.port, "raw", "-echo"]).catch(() => {});
  let file;
  try {
    file = await open(device.port, "w");
  } catch (error) {
    if (error.code === "EACCES") {
      throw new Error(`No permission to use ${device.port}. Run: sudo usermod -aG dialout $USER, then log out and back in.`);
    }
    throw new Error(error.code === "ENOENT" ? "The USB printer was unplugged. Plug it in and try again." : error.message);
  }
  try {
    for (let offset = 0; offset < bytes.length; offset += 512) {
      await file.write(bytes, offset, Math.min(512, bytes.length - offset));
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    await file.close();
  }
  return { status: "queued", transport: "usb-serial", port: device.port };
}

function writeBluetooth(job) {
  const serial = listSerialPrinters().find((entry) => entry.address === job.address.toUpperCase());
  if (serial) return writeSerial(serial, job.data);
  return process.platform === "darwin" ? writeBluetoothMac(job) : writeBluetoothLinux(job);
}

module.exports = { printerCapabilities, listBluetooth, writeBluetooth, parseMediaName, parsePaperOptions, listSerialPrinters };
