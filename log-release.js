// Permanent record of every release of the desktop app, kept inside the project (not in the git-ignored
// release/ build folder):
//
//   releases/<env>/screens/v1.0.3/   renderer-<build>.zip, manifest.json, release.json
//   releases/<env>/exe/v1.0.2/       FYNDYNE-Admin-Setup-1.0.2.exe, release.json
//   RELEASES.md                      one row per release, newest first, linking to its folder
//
// One folder per version: running the same version again (a rebuild) replaces that folder and its row.
// The zip / exe files are git-ignored (see .gitignore); release.json, manifest.json and RELEASES.md are tracked.
//
//   publish-renderer.js calls saveRelease() for a screens update.
//   `node log-release.js exe` runs after electron-builder (see the dist:win scripts) for an exe build.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const LOG_FILE = path.join(__dirname, "RELEASES.md");
const RELEASES_ROOT = path.join(__dirname, "releases");
const HEADER = `# FYNDYNE Admin desktop - release log

Every screens update and exe build, newest first. Rows are written by \`publish-renderer.js\` and \`log-release.js\`
(do not edit them by hand). Each release has its own folder under \`releases/<env>/<screens|exe>/<version>/\`
with its files and a \`release.json\`.

| Date (UTC) | Env | Type | Version | Build | Needs exe | Notes | Folder |
|---|---|---|---|---|---|---|---|
`;

const cell = (value) => String(value ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim() || "-";
const megabytes = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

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

/**
 * Saves one release: clears and recreates releases/<env>/<type>/<version>/, copies the files into it, writes
 * release.json (with each file's size and sha256) and adds the RELEASES.md row. Returns the folder.
 */
function saveRelease({ env, type, version, build, date, needsExe, notes, files, extra }) {
  const dir = path.join(RELEASES_ROOT, env, type, version);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // a file is a path, or { file, as } to store it under another name
  const saved = files.map((entry) => {
    const file = typeof entry === "string" ? entry : entry.file;
    const name = typeof entry === "string" ? path.basename(file) : entry.as;
    fs.copyFileSync(file, path.join(dir, name));
    return { name, size: fs.statSync(file).size, sha256: sha256(file) };
  });
  fs.writeFileSync(
    path.join(dir, "release.json"),
    JSON.stringify({ env, type, version, build, date, needsExe: needsExe || null, notes: notes || "", files: saved, ...extra }, null, 2),
  );
  const folder = path.relative(__dirname, dir).split(path.sep).join("/");
  writeRow({ date, env, type, version, build, needsExe, notes, folder: `${folder}/` });
  return dir;
}

/** exe build: called after electron-builder */
function recordExeBuild() {
  const pkg = require("./package.json");
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, "update-config.json"), "utf8"));
  const bundled = JSON.parse(fs.readFileSync(path.join(__dirname, "dist", "renderer-version.json"), "utf8"));
  const outDir = path.join(__dirname, "release", config.env, "exe", `v${pkg.version}`);
  const installer = path.join(outDir, `FYNDYNE-Admin-Setup-${pkg.version}.exe`);
  if (!fs.existsSync(installer)) {
    console.warn(`log-release: ${installer} not found - nothing recorded`);
    return;
  }
  const dir = saveRelease({
    env: config.env,
    type: "exe",
    version: `v${pkg.version}`,
    build: bundled.version,
    date: fs.statSync(installer).mtime.toISOString(),
    needsExe: null,
    notes: `Installer with screens ${bundled.release ? `v${bundled.release}` : `build ${bundled.version}`}`,
    files: [installer],
    extra: { bundledScreens: { build: bundled.version, release: bundled.release || null } },
  });
  console.log(`\nSaved exe ${pkg.version} (${config.env}) in ${dir} and added it to RELEASES.md`);
}

if (require.main === module) {
  if (process.argv[2] === "exe") recordExeBuild();
  else console.log("Usage: node log-release.js exe");
}

module.exports = { saveRelease, megabytes };
