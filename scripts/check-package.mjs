// Packs the library, installs that file in an empty folder, as an app would, and loads every entry point.
// check-dist.mjs only looks whether the files exist; this finds a file left out of the package, a dependency
// that is not declared, and an entry that cannot be loaded. Loading is all it does: nothing speaks or listens.
// Run after `npm run build`. Needs the network (npm install).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

// The README promises that the others load without React installed.
const NEEDS_REACT = new Set([".", "./react"]);

// Known fault (issue 36): these have a `require` build that cannot load, because @realtimex/piper-tts-web
// is ESM-only. Listed so that nothing else hides behind it. When one of them loads, take it off the list.
const REQUIRE_CANNOT_LOAD = new Set([".", "./core", "./stt", "./tts", "./react"]);
const isKnownFault = (output) =>
  output.includes("ERR_PACKAGE_PATH_NOT_EXPORTED") && output.includes("piper-tts-web");

const app = mkdtempSync(join(tmpdir(), "speech-package-"));
const problems = [];
const known = [];

function npm(args, cwd) {
  // Windows needs a shell to start npm; every argument here is ours and has no spaces but the paths.
  const windows = process.platform === "win32";
  const run = spawnSync("npm", windows ? args.map((a) => `"${a}"`) : args, { cwd, encoding: "utf8", shell: windows });
  if (run.status !== 0) throw new Error(`npm ${args[0]} failed:\n${run.error ?? run.stderr}`);
  return run.stdout;
}

const install = (what) => npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", what], app);

function load(entry, condition) {
  const specifier = JSON.stringify(pkg.name + entry.slice(1));
  const [type, get] = condition === "import" ? ["module", `await import(${specifier})`] : ["commonjs", `require(${specifier})`];
  const code = `const m = ${get}; if (Object.keys(m).length === 0) throw new Error("exports nothing");`;
  const run = spawnSync(process.execPath, [`--input-type=${type}`, "-e", code], { cwd: app, encoding: "utf8", timeout: 60_000 });
  return { ok: run.status === 0, output: `${run.error ?? ""}${run.stderr}` };
}

function check(entry) {
  for (const condition of ["import", "require"]) {
    const what = `${condition} of "${pkg.name + entry.slice(1)}"`;
    const { ok, output } = load(entry, condition);
    const listed = condition === "require" && REQUIRE_CANNOT_LOAD.has(entry);
    if (listed && ok) problems.push(`${what} loads now: take "${entry}" off REQUIRE_CANNOT_LOAD in this script`);
    else if (listed && isKnownFault(output)) known.push(what);
    else if (!ok) problems.push(`${what} fails: ${/^\w*Error.*$/m.exec(output)?.[0] ?? output}`);
  }
}

try {
  const [{ filename }] = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", app], root));
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "app", private: true }));
  const entries = Object.keys(pkg.exports).filter((entry) => entry !== "./package.json");

  install(join(app, filename));
  entries.filter((entry) => !NEEDS_REACT.has(entry)).forEach(check);
  install("react");
  entries.filter((entry) => NEEDS_REACT.has(entry)).forEach(check);
} finally {
  rmSync(app, { recursive: true, force: true });
}

for (const what of known) console.log(`known fault (issue 36), cannot load: ${what}`);
if (problems.length > 0) {
  console.error("package check failed:\n" + problems.map((p) => `  - ${p}`).join("\n"));
  process.exit(1);
}
console.log("package check passed");
