// Main-process side of the POS offline store. The SQLite database itself lives in a worker thread
// (offline-store-worker.js -> offline-store-core.js); this file only forwards named operations to it and returns
// promises, so the main process is never blocked by database work. See offline-store-core.js for the operations.
const path = require("path");
const { Worker } = require("worker_threads");

let worker = null;
let dir = null;        // set while the store should be open: a worker that died is started again on the next call
let opening = null;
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

async function start() {
  const w = new Worker(path.join(__dirname, "offline-store-worker.js"));
  worker = w;
  w.on("message", ({ id, ok, result, error }) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error));
  });
  w.on("error", (error) => { console.error("[offline-store] worker error", error); });
  // a replaced worker must not fail the calls of the new one
  w.on("exit", () => { if (worker === w) { worker = null; failAll(new Error("Offline store stopped")); } });
  try {
    return await send({ type: "open", userDataDir: dir });
  } catch (error) {
    if (worker === w) worker = null;
    w.terminate();
    throw error;
  }
}

/** one start at a time, however many calls are waiting for it */
function ensureStarted() {
  if (!opening) opening = start().finally(() => { opening = null; });
  return opening;
}

/**
 * start the worker and open (or create) the database in the app's userData folder
 * -> null, or { damaged_file, from_backup, salvaged } when a damaged database was rebuilt
 */
async function open(userDataDir) {
  if (worker) return null;
  dir = userDataDir;
  return ensureStarted();
}

/** close the database cleanly (waits up to 3 s), then stop the worker */
async function close() {
  dir = null;
  const w = worker;
  if (!w) return;
  let timer;
  try {
    await Promise.race([send({ type: "close" }), new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]);
  } catch { /* closing anyway */ }
  clearTimeout(timer);
  worker = null;
  failAll(new Error("Offline store stopped"));
  await w.terminate();
}

/** run one named operation -> Promise (the only entry point used by the renderer, via IPC) */
async function call(name, args) {
  if (dir && (!worker || opening)) await ensureStarted();
  return send({ type: "call", name, args });
}

/** tests only: the running worker thread */
const _worker = () => worker;

module.exports = { open, close, call, _worker };
