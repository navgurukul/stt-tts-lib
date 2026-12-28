// Shared by run.mjs and room.mjs: serves a bench page with Vite, opens it in
// Chrome and returns a way to run code in the page.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

export const here = path.dirname(fileURLToPath(import.meta.url));

/** Command-line switches as an object: --only=turn --headed → { only: "turn", headed: "true" }. */
export function readArgs() {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, ...v] = a.replace(/^--/, "").split("=");
      return [k, v.join("=") || "true"];
    }),
  );
}

export function requireClips() {
  if (!fs.existsSync(path.join(here, "clips", "meta.json"))) {
    throw new Error("No clips. Run bench/make-clips.ps1 (Windows) or add your own: see bench/README.md.");
  }
}

/**
 * Returns a function that runs an expression in the page behind this debugging socket; a promise is
 * waited for. It throws what the page throws, and also when Chrome itself cannot answer, for example
 * because the page was replaced by another while the expression ran.
 */
export function pageEvaluator(ws) {
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); }
  };
  return (expression) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, (d) => {
        const problem = d.result?.exceptionDetails;
        if (d.error) reject(new Error(`Chrome could not run this in the page: ${d.error.message}`));
        else if (problem) reject(new Error(problem.exception?.description ?? problem.text));
        else resolve(d.result?.result?.value);
      });
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    });
}

/**
 * Chrome lists the page under its address while it is still opening it. A question asked then can be
 * lost with the empty page it was asked in, so ask only for this until the page itself answers.
 */
export async function untilPageIsOpen(evaluate, origin, { tries = 100, waitMs = 100 } = {}) {
  let last = "it is still opening";
  for (let i = 0; i < tries; i++) {
    try {
      if (await evaluate(`location.origin === ${JSON.stringify(origin)} && document.readyState !== "loading"`)) return;
    } catch (error) {
      last = String(error?.message ?? error);
    }
    await new Promise((r) => setTimeout(r, waitMs));
  }
  throw new Error(`The bench page did not open in Chrome: ${last}`);
}

/**
 * @param page        path of the page on the server, for example "/" or "/room.html"
 * @param query       URLSearchParams for the page
 * @param profile     name of a throwaway Chrome profile in the temp folder
 * @param chromeArgs  switches for Chrome besides the ones every bench needs
 */
export async function openPage({ page, query, profile, chromeArgs }) {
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
  // Vite ends the script itself on SIGTERM, without waiting for Chrome. stopOnSignal below does both.
  process.removeAllListeners("SIGTERM");

  const origin = "http://localhost:5391";
  const cdpPort = 9339;
  const chrome = spawn(
    chromePath,
    [
      `--user-data-dir=${path.join(os.tmpdir(), profile)}`,
      `--remote-debugging-port=${cdpPort}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--autoplay-policy=no-user-gesture-required",
      ...chromeArgs,
      `${origin}${page}?${query}`,
    ],
    { stdio: "ignore" },
  );

  let ws;
  // Ends Chrome and waits until it has ended. A run started while the Chrome of the run before is
  // still going away opens the page but never answers on the debugging port ("Chrome did not open
  // the bench page"). Seen on Windows on a busy machine, where a killed Chrome took 10 to 30 s to go.
  const stopChrome = async () => {
    const ended = () => chrome.exitCode !== null || chrome.signalCode !== null;
    if (ended()) return;
    const gone = new Promise((resolve) => chrome.once("exit", resolve));
    const wait = (ms) => Promise.race([gone, new Promise((resolve) => setTimeout(resolve, ms))]);
    try {
      if (ws?.readyState === 1) {
        ws.send(JSON.stringify({ id: 0, method: "Browser.close" }));
        await wait(5000);
      }
    } catch {}
    if (!ended()) {
      try {
        // On Windows kill() ends one process and leaves Chrome's others to notice; taskkill ends them all.
        if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(chrome.pid), "/T", "/F"], { stdio: "ignore" });
        else chrome.kill();
      } catch {}
      await wait(30000);
    }
  };
  // Stopped from outside (Ctrl-C, a time limit, a closed terminal) the script never reaches close().
  // Without this its Chrome stays open, for bench:room with the microphone on, and holds the debugging port.
  // A second signal does not wait: the script ends and the "exit" listener kills Chrome.
  let stopping = false;
  const stopOnSignal = async (signal) => {
    const code = 128 + os.constants.signals[signal];
    if (stopping) process.exit(code);
    stopping = true;
    await stopChrome();
    process.exit(code);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stopOnSignal);
  process.on("exit", () => {
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill("SIGKILL");
  });
  const close = async () => {
    await stopChrome();
    try { ws?.close(); } catch {}
    await server.close();
  };
  try {
    let target;
    for (let i = 0; i < 60 && !target; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
        target = list.find((t) => t.type === "page" && t.url.startsWith(origin));
      } catch {}
    }
    if (!target) throw new Error("Chrome did not open the bench page");
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  } catch (error) {
    await close();
    throw error;
  }
  const evaluate = pageEvaluator(ws);
  try {
    await untilPageIsOpen(evaluate, origin);
  } catch (error) {
    await close();
    throw error;
  }
  return { evaluate, close };
}
