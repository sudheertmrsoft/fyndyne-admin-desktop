// Silent printing for the desktop app (KOT and receipts): no print dialog.
//
// Speed: creating a BrowserWindow (a new renderer process) for every ticket cost most of a second, and loading the
// ticket as a data: URL another ~400 ms. Now one hidden window is kept warm and reused: the ticket is written into its
// blank page (~10 ms) and sent to the chosen printer. Jobs run one after another (KOT first, then the bill).
//
// The window stays open for the whole app session: restaurants often go more than a few minutes between orders, and a
// new window costs the next KOT ~0.5 s on a normal PC (8 s measured on a PC short of memory). It is replaced, while no
// ticket is waiting, after RECYCLE_AFTER_JOBS tickets and right after its page crashed, so a ticket always finds a
// warm window.
const { BrowserWindow } = require("electron");
const { paperGeometry } = require("./paper-geometry");

const RECYCLE_AFTER_JOBS = 300;
const REWARM_AFTER_CRASH_MS = 1000;

// Test switches (environment variables, read at each job):
//   FYNDYNE_PRINT_DEBUG=1    log the timing of every job (one JSON line per job, plus the steps inside it)
//   FYNDYNE_PRINT_DRY_RUN=1  do everything except send the page to the printer (load tests without using paper)
const debugOn = () => Boolean(process.env.FYNDYNE_PRINT_DEBUG);
const dryRun = () => Boolean(process.env.FYNDYNE_PRINT_DRY_RUN);
let jobCounter = 0;

