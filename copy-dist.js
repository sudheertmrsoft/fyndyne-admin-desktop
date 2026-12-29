// Copies the freshly-built ../fyndyne-admin/dist into ./dist so
// electron-builder can bundle it as static assets (files[] in package.json).
// This folder lives as a SIBLING of fyndyne-admin (not nested inside it),
// so the source path points one level up and across.
const fs = require("fs");
const path = require("path");

const SRC = path.join(__dirname, "..", "fyndyne-admin", "dist");
const DEST = path.join(__dirname, "dist");

function copyRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

if (!fs.existsSync(SRC)) {
  console.error(`Build output not found at ${SRC}. Run "npm run build:dev" (or build:prod) in ../fyndyne-admin first.`);
  process.exit(1);
}

// The website's print code is packed from ../fyndyne-printer (extraResources in package.json). electron-builder skips
// missing files without failing, which would build an app that prints the old way - so stop here instead.
const printerFiles = require("./package.json").build.extraResources.find((entry) => entry.to === "printer");
const missing = printerFiles.filter.filter((file) => !fs.existsSync(path.join(__dirname, printerFiles.from, file)));
if (missing.length) {
  console.error(`Print files missing in ${path.join(__dirname, printerFiles.from)}: ${missing.join(", ")}. Check out fyndyne-printer next to this folder first.`);
  process.exit(1);
}

fs.rmSync(DEST, { recursive: true, force: true });
copyRecursive(SRC, DEST);

// Build version (yyyymmddhhmmss) - reported at login (App & Updates, super admin version list).
const version = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
// release = the number users see (v1.0.2). The exe starts at its own version; each publish then counts up (publish-renderer.js).
const release = require("./package.json").version;
fs.writeFileSync(path.join(DEST, "renderer-version.json"), JSON.stringify({ version, release }));
console.log(`Copied ${SRC} -> ${DEST} (frontend build ${version}, release v${release})`);
