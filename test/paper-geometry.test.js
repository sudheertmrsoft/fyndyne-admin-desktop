const test = require("node:test");
const assert = require("node:assert/strict");
const { paperGeometry } = require("../src/printing/paper-geometry");

test("legacy rolls keep their printable width", () => {
  assert.deepEqual(paperGeometry({ paperWidthMm: 58 }), { widthMm: 58, contentWidthMm: 48, leftOffsetMm: 5, pageHeightMicrons: undefined });
  assert.deepEqual(paperGeometry({ paperWidthMm: 80 }), { widthMm: 80, contentWidthMm: 72, leftOffsetMm: 4, pageHeightMicrons: undefined });
  assert.equal(paperGeometry({ paperWidthMm: 210 }).contentWidthMm, 210);
});

test("any other roll width is honoured, not forced to 58 or 80", () => {
  for (const width of [37, 44, 57, 72, 76, 82.5, 100, 110, 112]) {
    const geometry = paperGeometry({ paperWidthMm: width });
    assert.equal(geometry.widthMm, width);
    assert.ok(geometry.contentWidthMm > 0 && geometry.contentWidthMm < width, `${width} mm prints narrower than the paper`);
    assert.equal(geometry.leftOffsetMm, (width - geometry.contentWidthMm) / 2);
  }
});

test("the layout width sent by the app wins over the estimate", () => {
  assert.equal(paperGeometry({ paperWidthMm: 112, printableWidthMm: 104 }).contentWidthMm, 104);
  assert.equal(paperGeometry({ paperWidthMm: 70, printableWidthMm: 90 }).contentWidthMm, 62);
});

test("fixed sheets carry their height and unusable widths fall back to 80 mm", () => {
  assert.equal(paperGeometry({ paperWidthMm: 148, pageHeightMm: 210 }).pageHeightMicrons, 210000);
  assert.equal(paperGeometry({ paperWidthMm: 5 }).widthMm, 80);
  assert.equal(paperGeometry({ paperWidthMm: "wide" }).widthMm, 80);
});
