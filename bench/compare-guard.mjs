// Runs the conversation bench with two versions of the echo guard, turn about, and counts what each one
// does: how often the assistant pauses itself for its own echo, and whether a voice still stops it.
//   node bench/compare-guard.mjs --before=<other echo-guard.ts> --rounds=2     run and count
//   node bench/compare-guard.mjs --read=<folder with result files>            count result files again
// Needs what bench/run.mjs needs. It swaps src/consumer/echo-guard.ts while it runs and puts it back.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { here, readArgs } from "./browser.mjs";

const args = readArgs();
const results = path.join(here, "results");
const guard = path.join(here, "..", "src", "consumer", "echo-guard.ts");
const failed = [];

function bench(label, switches) {
  // A profile left by the run before could serve the other version from its cache.
  fs.rmSync(path.join(os.tmpdir(), "speech-bench-chrome"), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  const file = path.join(results, `${label}.json`);
  fs.rmSync(file, { force: true });
  const run = spawnSync(process.execPath, [path.join(here, "run.mjs"), `--label=${label}`, "--log=1", "--timeout=12", ...switches], { encoding: "utf8" });
  const ok = run.status === 0 && fs.existsSync(file);
  console.log(`${new Date().toISOString().slice(11, 19)} ${label}: ${ok ? "done" : `FAILED ${run.stderr?.slice(-600)}`}`);
  if (!ok) failed.push(label);
}

function runAll() {
  const versions = { after: fs.readFileSync(guard), before: fs.readFileSync(args.before) };
  if (versions.after.equals(versions.before)) throw new Error("The two versions are the same file.");
  const tag = args.tag ?? "1";
  const withGuard = (name, label, switches) => {
    fs.writeFileSync(guard, versions[name]);
    bench(`guard-${name}-${label}-${tag}`, switches);
  };
  try {
    // With no guard at all: shows that this echo does make the assistant pause itself.
    for (const delay of [40, 400]) {
      bench(`guard-none-echo-d${delay}-r0-${tag}`, ["--only=echo", `--echoDelay=${delay}`, '--sts={"echoGuard":false}']);
    }
    for (let round = 0; round < Number(args.rounds ?? 1); round++) {
      const order = round % 2 ? ["after", "before"] : ["before", "after"];
      for (const delay of [40, 200, 400]) {
        for (const name of order) withGuard(name, `echo-d${delay}-r${round}`, ["--only=echo", `--echoDelay=${delay}`]);
      }
    }
    for (const [label, switches] of [["headphones", []], ["speakers", ["--echo=-20", "--echoDelay=200"]]]) {
      for (const name of ["after", "before"]) withGuard(name, `voice-${label}-r0`, ["--only=stop-word,interrupt", ...switches]);
    }
  } finally {
    fs.writeFileSync(guard, versions.after);
  }
}

function count(folder) {
  const cells = new Map();
  const add = (key, name, values) => {
    if (!cells.has(key)) cells.set(key, {});
    const cell = (cells.get(key)[name] ??= {});
    for (const [k, v] of Object.entries(values)) cell[k] = (cell[k] ?? 0) + Number(v);
  };
  for (const entry of fs.readdirSync(folder, { recursive: true })) {
    const match = /guard-(before|after|none)-(echo|voice)-([a-z0-9]+)-r\d+-\w+\.json$/.exec(String(entry));
    if (!match) continue;
    const [, name, kind, label] = match;
    for (const row of JSON.parse(fs.readFileSync(path.join(folder, String(entry)), "utf8")).rows) {
      if (row.error) add("tries with an error", name, { tries: 1 });
      else if (kind === "echo") {
        for (const key of [`echo ${row.clip}, ${label.slice(1)} ms late`, "echo, all"]) {
          add(key, name, { tries: 1, withPause: row.selfPauses > 0, pauses: row.selfPauses, stops: row.selfInterrupts });
        }
      } else {
        add(`${row.scenario}, ${label}`, name, { tries: 1, paused: row.paused, stopped: row.confirmed && !row.resumed, stoppedBefore: row.selfInterrupted });
      }
    }
  }
  const lines = ["| what | guard | counts |", "| --- | --- | --- |"];
  for (const [key, names] of [...cells].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))) {
    for (const name of ["none", "before", "after"]) {
      if (names[name]) lines.push(`| ${key} | ${name} | ${Object.entries(names[name]).map(([k, v]) => `${k} ${v}`).join(", ")} |`);
    }
  }
  const text = lines.join("\n");
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

if (!args.read) runAll();
count(args.read ?? results);
if (failed.length) {
  console.error(`Runs that failed: ${failed.join(", ")}`);
  process.exitCode = 1;
}
