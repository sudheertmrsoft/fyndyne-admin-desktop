// Offline store tests (SQLite). better-sqlite3 is built for Electron, so run with: npm run test:store
// (starts Electron as plain Node). Covers the core operations, crash recovery, and the worker-thread proxy.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const core = require("../src/offline/offline-store-core");
const proxy = require("../src/offline/offline-store");

const R = "rest-1";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fy-store-"));
const orderArgs = (uuid, over = {}) => ({
  order: { uuid, restaurant_uuid: R, vendor_uuid: "v1", order_type: "TAKEAWAY", net_amount: 70, tax_amount: 3.5, billing_amount: 73.5, ...over },
  items: [{ uuid: `${uuid}-i1`, product_uuid: "p1", product_name: "Plain Dosa", quantity: 1, product_amount: 70, amount: 70, tax_amount: 3.5, total_amount: 73.5, packing_amount: 0 }],
});
const call = (name, args) => core.call(name, args);

test.afterEach(() => core.close());

test("create order: saves order, items and one outbox row; money kept as exact paise", () => {
  core.open(tmp());
  const saved = call("orders.create", orderArgs("o1", { billing_amount: 73.55 }));
  assert.equal(saved.uuid, "o1");
  assert.match(saved.temp_no, /^OFF-[0-9A-F]{4}-\d{6}-001$/);
  const got = call("orders.get", { uuid: "o1" });
  assert.equal(got.order.billing_amount, 73.55);
  assert.equal(got.items.length, 1);
  assert.equal(got.payload.order.metadata.offline.temp_no, saved.temp_no);
  assert.deepEqual(call("outbox.stats", {}), { pending: 1, syncing: 0, failed: 0, synced_today: 0 });
});

test("temp bill numbers count up and never repeat", () => {
  core.open(tmp());
  const nos = [1, 2, 3].map((n) => call("orders.create", orderArgs(`o${n}`)).temp_no);
  assert.deepEqual(nos.map((n) => n.slice(-3)), ["001", "002", "003"]);
  assert.equal(new Set(nos).size, 3);
});

test("a bad item rolls the whole order back (nothing saved, counter not burned)", () => {
  core.open(tmp());
  const args = orderArgs("bad");
  args.items.push({ uuid: "", product_uuid: "p2", quantity: 1 });
  assert.throws(() => call("orders.create", args), /item.uuid is required/);
  assert.equal(call("orders.get", { uuid: "bad" }), null);
  assert.equal(call("outbox.stats", {}).pending, 0);
  assert.equal(call("orders.create", orderArgs("good")).temp_no.slice(-3), "001");
});

test("the same order uuid can not be saved twice", () => {
  core.open(tmp());
  call("orders.create", orderArgs("dup"));
  assert.throws(() => call("orders.create", orderArgs("dup")));
  assert.equal(call("outbox.stats", {}).pending, 1);
});

test("required fields are validated", () => {
  core.open(tmp());
  assert.throws(() => call("orders.create", { order: { uuid: "x" }, items: [] }), /items are required/);
  assert.throws(() => call("orders.create", { order: { uuid: "x" }, items: [{}] }), /restaurant_uuid is required/);
});

test("outbox: oldest first, claim marks SYNCING, done marks SYNCED with the server order no", () => {
  core.open(tmp());
  call("orders.create", orderArgs("a"));
  call("orders.create", orderArgs("b"));
  const first = call("outbox.claimNext", {});
  assert.equal(first.entity_uuid, "a");
  assert.equal(call("orders.get", { uuid: "a" }).order.sync_state, "SYNCING");
  assert.equal(call("outbox.claimNext", {}).entity_uuid, "b");
  assert.equal(call("outbox.claimNext", {}), null);
  call("outbox.done", { id: first.id, order_no: "ORD-1" });
  const a = call("orders.get", { uuid: "a" }).order;
  assert.equal(a.sync_state, "SYNCED");
  assert.equal(a.order_no, "ORD-1");
  const stats = call("outbox.stats", {});
  assert.equal(stats.syncing, 1);
  assert.equal(stats.synced_today, 1);
});

