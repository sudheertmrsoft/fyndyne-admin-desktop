// Permanent record of every installer of the desktop app. electron-builder builds straight into
//
//   releases/<env>/exe/v1.0.8/   FYNDYNE-Admin-Setup-1.0.8.exe, release.json
//   RELEASES.md                  one row per release, newest first, linking to its folder
//
// and this script (run after it, see the dist:win scripts) writes release.json and the RELEASES.md row, then removes
// the build leftovers. Building the same version again replaces its files and row.
// Installers are git-ignored (see .gitignore); release.json and RELEASES.md are tracked.
// Old releases/<env>/screens/ folders belong to the screens-only updates the app had before 1.0.3.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.join(__dirname, "..");
const LOG_FILE = path.join(ROOT, "RELEASES.md");
const HEADER = `# FYNDYNE Admin desktop - release log

Every release, newest first. Rows are written by \`scripts/log-release.js\` (do not edit them by hand). Each release has
its own folder under \`releases/<env>/<type>/<version>/\` with its files and a \`release.json\`.

| Date (UTC) | Env | Type | Version | Build | Needs exe | Notes | Folder |
|---|---|---|---|---|---|---|---|
`;
/** what electron-builder leaves next to the installer */
const LEFTOVERS = /^(win-unpacked|builder-debug\.yml|builder-effective-config\.yaml|latest\.yml|.+\.blockmap)$/;

const cell = (value) => String(value ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim() || "-";

/** adds a row; a re-run for the same env + type + version replaces its row instead of duplicating it */
function writeRow({ date, env, type, version, build, needsExe, notes, folder }) {
  const rows = fs.existsSync(LOG_FILE)
    ? fs.readFileSync(LOG_FILE, "utf8").split(/\r?\n/).filter((line) => /^\| \d{4}-\d{2}-\d{2}T/.test(line))
    : [];
  const row = `| ${cell(date)} | ${cell(env)} | ${cell(type)} | ${cell(version)} | ${cell(build)} | ${cell(needsExe)} | ${cell(notes)} | ${cell(folder)} |`;
  const kept = rows.filter((line) => {
    const cells = line.split(/(?<!\\)\|/).map((c) => c.trim());
    return !(cells[2] === cell(env) && cells[3] === cell(type) && cells[4] === cell(version));
  });
  const sorted = [row, ...kept].sort((a, b) => b.localeCompare(a));
  fs.writeFileSync(LOG_FILE, `${HEADER}${sorted.join("\n")}\n`);
}

/** Writes release.json (each installer's size and sha256) into releases/<env>/exe/v<version>/ and the RELEASES.md row. */
function recordRelease({ env, version, build, bundledRelease, notes }) {
  const folder = `releases/${env}/exe/v${version}/`;
  const dir = path.join(ROOT, folder);
  const names = [`FYNDYNE-Admin-Setup-${version}.exe`, `FYNDYNE-Admin-Portable-${version}.exe`].filter((name) => fs.existsSync(path.join(dir, name)));
  if (!names.length) throw new Error(`No installer in ${dir} - nothing recorded`);
  const files = names.map((name) => {
    const data = fs.readFileSync(path.join(dir, name));
    return { name, size: data.length, sha256: crypto.createHash("sha256").update(data).digest("hex") };
  });
  const release = {
    env, type: "exe", version: `v${version}`, build, date: fs.statSync(path.join(dir, names[0])).mtime.toISOString(),
    needsExe: null, notes, files, bundledScreens: { build, release: bundledRelease },
  };
  fs.writeFileSync(path.join(dir, "release.json"), JSON.stringify(release, null, 2));
  writeRow({ ...release, folder });
  return dir;
}

if (require.main === module) {
  const { version } = require("../package.json");
  const { env } = JSON.parse(fs.readFileSync(path.join(ROOT, "update-config.json"), "utf8"));
  const screens = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", "renderer-version.json"), "utf8"));
  const dir = recordRelease({ env, version, build: screens.version, bundledRelease: screens.release, notes: `Installer with screens v${screens.release}` });
  for (const name of fs.readdirSync(dir)) if (LEFTOVERS.test(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  console.log(`\nSaved ${version} (${env}) in ${dir} and added it to RELEASES.md`);
}

module.exports = { recordRelease };
