// Silent printing for the desktop app (KOT of orders taken offline): no print dialog.
const { BrowserWindow } = require("electron");
const { paperGeometry } = require("./paper-geometry");

/**
 * Print an HTML document straight to a printer - no dialog (used for the KOT of orders taken offline).
 * The HTML is rendered in a hidden, sandboxed window sized to the paper width, then printed with a page as tall
 * as the content, so roll (thermal) printers cut right after the ticket.
 *
 * @returns { ok: true } | { ok: false, reason }
 */
async function printHtmlSilently(html, { deviceName, paperWidthMm, printableWidthMm, pageHeightMm } = {}) {
  // Any roll width (37-112 mm and others) or a sheet such as A4 (210 mm). Roll printers can not print the full roll
  // (2" head: 48 of 58 mm, 3" head: 72 of 80 mm); the admin app lays tickets out at that printable width, so
  // Windows does not shrink a full-width page to fit (that made 58 mm tickets print ~17% small).
  const { widthMm, contentWidthMm, leftOffsetMm, pageHeightMicrons } = paperGeometry({ paperWidthMm, printableWidthMm, pageHeightMm });
  const win = new BrowserWindow({
    show: false,
    width: Math.round(((contentWidthMm + leftOffsetMm) * 96) / 25.4),
    height: 600,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(String(html))}`);
    if (leftOffsetMm > 0) await win.webContents.insertCSS(`html { margin-left: ${leftOffsetMm}mm !important; }`);
    const heightPx = await win.webContents.executeJavaScript("Math.ceil(document.documentElement.scrollHeight)");
    // Roll: as tall as the content. Fixed sheet: the page height the user set.
    const heightMicrons = pageHeightMicrons || Math.max(Math.round((Number(heightPx) * 25400) / 96) + 8000, 50000);

    return await new Promise((resolve) => {
      win.webContents.print(
        {
          silent: true,
          printBackground: false,
          deviceName: deviceName || undefined,      // empty = Windows default printer
          margins: { marginType: "none" },
          pageSize: { width: widthMm * 1000, height: heightMicrons },
        },
        (success, reason) => resolve(success ? { ok: true } : { ok: false, reason: reason || "Print failed" }),
      );
    });
  } catch (error) {
    return { ok: false, reason: error.message };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

module.exports = { printHtmlSilently };
