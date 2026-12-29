const test = require("node:test");
const assert = require("node:assert");
const { parseMediaName, parsePaperOptions } = require("../src/printing/printer-host-posix");

test("parseMediaName reads sheet, point, mm and inch names", () => {
  assert.deepStrictEqual(parseMediaName("A4"), { widthMm: 210, heightMm: 297 });
  assert.deepStrictEqual(parseMediaName("Letter.Fullbleed"), { widthMm: 215.9, heightMm: 279.4 });
  assert.deepStrictEqual(parseMediaName("X58MMY210MM"), { widthMm: 58, heightMm: 210 });
  assert.deepStrictEqual(parseMediaName("RP80x297"), { widthMm: 80, heightMm: 297 });
  assert.deepStrictEqual(parseMediaName("w226h226"), { widthMm: 79.7, heightMm: 79.7 });
  assert.deepStrictEqual(parseMediaName("3x5in"), { widthMm: 76.2, heightMm: 127 });
  assert.deepStrictEqual(parseMediaName("Custom.80mm"), { widthMm: 80, heightMm: 0 });
  assert.strictEqual(parseMediaName("Photo"), null);
});

test("parsePaperOptions finds the default and marks long forms as rolls", () => {
  const { papers, defaultName } = parsePaperOptions("Resolution/Resolution: *203dpi\nPageSize/Media Size: A4 *X80MMY3276MM X58MMY210MM Custom.WxH\n");
  assert.strictEqual(defaultName, "X80MMY3276MM");
  assert.strictEqual(papers.length, 3);
  assert.strictEqual(papers[1].continuous, true);
  assert.strictEqual(papers[1].heightMm, 0);
  assert.strictEqual(papers[2].continuous, false);
});
