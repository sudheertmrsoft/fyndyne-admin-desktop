// Packs ./dist (built by build:renderer / build:renderer:prod) as a frontend update for installed apps:
// release/<env>/screens/v<release>/renderer-<build>.zip
// Upload that zip in the admin app (Desktop Releases). The backend reads the release number, build, minimum exe
// version and notes from inside the zip and keeps manifest.json itself - there is no manifest to make or upload.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const AdmZip = require("adm-zip");
const pkg = require("./package.json");
const { saveRelease } = require("./log-release");

const DIST = path.join(__dirname, "dist");

function notesArg() {
  const i = process.argv.indexOf("--notes");
  // `npm run` on Windows passes arguments through cmd.exe, which escapes spaces and "|" with "^" - drop those
  return i > -1 ? String(process.argv[i + 1] || "").replace(/\^/g, "").trim() : "";
}

const versionInfo = JSON.parse(fs.readFileSync(path.join(DIST, "renderer-version.json"), "utf8"));
const config = JSON.parse(fs.readFileSync(path.join(__dirname, "update-config.json"), "utf8"));
const envDir = path.join(__dirname, "release", config.env, "screens");
const zipName = `renderer-${versionInfo.version}.zip`;

const SEMVER = /^\d+\.\d+\.\d+$/;
function compareSemver(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/**
 * The release number users see (v1.0.3). --release 1.1.0 sets it; otherwise it is the next patch after the
 * highest release already known (live manifest, local releases/ folders) or this exe's version.
 */
function nextRelease(known) {
  const explicit = process.argv.indexOf("--release");
  if (explicit > -1) {
    const value = String(process.argv[explicit + 1] || "").replace(/^v/i, "");
    if (!SEMVER.test(value)) throw new Error(`--release must look like 1.2.3 (got "${value}")`);
    return value;
  }
  const all = [pkg.version, ...known].filter((v) => v && SEMVER.test(v));
  const highest = all.reduce((a, b) => (compareSemver(a, b) >= 0 ? a : b));
  const [major, minor, patch] = highest.split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

/** release numbers already published: the live manifest (kept by the backend) plus the local releases/ folders */
async function knownReleases() {
  const found = [];
  if (config.manifestUrl) {
    try {
      const res = await fetch(config.manifestUrl, { cache: "no-store" });
      if (res.ok) {
        const manifest = await res.json();
        found.push(manifest.release, ...(Array.isArray(manifest.history) ? manifest.history.map((r) => r.release) : []));
      } else {
        console.log(`No manifest on the update server yet (HTTP ${res.status}): this is the first release.`);
      }
    } catch {
      console.log("Update server not reachable - the release number follows the local releases/ folder.");
    }
  }
  const local = path.join(__dirname, "releases", config.env, "screens");
  if (fs.existsSync(local)) for (const dir of fs.readdirSync(local)) found.push(dir.replace(/^v/i, ""));
  return found.filter(Boolean);
}

(async () => {
  const release = nextRelease(await knownReleases());
  const outDir = path.join(envDir, `v${release}`);
  const notes = notesArg();
  const publishedAt = new Date().toISOString();

  // the bundle describes itself: the admin app's Desktop Releases page reads these from the zip
  fs.writeFileSync(
    path.join(DIST, "renderer-version.json"),
    JSON.stringify({ version: versionInfo.version, release, minShellVersion: pkg.version, notes }),
  );

  const zip = new AdmZip();
  // the local server does not serve the precompressed .br/.gz copies
  zip.addLocalFolder(DIST, "", (file) => !/\.(br|gz)$/.test(file));
  const data = zip.toBuffer();

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, zipName), data);

  // permanent record inside the project: releases/<env>/screens/v<release>/ + a row in RELEASES.md
  const releaseDir = saveRelease({
    env: config.env,
    type: "screens",
    version: `v${release}`,
    build: versionInfo.version,
    date: publishedAt,
    needsExe: `>= ${pkg.version}`,
    notes,
    files: [path.join(outDir, zipName)],
    extra: { minShellVersion: pkg.version, sha256: crypto.createHash("sha256").update(data).digest("hex") },
  });

  console.log(`\nFrontend update v${release} (build ${versionInfo.version}, ${(data.length / 1048576).toFixed(1)} MB) ready:`);
  console.log(`  ${path.join(outDir, zipName)}`);
  console.log(`Saved in ${releaseDir} and added to RELEASES.md`);
  console.log(`\nNext: upload that zip in the admin app (Desktop Releases) - nothing else to upload.`);
})();
