// Vite loads .env files from the app's own root directory (fyndyne-admin),
// not from here. So this script copies the environment file we keep in
// fyndyne-admin-desktop (the desktop app's source of truth for URLs) into
// fyndyne-admin's .env.dev / .env.production before the build runs.
//
// Usage: node scripts/sync-env.js uat        -> copies .env.uat        -> ../fyndyne-admin/.env.dev
//        node scripts/sync-env.js production -> copies .env.production -> ../fyndyne-admin/.env.production
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const target = process.argv[2];

const MAP = {
  uat: { src: ".env.uat", dest: path.join("..", "fyndyne-admin", ".env.dev") },
  production: { src: ".env.production", dest: path.join("..", "fyndyne-admin", ".env.production") },
};

const entry = MAP[target];
if (!entry) {
  console.error(`Usage: node scripts/sync-env.js <uat|production>`);
  process.exit(1);
}

const srcPath = path.join(ROOT, entry.src);
const destPath = path.join(ROOT, entry.dest);

if (!fs.existsSync(srcPath)) {
  console.error(`Missing ${srcPath} — create it first (copy from fyndyne-admin/${path.basename(entry.dest)} as a starting point).`);
  process.exit(1);
}

fs.copyFileSync(srcPath, destPath);
console.log(`Synced ${srcPath} -> ${destPath}`);

// DESKTOP_UPDATE_URL (not a VITE_ var, so Vite ignores it) is the S3 manifest.json the packaged app
// checks for a newer installer — written to update-config.json, which is bundled into the exe.
const match = fs.readFileSync(srcPath, "utf8").match(/^\s*DESKTOP_UPDATE_URL\s*=\s*(.*)$/m);
const manifestUrl = match ? match[1].trim().replace(/^["']|["']$/g, "") : "";
fs.writeFileSync(path.join(ROOT, "update-config.json"), JSON.stringify({ env: target, manifestUrl }, null, 2));
console.log(manifestUrl ? `App updates: ${manifestUrl}` : `App updates disabled (no DESKTOP_UPDATE_URL in ${entry.src})`);

// One version for everything: fyndyne-admin-desktop/package.json is the source of truth, so the exe, the bundled
// screens and fyndyne-admin/package.json always carry the same number. Bump it with `npm version patch --no-git-tag-version`.
const adminPkgPath = path.join(ROOT, "..", "fyndyne-admin", "package.json");
const desktopVersion = require("../package.json").version;
const adminPkgText = fs.readFileSync(adminPkgPath, "utf8");
const adminPkg = JSON.parse(adminPkgText);
if (adminPkg.version !== desktopVersion) {
  const eol = adminPkgText.includes("\r\n") ? "\r\n" : "\n";
  adminPkg.version = desktopVersion;
  fs.writeFileSync(adminPkgPath, JSON.stringify(adminPkg, null, 2).replace(/\n/g, eol) + (adminPkgText.endsWith("\n") ? eol : ""));
  console.log(`fyndyne-admin version set to ${desktopVersion}`);
}
