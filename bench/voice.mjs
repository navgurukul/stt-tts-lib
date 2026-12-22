// Voice check: a test a person runs with their own voice, in real Chrome.
// The page tells them what to say and when; this script opens it, waits,
// writes the result and prints the scorecard.
//
//   npm run bench:voice -- --yes --label=asha-mac-speakers          about 14 minutes
//   npm run bench:voice -- --yes --label=asha --tries=2             about 7 minutes
//   npm run bench:voice -- --yes --label=asha --only=3,5            some parts
//   npm run bench:voice -- --yes --label=asha --stt='{"listenAhead":"always"}'
//   npm run bench:voice -- --yes --robot --label=laptop-robot       nobody speaks: a Windows voice says the phrases
//
//   npm run bench:voice -- --yes --label=asha --save-audio --only=3,7   keeps the sound of each try on this machine
//
// It uses the real microphone, and what the microphone hears goes to the
// browser's speech service. Nothing is recorded or saved as sound, unless
// the tester types --save-audio: see bench/voice-audio.mjs.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { here, openPage, readArgs } from "./browser.mjs";
import { audioFolder, saveClips, setAsideEarlierRun } from "./voice-audio.mjs";

const args = readArgs();
if (!args.yes) {
  console.log(
    [
      "This test is run by a person. It opens the real microphone and plays the assistant's voice,",
      "and what the microphone hears goes to the browser's speech service for the length of the run.",
      "Nothing is recorded or saved as sound, unless you add --save-audio. To go ahead:",
      "",
      "  npm run bench:voice -- --yes --label=<your-name-and-machine>",
    ].join("\n"),
  );
  process.exit(1);
}
for (const name of ["stt", "sts"]) {
  if (!args[name]) continue;
  try {
    JSON.parse(args[name]);
  } catch {
    console.error(`--${name} must be JSON, for example --${name}='{"listenAhead":"always"}'. Got: ${args[name]}`);
    process.exit(1);
  }
}
// The label becomes a file name.
const label = (args.label || "voice").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "") || "voice";

