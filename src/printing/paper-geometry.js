// Paper geometry of a silent print: pure, so it can be tested without Electron.
const MIN_WIDTH_MM = 20;
const MAX_WIDTH_MM = 300;

/**
 * Page and layout size for a receipt of any roll width. The admin app lays tickets out at the printable width and
 * passes it as `printableWidthMm`; without it the width is estimated (58 mm rolls print 48 mm, 80 mm print 72 mm,
 * other rolls about 8-10 mm less than their width, sheets use the full width).
 *
 * @returns { widthMm, contentWidthMm, leftOffsetMm, pageHeightMicrons? }
 */
function paperGeometry({ paperWidthMm, printableWidthMm, pageHeightMm } = {}) {
  const requested = Number(paperWidthMm);
  const widthMm = Number.isFinite(requested) && requested >= MIN_WIDTH_MM && requested <= MAX_WIDTH_MM ? requested : 80;
  const printable = Number(printableWidthMm);
  let contentWidthMm;
  if (Number.isFinite(printable) && printable > 0 && printable <= widthMm) contentWidthMm = printable;
  else if (widthMm >= 150) contentWidthMm = widthMm;
  else contentWidthMm = Math.max(MIN_WIDTH_MM, Math.round((widthMm <= 60 ? widthMm - 10 : widthMm - 8) * 2) / 2);
  // The print head sits in the middle of the roll while Chromium prints from the paper's left edge, so the ticket
  // moves right by half the unprintable strip (5 mm on 58 mm paper, 4 mm on 80 mm paper).
  const leftOffsetMm = (widthMm - contentWidthMm) / 2;
  const height = Number(pageHeightMm);
  return {
    widthMm,
    contentWidthMm,
    leftOffsetMm,
    pageHeightMicrons: Number.isFinite(height) && height >= 30 ? Math.round(height * 1000) : undefined,
  };
}

module.exports = { paperGeometry };
