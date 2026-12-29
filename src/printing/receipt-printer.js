// Prints KOTs and bills on Windows exactly the way the website does: the receipt text is drawn by the same code as the
// Fyndyne printer service (fyndyne-printer: platform/windows.mjs -> windows.ps1 -> ReceiptDocument.cs), which this app
// carries with it, so no separate printer service and no internet is needed. No print window is shown.
//
// The older HTML route (silent-print.js) stays for Linux / macOS and as the fallback when nothing reached the printer.
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const PAPER_SIZES = ["58mm", "80mm", "A4", "driver-default", "custom"];
const MAX_TEXT = 100000;
// ReceiptDocument.cs stops with these before it draws the first line and Windows then cancels the job, e.g. 80 mm chosen
// for a 58 mm printer. It reports them as "submitted", but nothing was printed: the HTML print (scaled to fit) may follow.
const NOTHING_DRAWN = /Selected paper is too narrow|driver reports no usable paper area/;

// Packaged: electron-builder copies these files to resources/printer (extraResources); dev: the service's own folder.
function serviceFolder() {
  const packaged = path.join(process.resourcesPath || "", "printer");
  return fs.existsSync(path.join(packaged, "windows.ps1")) ? packaged : path.join(__dirname, "..", "..", "..", "fyndyne-printer");
}

async function loadWindowsAdapter() {
  const module = await import(pathToFileURL(path.join(serviceFolder(), "platform", "windows.mjs")).href);
  return module.createWindowsAdapter();
}

/** the fields the print code knows, nothing else from the page; it checks the ranges itself before printing */
function readJob(job) {
  if (!job || typeof job.text !== "string" || !job.text.trim() || job.text.length > MAX_TEXT) throw new Error("Invalid receipt");
  if (!PAPER_SIZES.includes(job.paperSize)) throw new Error("Choose a supported paper size.");
  const text = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);
  const number = (value) => (Number.isFinite(value) ? value : undefined);
  const input = { jobId: text(job.jobId, 200) || `desktop-${Date.now()}`, printerName: text(job.printerName, 300), text: job.text, paperSize: job.paperSize };
  if (job.paperSize === "custom") {
    const paper = job.paper || {};
    input.paper = {
      widthMm: number(paper.widthMm), mode: paper.mode === "page" ? "page" : "roll",
      heightMm: number(paper.heightMm), formName: text(paper.formName, 200), marginMm: number(paper.marginMm),
    };
    input.columns = number(job.columns);
  }
  return input;
}

/**
 * @param defaultPrinter () => name of the Windows default printer, used when a job names none
 * @param loadAdapter    replaced in tests
 */
function createReceiptPrinter({ defaultPrinter, loadAdapter = loadWindowsAdapter }) {
  let adapter = null;
  let tail = Promise.resolve();
  const getAdapter = () => (adapter ??= loadAdapter());

  async function run(job) {
    let input;
    let windows;
    try {
      input = readJob(job);
      input.printerName ??= await defaultPrinter();
      if (!input.printerName) throw new Error("No printer is set up on this PC.");
      windows = await getAdapter();
    } catch (error) {
      return { ok: false, sent: false, reason: error.message };
    }
    if (process.env.FYNDYNE_PRINT_DRY_RUN) return { ok: true };   // load tests without using paper (as in silent-print.js)
    try {
      await windows.print(input);
      return { ok: true };
    } catch (error) {
      // only a failure that surely came before the printer is reported as not sent: anything else may have printed
      return { ok: false, sent: error.sent !== false && !NOTHING_DRAWN.test(error.message), reason: error.message };
    }
  }

  return {
    /** One job after another, in the order they came. Never throws -> { ok } | { ok: false, sent, reason } */
    print(job) {
      const queuedAt = Date.now();
      const result = tail.then(async () => {
        const startedAt = Date.now();
        const outcome = await run(job);
        if (!outcome.ok) console.warn(`[print] ${outcome.sent ? "failed" : "not sent"}: ${outcome.reason}`);
        if (process.env.FYNDYNE_PRINT_DEBUG) {
          console.log(`[print-job] ${JSON.stringify({ jobId: job?.jobId, waitedMs: startedAt - queuedAt, tookMs: Date.now() - startedAt, printer: job?.printerName || null, ...outcome })}`);
        }
        return outcome;
      });
      tail = result.catch(() => {});
      return result;
    },
    /** Starts the print process, so the first ticket of the day does not wait for it. false = not available here */
    async warmUp() {
      try {
        (await getAdapter()).warmUp();
        return true;
      } catch (error) {
        console.error("[print] the receipt printing files could not be loaded", error);
        return false;
      }
    },
  };
}

module.exports = { createReceiptPrinter, serviceFolder, NOTHING_DRAWN };
