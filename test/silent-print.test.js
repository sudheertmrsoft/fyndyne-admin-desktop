// Print queue tests with a fake Electron BrowserWindow (no printer needed): npm run test:printer
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");

const windows = [];
let behaviour = {};
class FakeWindow {
  constructor(options) {
    this.options = options;
    this.destroyed = false;
    this.log = [];
    this.crashed = false;
    this.listeners = {};
    this.webContents = {
      on: (name, fn) => { (this.listeners[name] ||= []).push(fn); },
      emit: (name, ...args) => (this.listeners[name] || []).forEach((fn) => fn(...args)),
      isCrashed: () => this.crashed,
      insertCSS: async (css) => { this.log.push(["css", css]); },
      executeJavaScript: async (js) => {
        this.log.push(["js", js]);
        if (behaviour.jsFails) throw new Error("page crashed");
        if (js.includes("document.write")) { behaviour.active = (behaviour.active || 0) + 1; behaviour.maxActive = Math.max(behaviour.maxActive || 0, behaviour.active); }
        return js.includes("scrollHeight") ? 400 : true;
      },
      print: (opts, cb) => {
        this.log.push(["print", opts]);
        behaviour.printed?.push(opts);
        const finish = () => { behaviour.active = Math.max(0, (behaviour.active || 1) - 1); behaviour.printFails ? cb(false, "Printer offline") : cb(true); };
        if (behaviour.printDelay) setTimeout(finish, behaviour.printDelay); else setImmediate(finish);
      },
    };
    windows.push(this);
  }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
  setContentSize(w, h) { this.log.push(["size", w, h]); }
  async loadURL(url) { this.log.push(["load", url]); }
}
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") return { BrowserWindow: FakeWindow };
  return originalLoad.call(this, request, ...rest);
};
const sp = require("../src/printing/silent-print");
Module._load = originalLoad;

test.beforeEach(() => { sp.closeAll(); windows.length = 0; behaviour = { printed: [] }; });
test.after(() => sp.closeAll());

const job = (html, opts = {}) => sp.printHtmlSilently(html, { paperWidthMm: 80, ...opts });

test("many tickets reuse one window and load the blank page only once", async () => {
  for (let i = 0; i < 20; i++) assert.deepEqual(await job(`<p>${i}</p>`), { ok: true });
  assert.equal(windows.length, 1);
  assert.equal(windows[0].log.filter(([k]) => k === "load").length, 1);
  assert.equal(windows[0].log.filter(([k]) => k === "print").length, 20);
});

test("jobs print strictly in the order they were queued (KOT first, then bill)", async () => {
  behaviour.printDelay = 15;
  const done = await Promise.all([job("<p>KOT</p>"), job("<p>BILL</p>"), job("<p>KOT2</p>")]);
  assert.ok(done.every((r) => r.ok));
  const written = windows[0].log.filter(([k, js]) => k === "js" && js.includes("document.write")).map(([, js]) => js.match(/<p>(\w+)<\/p>/)[1]);
  assert.deepEqual(written, ["KOT", "BILL", "KOT2"]);
});

test("a job never starts before the previous one has finished printing", async () => {
  behaviour.printDelay = 20;
  await Promise.all([job("a"), job("b"), job("c")]);
  assert.equal(behaviour.maxActive, 1);
  assert.equal(windows[0].log.filter(([k]) => k === "print").length, 3);
});

test("a printer error is reported and does not block the next ticket", async () => {
  behaviour.printFails = true;
  const failed = await job("<p>x</p>");
  assert.deepEqual(failed, { ok: false, reason: "Printer offline" });
  behaviour.printFails = false;
  assert.deepEqual(await job("<p>y</p>"), { ok: true });
});

test("a broken page destroys the window; the next ticket gets a fresh working one", async () => {
  await job("<p>1</p>");
  behaviour.jsFails = true;
  const bad = await job("<p>2</p>");
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /page crashed/);
  assert.equal(windows[0].destroyed, true);
  behaviour.jsFails = false;
  assert.deepEqual(await job("<p>3</p>"), { ok: true });
  assert.equal(windows.length, 2);
  assert.equal(windows[1].log.filter(([k]) => k === "load").length, 1);   // blank page loaded again
});

test("a crashed or destroyed window is replaced", async () => {
  await job("a");
  windows[0].crashed = true;
  assert.deepEqual(await job("b"), { ok: true });
  assert.equal(windows.length, 2);
  windows[1].destroyed = true;
  assert.deepEqual(await job("c"), { ok: true });
  assert.equal(windows.length, 3);
});

test("print options reach Electron: silent, chosen printer, page as tall as the content, no margins", async () => {
  await job("<p>t</p>", { deviceName: "CIE-DYNO", paperWidthMm: 80 });
  const opts = behaviour.printed[0];
  assert.equal(opts.silent, true);
  assert.equal(opts.deviceName, "CIE-DYNO");
  assert.deepEqual(opts.margins, { marginType: "none" });
  assert.equal(opts.pageSize.width, 80000);
  assert.ok(opts.pageSize.height >= 50000);
});

test("default printer is used when none is named", async () => {
  await job("<p>t</p>");
  assert.equal(behaviour.printed[0].deviceName, undefined);
});