test("outbox retry: back to LOCAL with backoff, not claimable until due, wake makes it due", () => {
  core.open(tmp());
  call("orders.create", orderArgs("r"));
  const job = call("outbox.claimNext", {});
  const { next_try_at } = call("outbox.retry", { id: job.id, error: "network" });
  assert.ok(new Date(next_try_at) > new Date());
  assert.equal(call("orders.get", { uuid: "r" }).order.sync_state, "LOCAL");
  assert.equal(call("outbox.claimNext", {}), null);
  call("outbox.wake", {});
  const again = call("outbox.claimNext", {});
  assert.equal(again.entity_uuid, "r");
  assert.equal(again.attempts, 1);
});

test("outbox retry backoff doubles and is capped at 5 minutes", () => {
  core.open(tmp());
  call("orders.create", orderArgs("cap"));
  let delay = 0;
  for (let i = 0; i < 12; i++) {
    call("outbox.wake", {});
    const job = call("outbox.claimNext", {});
    const { next_try_at } = call("outbox.retry", { id: job.id, error: "x" });
    delay = new Date(next_try_at) - Date.now();
  }
  assert.ok(delay <= 5 * 60 * 1000 && delay > 4 * 60 * 1000, `delay ${delay}`);
});

test("outbox fail stops retrying; requeue puts it back", () => {
  core.open(tmp());
  call("orders.create", orderArgs("f"));
  const job = call("outbox.claimNext", {});
  call("outbox.fail", { id: job.id, error: "422: bad" });
  assert.equal(call("orders.get", { uuid: "f" }).order.sync_state, "FAILED");
  assert.equal(call("outbox.claimNext", {}), null);
  assert.equal(call("outbox.stats", {}).failed, 1);
  assert.equal(call("outbox.requeue", { entity_uuid: "f" }), 1);
  assert.equal(call("outbox.claimNext", {}).entity_uuid, "f");
});

test("claim and stats can be limited to one restaurant", () => {
  core.open(tmp());
  call("orders.create", orderArgs("mine"));
  call("orders.create", orderArgs("other", { restaurant_uuid: "rest-2" }));
  assert.equal(call("outbox.stats", { restaurant_uuid: "rest-2" }).pending, 1);
  assert.equal(call("outbox.stats", {}).pending, 2);
  assert.equal(call("outbox.claimNext", { restaurant_uuid: "rest-2" }).entity_uuid, "other");
});

test("crash recovery: orders left SYNCING when the app died are queued again on the next start", () => {
  const dir = tmp();
  core.open(dir);
  call("orders.create", orderArgs("crash"));
  call("outbox.claimNext", {});               // app dies here, before done/retry
  core.close();
  core.open(dir);
  assert.equal(call("orders.get", { uuid: "crash" }).order.sync_state, "LOCAL");
  assert.equal(call("outbox.claimNext", {}).entity_uuid, "crash");
});

test("saved orders survive a restart with the same bill counter", () => {
  const dir = tmp();
  core.open(dir);
  const t1 = call("orders.create", orderArgs("p1")).temp_no;
  core.close();
  core.open(dir);
  assert.equal(call("orders.get", { uuid: "p1" }).order.temp_no, t1);
  assert.equal(call("orders.create", orderArgs("p2")).temp_no.slice(-3), "002");
});

test("orders.list filters by state and restaurant, newest first", () => {
  core.open(tmp());
  call("orders.create", { ...orderArgs("l1"), created_dt: "2026-12-24T10:00:00.000Z" });
  call("orders.create", { ...orderArgs("l2"), created_dt: "2026-12-24T11:00:00.000Z" });
  call("orders.create", orderArgs("l3", { restaurant_uuid: "rest-2" }));
  const job = call("outbox.claimNext", { restaurant_uuid: R });
  call("outbox.done", { id: job.id });
  assert.deepEqual(call("orders.list", { restaurant_uuid: R }).map((o) => o.uuid), ["l2", "l1"]);
  assert.deepEqual(call("orders.list", { restaurant_uuid: R, sync_state: "SYNCED" }).map((o) => o.uuid), ["l1"]);
});

