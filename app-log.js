// Log file of the main process, so a problem at a restaurant can be looked into later:
//   <userData>/logs/main.log (and main.old.log). Everything written with console.log/warn/error goes there too.
// Never log order contents, customer names or session tokens here.
const fs = require("fs");
const path = require("path");
const util = require("util");

const MAX_BYTES = 1024 * 1024;

let file = null;

function write(level, args) {
  if (!file) return;
  try {
    try { if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file.replace(/\.log$/, ".old.log")); } catch { /* no file yet */ }
    fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${util.format(...args)}\n`);
  } catch { /* disk full or locked: logging must never break the POS */ }
}

/** start writing to <userDataDir>/logs/main.log */
function start(userDataDir) {
  const dir = path.join(userDataDir, "logs");
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return; }
  file = path.join(dir, "main.log");
  for (const level of ["log", "warn", "error"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => { try { original(...args); } catch { /* no console in the installed app */ } write(level.toUpperCase(), args); };
  }
}

module.exports = { start };