/** a short description of the ticket for the debug log: KOT or bill, and its number */
function describeTicket(html) {
  const text = String(html).replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ");
  const number = (text.match(/OFF-[0-9A-F]{4}-\d{6}-\d{3}/) || text.match(/ORD-[0-9A-Z-]+/) || text.match(/#\s*([0-9A-Z-]{1,24})/) || [])[0] || null;
  return { kind: /\bKOT\b/i.test(text) ? "KOT" : "BILL", number };
}

/**
 * lane key -> { current: { win, ready (blank page loaded), jobs } | null, tail (promise of the last queued job),
 * queued (jobs not finished yet), rewarm (timer) } - one lane today
 */
const lanes = new Map();

function laneFor(key) {
  let lane = lanes.get(key);
  if (!lane) {
    lane = { current: null, tail: Promise.resolve(), queued: 0, rewarm: null };
    lanes.set(key, lane);
  }
  return lane;
}

/** a new hidden window for the lane, already loading the blank page every ticket is written into */
function freshWindow(lane) {
  const win = new BrowserWindow({
    show: false,
    width: 400,
    height: 600,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const entry = { win, jobs: 0, ready: win.loadURL("about:blank") };
  entry.ready.catch(() => {});   // a job waiting for it reports the failure
  win.webContents.on("render-process-gone", (_event, details) => {
    if (lane.current !== entry || (details && details.reason === "clean-exit")) return;
    retire(lane);
    clearTimeout(lane.rewarm);
    lane.rewarm = setTimeout(() => { lane.rewarm = null; if (!lane.current) freshWindow(lane); }, REWARM_AFTER_CRASH_MS);
    lane.rewarm.unref();
  });
  lane.current = entry;
  return entry;
}

function retire(lane) {
  const entry = lane.current;
  lane.current = null;
  if (entry && !entry.win.isDestroyed()) entry.win.destroy();
}

/** the lane's warm window; a new one when there is none or it was destroyed / crashed */
function windowOf(lane) {
  const entry = lane.current;
  if (entry && !entry.win.isDestroyed() && !entry.win.webContents.isCrashed()) return entry;
  retire(lane);
  return freshWindow(lane);
}

/**
 * Height of the ticket itself, in px. Not documentElement.scrollHeight: that is never less than the window's own height
 * (600 px = 159 mm), so every short KOT and bill came out with up to 14 cm of blank paper below it.
 */
const MEASURE_HEIGHT = "Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height, document.body ? document.body.getBoundingClientRect().bottom : 0, document.body ? document.body.scrollHeight : 0))";

/** without a doctype the page is in quirks mode, where the body is as tall as the window whatever is in it */
const withDoctype = (html) => (/^\s*<!doctype/i.test(html) ? html : `<!doctype html>${html}`);

async function runJob(lane, html, { deviceName, paperWidthMm, printableWidthMm, pageHeightMm }, queuedAt) {
  let result;
  try {
    result = await renderAndPrint(lane, html, { deviceName, paperWidthMm, printableWidthMm, pageHeightMm });
  } finally {
    lane.queued--;
    // Long-lived page: start over with a clean one now and then, between tickets (nothing is waiting)
    if (lane.queued === 0 && lane.current && lane.current.jobs >= RECYCLE_AFTER_JOBS) { retire(lane); freshWindow(lane); }
  }
  if (debugOn()) {
    const doneAt = Date.now();
    console.log(`[print-job] ${JSON.stringify({ n: ++jobCounter, ...describeTicket(html), queuedAt, waitedMs: result.startedAt - queuedAt, tookMs: doneAt - result.startedAt, doneAt, ok: result.ok, reason: result.reason, dryRun: dryRun(), printer: deviceName || null })}`);
  }
  return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}

async function renderAndPrint(lane, html, { deviceName, paperWidthMm, printableWidthMm, pageHeightMm }) {
  const startedAt = Date.now();
  // Any roll width (37-112 mm and others) or a sheet such as A4 (210 mm). Roll printers can not print the full roll
  // (2" head: 48 of 58 mm, 3" head: 72 of 80 mm); the admin app lays tickets out at that printable width, so
  // Windows does not shrink a full-width page to fit (that made 58 mm tickets print ~17% small).
  const { widthMm, contentWidthMm, leftOffsetMm, pageHeightMicrons } = paperGeometry({ paperWidthMm, printableWidthMm, pageHeightMm });
  const entry = windowOf(lane);
  const win = entry.win;
  entry.jobs++;
  const mark = (label) => { if (debugOn()) console.log(`[print] ${label} +${Date.now() - startedAt}ms`); };
  try {
    win.setContentSize(Math.round(((contentWidthMm + leftOffsetMm) * 96) / 25.4), 600);
    mark("window ready");
    // Writing the ticket into an already-loaded blank page is ~10x faster than navigating to a data: URL (~400 ms).
    await entry.ready;
    await win.webContents.executeJavaScript(
      `new Promise((resolve) => {
        document.open(); document.write(${JSON.stringify(withDoctype(String(html)))}); document.close();
        const imgs = Array.from(document.images).filter((i) => !i.complete);
        const done = () => setTimeout(() => resolve(true), 0);
        if (!imgs.length) return done();
        let left = imgs.length;
        const one = () => { if (--left === 0) done(); };
        imgs.forEach((i) => { i.onload = one; i.onerror = one; });
        setTimeout(done, 3000);
      })`,
    );
    mark("loaded");
    if (leftOffsetMm > 0) await win.webContents.insertCSS(`html { margin-left: ${leftOffsetMm}mm !important; }`);
    const heightPx = await win.webContents.executeJavaScript(MEASURE_HEIGHT);
    mark(`measured ${heightPx}px`);
    // Roll: as tall as the content. Fixed sheet: the page height the user set.
    const heightMicrons = pageHeightMicrons || Math.max(Math.round((Number(heightPx) * 25400) / 96) + 8000, 50000);

    if (dryRun()) return { ok: true, startedAt };   // everything but the printer itself

    return await new Promise((resolve) => {
      win.webContents.print(
        {
          silent: true,
          printBackground: false,
          deviceName: deviceName || undefined,      // empty = Windows default printer
          margins: { marginType: "none" },
          pageSize: { width: widthMm * 1000, height: heightMicrons },
        },
        (success, reason) => resolve(success ? { ok: true, startedAt } : { ok: false, reason: reason || "Print failed", startedAt }),
      );
    });
  } catch (error) {
    // the window may be in a bad state: drop it, the next job makes a fresh one
    if (lane.current === entry) retire(lane);
    else if (!win.isDestroyed()) win.destroy();
    return { ok: false, reason: error.message, startedAt };
  }
}

/**
 * Print an HTML document straight to a printer - no dialog. Jobs run in the order they were queued.
 * @returns { ok: true } | { ok: false, reason }
 */
function printHtmlSilently(html, options = {}) {
  const lane = laneFor("");   // one shared warm window: rendering takes ~10 ms, the printer is chosen at print time
  const queuedAt = Date.now();
  lane.queued++;
  const job = lane.tail.then(() => runJob(lane, html, options, queuedAt));
  lane.tail = job.catch(() => {});
  return job;
}

/** create the default printer's window ahead of time, so the first ticket of the day is as fast as the rest */
function warmUp() {
  windowOf(laneFor(""));
}

/** close every print window (the app is closing: hidden windows would keep it running) */
function closeAll() {
  for (const lane of lanes.values()) {
    clearTimeout(lane.rewarm);
    lane.rewarm = null;
    retire(lane);
  }
}

module.exports = { printHtmlSilently, warmUp, closeAll };
