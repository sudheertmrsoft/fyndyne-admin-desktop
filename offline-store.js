// Main-process side of the POS offline store. The SQLite database itself lives in a worker thread
// (offline-store-worker.js -> offline-store-core.js); this file only forwards named operations to it and returns
// promises, so the main process is never blocked by database work. See offline-store-core.js for the operations.
const path = require("path");
const { Worker } = require("worker_threads");

let worker = null;
let nextId = 1;
const pending = new Map(); // id -> { resolve, reject }

function failAll(error) {
  for (const { reject } of pending.values()) reject(error);
  pending.clear();
}

function send(message) {
  return new Promise((resolve, reject) => {
    if (!worker) { reject(new Error("Offline store is not open")); return; }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, ...message });
  });
}

/** start the worker and open (or create) the database in the app's userData folder */
async function open(userDataDir) {
  if (worker) return;
  const w = new Worker(path.join(__dirname, "offline-store-worker.js"));
  worker = w;
  w.on("message", ({ id, ok, result, error }) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error));
  });
  w.on("error", (error) => { console.error("[offline-store] worker error", error); failAll(error); });
  w.on("exit", () => { if (worker === w) worker = null; failAll(new Error("Offline store stopped")); });
  try {
    await send({ type: "open", userDataDir });
  } catch (error) {
    worker = null;
    w.terminate();
    throw error;
  }
}

/** close the database cleanly (waits up to 3 s), then stop the worker */
async function close() {
  const w = worker;
  if (!w) return;
  try {
    await Promise.race([send({ type: "close" }), new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch { /* closing anyway */ }
  worker = null;
  await w.terminate();
}

/** run one named operation -> Promise (the only entry point used by the renderer, via IPC) */
function call(name, args) {
  return send({ type: "call", name, args });
}

module.exports = { open, close, call };