const query = new URLSearchParams({ label });
// Which code the run was made on: a result cannot be compared with another without it.
const git = (...gitArgs) => {
  const out = spawnSync("git", gitArgs, { cwd: here, encoding: "utf8" });
  return out.status === 0 ? out.stdout.trim() : null;
};
const commit = git("rev-parse", "--short", "HEAD");
if (commit) query.set("code", git("status", "--porcelain", "--untracked-files=no") ? `${commit}+changes` : commit);
for (const key of ["stt", "sts", "mic", "lang", "only", "tries", "voice", "meters"]) if (args[key]) query.set(key, args[key]);
// Only when typed. The label in the folder's name is the cleaned one, so the page and the runner name the same place.
const keepAudio = Boolean(args["save-audio"]) && !["false", "0", "no"].includes(args["save-audio"]);
if (keepAudio) query.set("saveAudio", "1");
const chromeArgs = ["--window-size=1000,800", "--use-fake-ui-for-media-stream"];
if (args.fakeMic) {
  // For checking that the page itself runs: a file in place of the microphone, no sound out, nobody at the keys.
  // The scores of such a run mean nothing.
  query.set("auto", "1");
  chromeArgs.push(
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${path.resolve(args.fakeMic)}`,
    "--mute-audio",
    "--disable-backgrounding-occluded-windows",
    // On a Mac, Chrome's separate audio process may not read the file, and the microphone is then silent without
    // an error. With the audio in the browser's own process it is heard. Chrome takes only the last
    // --disable-features, so both names are in one switch.
    `--disable-features=CalculateNativeWinOcclusion${process.platform === "darwin" ? ",AudioServiceOutOfProcess" : ""}`,
  );
}

// --robot: a Windows voice says the phrases through the loudspeakers, from outside the browser.
// --robot=f for the other built-in voice, --robot="<name of an installed voice>" for any other.
// It finds what a machine can find before a person is asked for their time. It is no person's run.
const ROBOT_VOICES = { true: "Microsoft David Desktop", m: "Microsoft David Desktop", f: "Microsoft Zira Desktop" };
let robot = null;
if (args.robot) {
  if (process.platform !== "win32") {
    console.error("--robot uses Windows' built-in voices and has only been written for Windows.");
    process.exit(1);
  }
  if ((args.lang || "en-US").toLowerCase().startsWith("hi")) {
    console.error("--robot has no Hindi voice. Run the Hindi script with a person.");
    process.exit(1);
  }
  const voice = ROBOT_VOICES[args.robot] ?? args.robot;
  const child = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "voice-robot.ps1"), "-Voice", voice], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = readline.createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    lines.on("line", (line) => {
      if (line.startsWith("ready")) resolve();
      if (line.startsWith("missing")) reject(new Error(`The voice "${voice}" is not installed on this machine.`));
    });
    child.on("exit", () => reject(new Error("The robot voice stopped before it was ready.")));
  });
  robot = {
    voice,
    ready,
    // A person needs a moment after the cue; so does this, or it would be faster than anyone.
    delayMs: Number(args.robotDelay ?? 400),
    say: (text) => child.stdin.write(`${text.replace(/\s+/g, " ")}\n`),
    close: () => {
      try {
        child.stdin.write("quit\n");
        child.stdin.end();
      } catch {
        // Already gone.
      }
    },
  };
  query.set("robot", voice);
  // Nobody is at the machine to keep the window in front.
  chromeArgs.push("--disable-backgrounding-occluded-windows", "--disable-features=CalculateNativeWinOcclusion");
}

const results = path.join(here, "results");
const audioTo = keepAudio ? audioFolder(results, label) : null;
let audioFiles = 0;
let earlierRun;
const save = (name, text) => {
  fs.mkdirSync(results, { recursive: true });
  fs.writeFileSync(path.join(results, name), text);
  return `bench/results/${name}`;
};

if (robot) {
  try {
    await robot.ready;
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
}
const { evaluate, close } = await openPage({ page: "/voice.html", query, profile: "speech-voice-chrome", chromeArgs });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
const limitMs = Number(args.timeout || 40) * 60000;
let rows = [];
let exitCode = 0;
try {
  console.log(
    args.fakeMic
      ? "Voice check, dry run with a file for a microphone."
      : robot
        ? `Voice check open in Chrome. ${robot.voice} says the phrases through the loudspeakers: keep the room quiet and say nothing.`
        : "Voice check open in Chrome. Follow the page; press Start there.",
  );
  let status = "";
  let said = 0;
  for (;;) {
    const state = JSON.parse(
      await evaluate(
        "JSON.stringify({ status: window.__voiceStatus ?? '', done: Boolean(window.__voiceResult), rows: (window.__voiceRows ?? []).length, say: window.__voiceSay ?? null, audio: (window.__voiceAudio ?? []).length })",
      ),
    );
    // Taken out of the page as they come, so that a run that breaks off keeps what it had.
    if (audioTo && state.audio > 0) {
      // Only once this run has sound of its own: a run that never starts leaves the earlier one where it was.
      if (earlierRun === undefined) earlierRun = setAsideEarlierRun(audioTo);
      audioFiles += saveClips(audioTo, JSON.parse(await evaluate("JSON.stringify(window.__voiceAudio.splice(0))"))).length;
    }
    if (robot && state.say && state.say.n > said) {
      said = state.say.n;
      const text = state.say.text;
      setTimeout(() => robot.say(text), robot.delayMs);
    }
    if (state.status !== status) {
      status = state.status;
      console.log(`  ${status}`);
    }
    if (state.rows > rows.length) rows = JSON.parse(await evaluate("JSON.stringify(window.__voiceRows)"));
    if (state.done) break;
    if (Date.now() - started > limitMs) throw new Error(`No result after ${Math.round(limitMs / 60000)} minutes.`);
    // The robot has to notice a cue about as fast as a person sees the screen turn green.
    await sleep(robot ? 50 : 1000);
  }
  const result = JSON.parse(await evaluate("JSON.stringify(window.__voiceResult)"));
  if (result.error) throw new Error(result.error);
  const file = save(`voice-${label}.json`, JSON.stringify(result, null, 1));
  const markdown = save(`voice-${label}.md`, result.markdown + "\n");
  console.log(`\n${result.text}\n`);
  if (args.fakeMic) console.log("This was a dry run with a file for a microphone: the numbers mean nothing.\n");
  if (robot) console.log("A computer voice said the phrases. This finds faults before a person is asked; it is no person's run.\n");
  if (audioTo) {
    console.log(`The sound of each try: bench/results/${path.basename(audioTo)}/ (${audioFiles} files). It is on this machine only.`);
    if (earlierRun) console.log(`An earlier run had the same label. Its sound is now in bench/results/${earlierRun}/.`);
    console.log("Listen to the files before you send any of them to anybody: another person in the room may be on them.\n");
  }
  console.log(`Every try: ${file}`);
  console.log(`To paste into a pull request: ${markdown}`);
} catch (error) {
  console.error(String(error?.message ?? error));
  if (rows.length) console.error(`The ${rows.length} tries finished before that: ${save(`voice-${label}-partial.json`, JSON.stringify({ rows }, null, 1))}`);
  exitCode = 1;
} finally {
  robot?.close();
  await close();
  process.exit(exitCode);
}
