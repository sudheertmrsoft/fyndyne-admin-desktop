// better-sqlite3 is compiled for Electron, so the store tests run in Electron's Node (no window opens).
const { spawnSync } = require("child_process");
const electron = require("electron");
const result = spawnSync(electron, ["--test", "test/offline-store.test.js"], { stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
process.exit(result.status ?? 1);
