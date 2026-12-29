const test = require("node:test");
const assert = require("node:assert/strict");
const { isSafeExternalUrl, isOwnUrl, reloadLimiter, closeQuestion } = require("../src/window-guard");

test("only web, mail and phone links are handed to Windows", () => {
  for (const url of ["https://maps.google.com/?q=1", "http://x.in", "mailto:a@b.in", "tel:+911"]) assert.equal(isSafeExternalUrl(url), true, url);
  for (const url of ["file:///C:/Windows/System32/calc.exe", "ms-settings:about", "javascript:alert(1)", "", "nope"]) assert.equal(isSafeExternalUrl(url), false, url);
});

test("own page: exact address only", () => {
  assert.equal(isOwnUrl("http://127.0.0.1:47821/pos", 47821), true);
  for (const url of ["http://127.0.0.1:9100/", "https://127.0.0.1:47821/", "http://127.0.0.1.evil.com:47821/", "about:blank"]) assert.equal(isOwnUrl(url, 47821), false, url);
});

test("a page that keeps crashing is reloaded 3 times in 5 minutes, then not", () => {
  const allow = reloadLimiter();
  assert.deepEqual([0, 1000, 2000, 3000].map((t) => allow(t)), [true, true, true, false]);
  assert.equal(allow(6 * 60 * 1000), true);
});

test("closing asks only when orders are not on the server yet", () => {
  assert.equal(closeQuestion({ pending: 0, syncing: 0, failed: 0 }), null);
  assert.match(closeQuestion({ pending: 1, syncing: 1, failed: 0 }).message, /^2 orders taken offline are not on the server yet\.$/);
  assert.match(closeQuestion({ pending: 0, syncing: 0, failed: 1 }).message, /^1 order needs attention/);
});
