// Runs the conversation bench in headless Chrome and prints the scores.
//   npm run bench                       all scenarios
//   npm run bench -- --only=turn,pause  some scenarios
//   npm run bench -- --stt='{"vad":{"minSilenceMs":800}}' --label=short-silence
//   npm run bench -- --only=interrupt,stop-word --echo=-12   (loudspeaker echo on throughout)
// Needs Node 22 or newer and Google Chrome (set CHROME_PATH if it is not found).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
);
const chromePath =
  process.env.CHROME_PATH ||
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find((p) => fs.existsSync(p));
if (!chromePath) throw new Error("Chrome not found. Set CHROME_PATH.");
if (!fs.existsSync(path.join(here, "clips", "meta.json"))) {
  throw new Error("No clips. Run bench/make-clips.ps1 (Windows) or add your own: see bench/README.md.");
}

const server = await createServer({
  root: here,
  configFile: path.join(here, "..", "vite.config.ts"),
  publicDir: false,
  server: { port: 5391, strictPort: true, open: false, watch: null, hmr: false },
  logLevel: "error",
  plugins: [
    {
      name: "bench-clips",
      configureServer(s) {
        s.middlewares.use("/clips", (req, res, next) => {
          const file = path.join(here, "clips", path.basename(decodeURIComponent((req.url || "").split("?")[0])));
          if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return next();
          res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
          fs.createReadStream(file).pipe(res);
        });
      },
    },
  ],
});
await server.listen();

const query = new URLSearchParams();
for (const key of ["only", "stt", "sts", "model", "voices", "echo", "echoLevels", "log"]) if (args[key]) query.set(key, args[key]);
const url = `http://localhost:5391/?${query}`;
const cdpPort = 9339;
const chrome = spawn(
  chromePath,
  [
    args.headed ? "--window-size=700,500" : "--headless=new",
    `--user-data-dir=${path.join(os.tmpdir(), "speech-bench-chrome")}`,
    `--remote-debugging-port=${cdpPort}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
    url,
  ],
  { stdio: "ignore" },
);

let ws;
let exitCode = 0;
try {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      target = list.find((t) => t.type === "page" && t.url.startsWith("http://localhost:5391"));
    } catch {}
  }
  if (!target) throw new Error("Chrome did not open the bench page");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); }
  };
  const evaluate = (expression) =>
    new Promise((resolve) => {
      const id = ++seq;
      waiting.set(id, (d) => resolve(d.result?.result?.value));
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    });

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
  try { ws?.close(); } catch {}
  try { chrome.kill(); } catch {}
  await server.close();
  process.exit(exitCode);
}