test("menu: save replaces the old menu; deductStock only touches stock-tracked products", () => {
  core.open(tmp());
  call("menu.save", { restaurant_uuid: R, categories: [{ uuid: "c1", sequence: 1 }], products: [{ uuid: "p1", name: "A", track_stock: 1, stock_quantity: 10 }, { uuid: "p2", name: "B", track_stock: 0, stock_quantity: 5 }] });
  call("menu.deductStock", { restaurant_uuid: R, items: [{ product_uuid: "p1", quantity: 3 }, { product_uuid: "p2", quantity: 2 }] });
  const menu = call("menu.get", { restaurant_uuid: R });
  assert.equal(menu.products.find((p) => p.uuid === "p1").stock_quantity, 7);
  assert.equal(menu.products.find((p) => p.uuid === "p2").stock_quantity, 5);
  call("menu.save", { restaurant_uuid: R, categories: [], products: [{ uuid: "p9", name: "Z" }] });
  assert.deepEqual(call("menu.get", { restaurant_uuid: R }).products.map((p) => p.uuid), ["p9"]);
  assert.equal(call("menu.get", { restaurant_uuid: "none" }).pulled_at, null);
});

test("settings: only known keys, empty value clears", () => {
  core.open(tmp());
  call("settings.set", { key: "kot_printer", value: "CIE-DYNO" });
  assert.equal(call("settings.get", { key: "kot_printer" }), "CIE-DYNO");
  call("settings.set", { key: "kot_printer", value: "" });
  assert.equal(call("settings.get", { key: "kot_printer" }), null);
  assert.throws(() => call("settings.set", { key: "evil", value: "x" }), /Unknown setting/);
});

test("terminal info: a stable terminal id and this PC's name (the printer service reports the same name)", () => {
  const dir = tmp();
  core.open(dir);
  const first = call("terminal.info", {});
  assert.match(first.terminal_id, /^[0-9A-F]{4}$/);
  assert.equal(first.computer, os.hostname());
  core.close();
  core.open(dir);
  assert.equal(call("terminal.info", {}).terminal_id, first.terminal_id);
});

test("unknown operation and closed store are refused", () => {
  assert.throws(() => core.call("orders.get", { uuid: "x" }), /not open/);
  core.open(tmp());
  assert.throws(() => call("drop.everything", {}), /Unknown offline store operation/);
  assert.throws(() => call("constructor", {}), /Unknown offline store operation/);
});

test("worker proxy: 300 parallel calls all answer, in the right order per call", async () => {
  await proxy.open(tmp());
  try {
    const results = await Promise.all(Array.from({ length: 300 }, (_, i) =>
      i % 3 === 0 ? proxy.call("terminal.info", {}) : proxy.call("outbox.stats", {}).then((s) => ({ ...s, i }))));
    assert.equal(results.length, 300);
    assert.ok(results.every((r, i) => (i % 3 === 0 ? typeof r.terminal_id === "string" : r.i === i)));
  } finally { await proxy.close(); }
});

test("worker proxy: errors come back as rejections; calls after close are refused; reopen works", async () => {
  const dir = tmp();
  await proxy.open(dir);
  await assert.rejects(proxy.call("nope", {}), /Unknown offline store operation/);
  await assert.rejects(proxy.call("orders.create", { order: {}, items: [] }), /items are required/);
  await proxy.call("orders.create", orderArgs("w1"));
  await proxy.close();
  await assert.rejects(proxy.call("terminal.info", {}), /not open/);
  await proxy.open(dir);                                   // data is still there after a clean close
  try { assert.equal((await proxy.call("orders.get", { uuid: "w1" })).order.uuid, "w1"); } finally { await proxy.close(); }
});