test("the ticket html is passed as data (quotes, backticks, ${} and script tags can not break out)", async () => {
  const nasty = "<p>`${process.exit(1)}` \" ' </script><script>alert(1)</script> \u2028</p>";
  assert.deepEqual(await job(nasty), { ok: true });
  const js = windows[0].log.find(([k, s]) => k === "js" && s.includes("document.write"))[1];
  assert.ok(js.includes(JSON.stringify(`<!doctype html>${nasty}`)));
  assert.doesNotThrow(() => new Function(js));               // still valid JavaScript
});

test("warmUp prepares the window, closeAll closes it (hidden windows must not keep the app alive)", async () => {
  sp.warmUp();
  assert.equal(windows.length, 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(windows[0].log.filter(([k]) => k === "load").length, 1);
  await job("x");
  assert.equal(windows.length, 1);                           // the warm window was used
  sp.closeAll();
  assert.equal(windows[0].destroyed, true);
  assert.deepEqual(await job("y"), { ok: true });            // and it comes back when needed
  assert.equal(windows.length, 2);
});

test("a burst of 100 tickets all print, one window", async () => {
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => job(`<p>${i}</p>`)));
  assert.ok(results.every((r) => r.ok));
  assert.equal(windows.length, 1);
  assert.equal(behaviour.printed.length, 100);
});

test("dry run (FYNDYNE_PRINT_DRY_RUN): the ticket is prepared but nothing is sent to the printer", async () => {
  process.env.FYNDYNE_PRINT_DRY_RUN = "1";
  try {
    assert.deepEqual(await job("<p>KOT 1</p>"), { ok: true });
    assert.equal(behaviour.printed.length, 0);
    assert.ok(windows[0].log.some(([k, js]) => k === "js" && js.includes("document.write")));   // it was still rendered
  } finally {
    delete process.env.FYNDYNE_PRINT_DRY_RUN;
  }
  assert.deepEqual(await job("<p>KOT 2</p>"), { ok: true });
  assert.equal(behaviour.printed.length, 1);                                                    // printing is back to normal
});

test("debug log (FYNDYNE_PRINT_DEBUG): one JSON line per job with its kind, number and timing", async () => {
  process.env.FYNDYNE_PRINT_DEBUG = "1";
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await job("<div>KITCHEN KOT #007</div>");
    await job("<pre>Bill OFF-6336-261224-007 TOTAL 70.00</pre>");
  } finally {
    console.log = original;
    delete process.env.FYNDYNE_PRINT_DEBUG;
  }
  const jobs = lines.filter((l) => l.startsWith("[print-job] ")).map((l) => JSON.parse(l.slice(12)));
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].kind, "KOT");
  assert.equal(jobs[1].kind, "BILL");
  assert.equal(jobs[1].number, "OFF-6336-261224-007");
  assert.ok(jobs.every((j) => j.ok && j.tookMs >= 0 && j.waitedMs >= 0 && j.doneAt >= j.queuedAt));
});

test("the warm window is kept between quiet periods (no cold start for the first ticket after a break)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  await job("<p>lunch</p>");
  t.mock.timers.tick(6 * 60 * 60 * 1000);                    // six quiet hours
  assert.equal(windows[0].destroyed, false);
  t.mock.timers.reset();
  assert.deepEqual(await job("<p>dinner</p>"), { ok: true });
  assert.equal(windows.length, 1);
});

test("after 300 tickets the window is replaced between tickets, and the new one is loading before the next ticket", async () => {
  const results = await Promise.all(Array.from({ length: 300 }, (_, i) => job(`<p>${i}</p>`)));
  assert.ok(results.every((r) => r.ok));
  assert.equal(windows[0].log.filter(([k]) => k === "print").length, 300);   // never in the middle of a burst
  assert.equal(windows[0].destroyed, true);
  assert.equal(windows.length, 2);
  assert.equal(windows[1].log.filter(([k]) => k === "load").length, 1);      // warm already
  assert.deepEqual(await job("<p>301</p>"), { ok: true });
  assert.equal(windows.length, 2);
  assert.equal(windows[1].log.filter(([k]) => k === "print").length, 1);
});

test("a crashed print page is replaced by a warm window in the background", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await job("a");
  windows[0].webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(windows[0].destroyed, true);
  t.mock.timers.tick(1000);
  assert.equal(windows.length, 2);
  assert.equal(windows[1].log.filter(([k]) => k === "load").length, 1);
  t.mock.timers.reset();
  assert.deepEqual(await job("b"), { ok: true });
  assert.equal(windows.length, 2);                           // the ticket used the re-warmed window
});

test("closing the app cancels a pending re-warm (no hidden window left behind)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await job("a");
  windows[0].webContents.emit("render-process-gone", {}, { reason: "crashed" });
  sp.closeAll();
  t.mock.timers.tick(5000);
  assert.equal(windows.length, 1);
});

test("a short ticket is measured by its own height, not the 600 px print window (blank paper below KOT and bill)", async () => {
  await job("<!doctype html><p>short</p>");
  const js = windows[0].log.find(([k, s]) => k === "js" && s.includes("scrollHeight"))[1];
  // a 220 px ticket in a 600 px window, as Chromium reports it
  const document = {
    documentElement: { scrollHeight: 600, getBoundingClientRect: () => ({ height: 219.4 }) },
    body: { scrollHeight: 220, getBoundingClientRect: () => ({ bottom: 219.4 }) },
  };
  assert.equal(new Function("document", `return ${js}`)(document), 220);
});
