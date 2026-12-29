// Small decisions of the main window, kept apart from Electron so they can be tested (test/window-guard.test.js).

/** links the app may hand to Windows; anything else (file:, ms-settings:, custom schemes) is ignored */
function isSafeExternalUrl(url) {
  try {
    return ["https:", "http:", "mailto:", "tel:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** is this address our own page? */
function isOwnUrl(url, port) {
  try {
    const { protocol, hostname, port: urlPort } = new URL(url);
    return protocol === "http:" && hostname === "127.0.0.1" && urlPort === String(port);
  } catch {
    return false;
  }
}

/** allows `max` automatic reloads within `windowMs`, so a page that crashes at once does not reload forever */
function reloadLimiter(max = 3, windowMs = 5 * 60 * 1000) {
  let times = [];
  return (now = Date.now()) => {
    times = times.filter((t) => now - t < windowMs);
    if (times.length >= max) return false;
    times.push(now);
    return true;
  };
}

/** question asked when the app is closed with orders that are not on the server yet; null = close without asking */
function closeQuestion(stats) {
  const waiting = (stats.pending || 0) + (stats.syncing || 0);
  const failed = stats.failed || 0;
  if (!waiting && !failed) return null;
  const orders = (n) => `${n} order${n === 1 ? "" : "s"}`;
  const lines = [];
  if (waiting) lines.push(`${orders(waiting)} taken offline ${waiting === 1 ? "is" : "are"} not on the server yet.`);
  if (failed) lines.push(`${orders(failed)} need${failed === 1 ? "s" : ""} attention (click the connection badge at the top).`);
  return {
    message: lines.join("\n"),
    detail: "They stay saved on this PC and are sent the next time FYNDYNE Admin is open with internet.",
  };
}

module.exports = { isSafeExternalUrl, isOwnUrl, reloadLimiter, closeQuestion };
