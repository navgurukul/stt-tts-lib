// Voice check: a test a person runs with their own voice, in real Chrome.
// The page tells them what to say and when; this script opens it, waits,
// writes the result and prints the scorecard.
//
//   npm run bench:voice -- --yes --label=asha-mac-speakers          about 12 minutes
//   npm run bench:voice -- --yes --label=asha --tries=2             about 6 minutes
//   npm run bench:voice -- --yes --label=asha --only=3,5            some parts
//   npm run bench:voice -- --yes --label=asha --stt='{"listenAhead":"always"}'
//
// It uses the real microphone, and what the microphone hears goes to the
// browser's speech service. Nothing is recorded or saved as sound.
import fs from "node:fs";
import path from "node:path";
import { here, openPage, readArgs } from "./browser.mjs";

const args = readArgs();
if (!args.yes) {
  console.log(
    [
      "This test is run by a person. It opens the real microphone and plays the assistant's voice,",
      "and what the microphone hears goes to the browser's speech service for the length of the run.",
      "Nothing is recorded or saved as sound. To go ahead:",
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
for (const key of ["stt", "sts", "lang", "only", "tries", "voice", "meters"]) if (args[key]) query.set(key, args[key]);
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
    "--disable-features=CalculateNativeWinOcclusion",
  );
}

const results = path.join(here, "results");
const save = (name, text) => {
  fs.mkdirSync(results, { recursive: true });
  fs.writeFileSync(path.join(results, name), text);
  return `bench/results/${name}`;
};

const { evaluate, close } = await openPage({ page: "/voice.html", query, profile: "speech-voice-chrome", chromeArgs });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
const limitMs = Number(args.timeout || 40) * 60000;
let rows = [];
let exitCode = 0;
try {
  console.log(args.fakeMic ? "Voice check, dry run with a file for a microphone." : "Voice check open in Chrome. Follow the page; press Start there.");
  let status = "";
  for (;;) {
    const state = JSON.parse(
      await evaluate("JSON.stringify({ status: window.__voiceStatus ?? '', done: Boolean(window.__voiceResult), rows: (window.__voiceRows ?? []).length })"),
    );
    if (state.status !== status) {
      status = state.status;
      console.log(`  ${status}`);
    }
    if (state.rows > rows.length) rows = JSON.parse(await evaluate("JSON.stringify(window.__voiceRows)"));
    if (state.done) break;
    if (Date.now() - started > limitMs) throw new Error(`No result after ${Math.round(limitMs / 60000)} minutes.`);
    await sleep(1000);
  }
  const result = JSON.parse(await evaluate("JSON.stringify(window.__voiceResult)"));
  if (result.error) throw new Error(result.error);
  const file = save(`voice-${label}.json`, JSON.stringify(result, null, 1));
  const markdown = save(`voice-${label}.md`, result.markdown + "\n");
  console.log(`\n${result.text}\n`);
  if (args.fakeMic) console.log("This was a dry run with a file for a microphone: the numbers mean nothing.\n");
  console.log(`Every try: ${file}`);
  console.log(`To paste into a pull request: ${markdown}`);
} catch (error) {
  console.error(String(error?.message ?? error));
  if (rows.length) console.error(`The ${rows.length} tries finished before that: ${save(`voice-${label}-partial.json`, JSON.stringify({ rows }, null, 1))}`);
  exitCode = 1;
} finally {
  await close();
  process.exit(exitCode);
}
