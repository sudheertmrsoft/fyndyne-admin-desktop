// Runs first in dist:win / dist:win:prod: stops when this version was already released (git tag desktop-v<version>) and
// the code changed since, so one version number always means one code. Building the same code again is fine, e.g. the
// production installer after the UAT one.
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const CODE = ["src", "scripts", "build", "package.json", "package-lock.json"];
const { version } = require("../package.json");
const tag = `desktop-v${version}`;
const git = (...args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });

if (git("rev-parse", "-q", "--verify", `refs/tags/${tag}`).status === 0) {
  const changed = `${git("diff", "--name-only", tag, "--", ...CODE).stdout}${git("ls-files", "--others", "--exclude-standard", "--", ...CODE).stdout}`.trim();
  if (changed) {
    console.error(`Version ${version} is already released (${tag}) and the code changed since:\n${changed}\nRaise it first: npm version patch --no-git-tag-version`);
    process.exit(1);
  }
}