test("worker proxy: a menu of 3000 products saves without blocking the caller's event loop", async () => {
  await proxy.open(tmp());
  try {
    const products = Array.from({ length: 3000 }, (_, i) => ({ uuid: `p${i}`, name: `P${i}`, category_uuid: "c1" }));
    let maxGap = 0, last = Date.now();
    const timer = setInterval(() => { const now = Date.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
    await proxy.call("menu.save", { restaurant_uuid: R, categories: [{ uuid: "c1" }], products });
    await proxy.call("menu.get", { restaurant_uuid: R });
    clearInterval(timer);
    assert.ok(maxGap < 100, `event loop was blocked for ${maxGap} ms`);
  } finally { await proxy.close(); }
});

test("settings: a long print template is kept whole (it used to be cut at 200 characters)", () => {
  core.open(tmp());
  const value = JSON.stringify({ [R]: { version: 3, config: { footer: "x".repeat(5000) } } });
  call("settings.set", { key: "kot_templates", value });
  assert.equal(call("settings.get", { key: "kot_templates" }), value);
});

test("PC clock set back: the bill counter skips numbers already used instead of refusing the sale", () => {
  core.open(tmp());
  const at = (uuid, day) => call("orders.create", { ...orderArgs(uuid), created_dt: `2026-12-${day}T06:00:00.000Z` }).temp_no;
  const first = at("d1", 24);
  at("d2", 25);
  const again = at("d3", 24);
  assert.equal(first.slice(-3), "001");
  assert.equal(again.slice(-3), "002");
});

const damage = (dir) => {
  const file = path.join(dir, "fyndyne-offline.db");
  fs.writeFileSync(file, Buffer.alloc(8192, 7));          // not a database any more
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
};

test("damaged database: orders come back from the backup, and the damaged file is kept", () => {
  const dir = tmp();
  core.open(dir);
  call("menu.save", { restaurant_uuid: R, categories: [], products: [{ uuid: "p1", name: "A" }] });
  const { temp_no } = call("orders.create", orderArgs("safe"));
  const { terminal_id } = call("terminal.info", {});
  core.close();                                            // writes the backup
  damage(dir);
  const recovery = core.open(dir);
  assert.equal(recovery.from_backup, true);
  assert.ok(fs.existsSync(recovery.damaged_file));
  assert.equal(call("orders.get", { uuid: "safe" }).order.temp_no, temp_no);
  assert.equal(call("terminal.info", {}).terminal_id, terminal_id);
  assert.equal(call("menu.get", { restaurant_uuid: R }).products.length, 1);
  assert.equal(call("outbox.claimNext", {}).payload.order.uuid, "safe");
});

test("damaged database without a backup: the POS still starts, empty", () => {
  const dir = tmp();
  damage(dir);
  const recovery = core.open(dir);
  assert.equal(recovery.from_backup, false);
  assert.match(call("orders.create", orderArgs("new")).temp_no, /-001$/);
});

test("partly damaged database: an order newer than the backup is read out of the damaged file", () => {
  const dir = tmp();
  const file = path.join(dir, "fyndyne-offline.db");
  core.open(dir);
  call("orders.create", orderArgs("old"));
  core.close();
  const backup = path.join(dir, "offline-backups", "orders-backup.db");
  const oldBackup = fs.readFileSync(backup);
  core.open(dir);
  call("orders.create", orderArgs("newer"));
  core.close();
  fs.writeFileSync(backup, oldBackup);                     // as if the PC died before the next backup
  // damage only the images table, and leave a WAL so the start is seen as unclean
  const Database = require("better-sqlite3");
  const raw = new Database(file);
  const { rootpage } = raw.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'cache_images'").get();
  const pageSize = raw.pragma("page_size", { simple: true });
  raw.close();
  const fd = fs.openSync(file, "r+");
  fs.writeSync(fd, Buffer.alloc(pageSize, 9), 0, pageSize, (rootpage - 1) * pageSize);
  fs.closeSync(fd);
  fs.writeFileSync(`${file}-wal`, Buffer.alloc(64, 0));
  const recovery = core.open(dir);
  assert.ok(recovery, "damage was noticed");
  assert.equal(recovery.salvaged, 1);
  assert.ok(call("orders.get", { uuid: "old" }));
  assert.ok(call("orders.get", { uuid: "newer" }));
  assert.equal(call("outbox.stats", {}).pending, 2);
});

test("worker proxy: a worker that died is started again on the next call, with the saved orders", async () => {
  const dir = tmp();
  await proxy.open(dir);
  try {
    await proxy.call("orders.create", orderArgs("alive"));
    await proxy._worker().terminate();
    const [order, stats] = await Promise.all([proxy.call("orders.get", { uuid: "alive" }), proxy.call("outbox.stats", {})]);
    assert.equal(order.order.uuid, "alive");
    assert.equal(stats.pending, 1);
  } finally { await proxy.close(); }
});
