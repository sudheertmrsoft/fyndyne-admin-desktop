// Website-style receipt printing (receipt-printer.js) with a fake printer: nothing is printed.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { createReceiptPrinter, serviceFolder, NOTHING_DRAWN } = require("../src/printing/receipt-printer");

const JOB = { jobId: "kot-1", printerName: "Kitchen", text: "KOT #001", paperSize: "80mm" };

/** a printer whose adapter records what it is given; `print` may be replaced to fail */
function fakePrinter({ print, defaultPrinter = async () => "Default printer", loadAdapter } = {}) {
  const sent = [];
  const adapter = { warmUp() {}, print: async (input) => { sent.push(input); return print?.(input); } };
  return { sent, printer: createReceiptPrinter({ defaultPrinter, loadAdapter: loadAdapter || (async () => adapter) }) };
}

const quiet = async (work) => {
  const { warn, error } = console;
  console.warn = console.error = () => {};
  try { return await work(); } finally { Object.assign(console, { warn, error }); }
};

test("jobs print one after another, in the order they came, also after a failed one", async () => {
  const steps = [];
  const { printer } = fakePrinter({
    print: async ({ jobId }) => {
      steps.push(`start ${jobId}`);
      await new Promise((resolve) => setTimeout(resolve, jobId === "kot" ? 30 : 1));
      steps.push(`end ${jobId}`);
      if (jobId === "kot") throw new Error("paper jam");
    },
  });
  const results = await quiet(() => Promise.all(["kot", "bill"].map((jobId) => printer.print({ ...JOB, jobId }))));
  assert.deepStrictEqual(steps, ["start kot", "end kot", "start bill", "end bill"]);
  assert.deepStrictEqual(results.map((result) => result.ok), [false, true]);
});

test("a job without a printer goes to the Windows default printer", async () => {
  const { printer, sent } = fakePrinter();
  assert.deepStrictEqual(await printer.print({ ...JOB, printerName: undefined }), { ok: true });
  await printer.print(JOB);
  assert.deepStrictEqual(sent.map((input) => input.printerName), ["Default printer", "Kitchen"]);
});

test("whatever stops a job before the printer is reported as not sent, never thrown", async () => {
  const cases = [
    [{ defaultPrinter: async () => undefined }, { ...JOB, printerName: "" }],
    [{ defaultPrinter: async () => { throw new Error("spooler stopped"); } }, { ...JOB, printerName: "" }],
    [{ loadAdapter: async () => { throw new Error("files missing"); } }, JOB],
    [{}, undefined],
    [{}, { ...JOB, text: "  " }],
    [{}, { ...JOB, text: "x".repeat(100001) }],
    [{}, { ...JOB, paperSize: "79mm" }],
  ];
  for (const [options, job] of cases) {
    const { printer, sent } = fakePrinter(options);
    const result = await quiet(() => printer.print(job));
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.sent, false, JSON.stringify(result));
    assert.ok(result.reason);
    assert.strictEqual(sent.length, 0);
  }
});

test("only a failure known to come before the printer counts as not sent (no double prints)", async () => {
  for (const [sentFlag, expected] of [[false, false], [true, true], [undefined, true]]) {
    const { printer } = fakePrinter({ print: async () => { throw Object.assign(new Error("failed"), sentFlag === undefined ? {} : { sent: sentFlag }); } });
    assert.deepStrictEqual(await quiet(() => printer.print(JOB)), { ok: false, sent: expected, reason: "failed" });
  }
});

test("paper too wide for the printer counts as not sent, in the print code's own words", async () => {
  const source = fs.readFileSync(path.join(serviceFolder(), "ReceiptDocument.cs"), "utf8");
  const messages = [...source.matchAll(/InvalidOperationException\("([^"]+)"\)/g)].map((match) => match[1]).filter((message) => NOTHING_DRAWN.test(message));
  assert.strictEqual(messages.length, 2, "ReceiptDocument.cs changed its messages: update NOTHING_DRAWN");
  for (const message of messages) {
    const { printer } = fakePrinter({ print: async () => { throw Object.assign(new Error(message), { sent: true }); } });
    assert.strictEqual((await quiet(() => printer.print(JOB))).sent, false);
  }
});

test("custom paper carries only the fields the print code knows", async () => {
  const { printer, sent } = fakePrinter();
  await printer.print({
    ...JOB, paperSize: "custom", columns: 38, outputDirectory: "C:/x",
    paper: { widthMm: 76, mode: "roll", marginMm: 0, formName: "76 roll", source: "manual", printableWidthMm: 70 },
  });
  const [{ paper, columns, ...rest }] = JSON.parse(JSON.stringify(sent));
  assert.deepStrictEqual(paper, { widthMm: 76, mode: "roll", formName: "76 roll", marginMm: 0 });
  assert.strictEqual(columns, 38);
  assert.deepStrictEqual(Object.keys(rest).sort(), ["jobId", "paperSize", "printerName", "text"]);
});

test("warm-up reports whether this way of printing is available", async () => {
  assert.strictEqual(await fakePrinter().printer.warmUp(), true);
  const broken = fakePrinter({ loadAdapter: async () => { throw new Error("files missing"); } });
  assert.strictEqual(await quiet(() => broken.printer.warmUp()), false);
});

test("the website's print files are there, load, and are all packed into the installer", async () => {
  const packed = require("../package.json").build.extraResources.find((entry) => entry.to === "printer");
  assert.strictEqual(packed.from, "../fyndyne-printer");
  assert.deepStrictEqual([...packed.filter].sort(), ["ReceiptDocument.cs", "platform/util.mjs", "platform/windows.mjs", "windows.ps1"]);
  for (const file of packed.filter) assert.ok(fs.existsSync(path.join(serviceFolder(), file)), file);
  const service = await import(require("url").pathToFileURL(path.join(serviceFolder(), "platform", "windows.mjs")).href);
  assert.strictEqual(typeof service.createWindowsAdapter().print, "function");
});
