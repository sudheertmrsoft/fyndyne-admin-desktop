// Runs the SQLite offline store (offline-store-core.js) in a worker thread, so a big menu save, an image download
// batch or a sync query never freezes the Electron main process (UI IPC, local server, print dialogs).
// Protocol: { id, type: "open" | "call" | "close", ... } -> { id, ok: true, result } | { id, ok: false, error }
const { parentPort } = require("worker_threads");
const store = require("./offline-store-core");

parentPort.on("message", async (msg) => {
  const { id, type } = msg;
  try {
    let result = true;
    if (type === "open") result = store.open(msg.userDataDir);
    else if (type === "close") store.close();
    else if (type === "call") result = await store.call(msg.name, msg.args);
    else throw new Error(`Unknown message: ${type}`);
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: error && error.message ? error.message : String(error) });
  }
});
