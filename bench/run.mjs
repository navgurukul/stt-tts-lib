// Runs the conversation bench in headless Chrome and prints the scores.
//   npm run bench                       all scenarios
//   npm run bench -- --only=turn,pause  some scenarios
//   npm run bench -- --stt='{"vad":{"minSilenceMs":800}}' --label=short-silence
//   npm run bench -- --only=interrupt,stop-word --echo=-12   (loudspeaker echo on throughout)
// Needs Node 22 or newer and Google Chrome (set CHROME_PATH if it is not found).
import fs from "node:fs";
import path from "node:path";
import { here, openPage, readArgs, requireClips } from "./browser.mjs";

const args = readArgs();
requireClips();

const query = new URLSearchParams();
for (const key of ["only", "stt", "sts", "model", "voices", "echo", "echoLevels", "echoDelay", "log"]) if (args[key]) query.set(key, args[key]);
const { evaluate, close } = await openPage({
  page: "/",
  query,
  profile: "speech-bench-chrome",
  chromeArgs: [args.headed ? "--window-size=700,500" : "--headless=new", "--mute-audio"],
});

let exitCode = 0;
try {
  const started = Date.now();
  const limitMs = Number(args.timeout || 25) * 60000;
  let result;
  for (;;) {
    result = await evaluate("window.__benchResult ? JSON.stringify(window.__benchResult) : ''");
    if (result) break;
    if (Date.now() - started > limitMs) throw new Error("Bench timed out. Last log:\n" + (await evaluate("document.getElementById('log')?.textContent")));
    await new Promise((r) => setTimeout(r, 2000));
  }
  const data = JSON.parse(result);
  if (data.error) throw new Error(data.error + "\n" + (data.log || []).slice(-20).join("\n"));

  const label = args.label || "latest";
  fs.mkdirSync(path.join(here, "results"), { recursive: true });
  fs.writeFileSync(path.join(here, "results", `${label}.json`), JSON.stringify(data, null, 1));
  console.log(`\nConversation bench: ${label}   (${Math.round((Date.now() - started) / 1000)} s)`);
  console.log(`settings: stt=${JSON.stringify(data.stt)} sts=${JSON.stringify(data.sts)}`);
  const width = Math.max(...Object.keys(data.summary).map((k) => k.length));
  for (const [key, value] of Object.entries(data.summary)) console.log(`  ${key.padEnd(width)}  ${value}`);
  console.log(`\nEvery row: bench/results/${label}.json`);
} catch (error) {
  console.error(String(error?.message ?? error));
  exitCode = 1;
} finally {
  await close();
  process.exit(exitCode);
}
