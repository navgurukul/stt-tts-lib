// Real-room test: the real microphone, the real loudspeakers and Chrome's own
// recogniser. The assistant's clips play through the library's player; the
// "user" clips are played by another program, so that Chrome's echo canceller
// does not know them and treats them as a voice in the room.
//
//   npm run bench:room -- --yes                    everything, about 15 minutes
//   npm run bench:room -- --yes --voices=m         one voice, about 8 minutes
//   npm run bench:room -- --yes --only=levels,turn
//
// It opens the microphone, plays voices aloud, and what the microphone picks
// up goes to the browser's speech service. Run it in a quiet room, with the
// loudspeakers on (no headphones), and say nothing while it runs.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { here, openPage, readArgs, requireClips } from "./browser.mjs";

const args = readArgs();
if (!args.yes) {
  console.log(
    [
      "This test opens the real microphone, plays voices through the loudspeakers and sends",
      "what the microphone picks up to the browser's speech service for the length of the run.",
      "Run it in a quiet room with nobody talking, loudspeakers on, no headphones:",
      "",
      "  npm run bench:room -- --yes",
    ].join("\n"),
  );
  process.exit(1);
}
requireClips();
const only = (args.only ?? "").split(",").filter(Boolean);
const wanted = (name) => only.length === 0 || only.includes(name);
const voices = (args.voices ?? "m,f").split(",");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------- the voice in the room

/** Plays clips outside the browser. say(id) resolves with the time (ms) playback was asked for. */
function outsideVoice() {
  const clipsDir = path.join(here, "clips");
  if (process.platform !== "win32") {
    // Not run by anyone yet on macOS or Linux.
    const tool = process.platform === "darwin" ? "afplay" : "aplay";
    return {
      ready: Promise.resolve(),
      say: async (id) => {
        const at = Date.now();
        spawn(tool, process.platform === "darwin" ? [path.join(clipsDir, `${id}.wav`)] : ["-q", path.join(clipsDir, `${id}.wav`)], { stdio: "ignore" });
        return at;
      },
      close: () => {},
    };
  }
  const child = spawn(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "room-voice.ps1"), "-Clips", clipsDir],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = readline.createInterface({ input: child.stdout });
  const waiting = [];
  let markReady;
  const ready = new Promise((resolve) => (markReady = resolve));
  lines.on("line", (line) => {
    if (line.trim() === "ready") return markReady();
    waiting.shift()?.(line.trim());
  });
  // If the player dies, every call waiting on it fails instead of hanging with the microphone open.
  let gone = false;
  const lost = (why) => {
    gone = true;
    markReady();
    while (waiting.length) waiting.shift()(`stopped ${why}`);
  };
  child.on("exit", (code) => lost(`exit ${code}`));
  child.on("error", (error) => lost(error.message));
  return {
    ready,
    say: (id) =>
      new Promise((resolve, reject) => {
        if (gone) return reject(new Error(`Could not play ${id}: the outside player has stopped`));
        waiting.push((line) => {
          const [word, , at] = line.split(" ");
          if (word === "played") resolve(Number(at));
          else reject(new Error(`Could not play ${id}: ${line}`));
        });
        child.stdin.write(`${id}\n`);
      }),
    close: () => {
      try { child.stdin.write("quit\n"); } catch {}
      setTimeout(() => child.kill(), 500).unref();
    },
  };
}

// ------------------------------------------------------------------- page

/** --stt='{"sharedMicrophone":false}' and --sts='{...}' apply to every scenario; a scenario's own settings win. */
const readSettings = (name) => {
  if (!args[name]) return {};
  try {
    return JSON.parse(args[name]);
  } catch {
    // Checked before the browser and the microphone are opened.
    console.error(`--${name} must be JSON, for example --${name}='{"sharedMicrophone":false}'. Got: ${args[name]}`);
    process.exit(1);
  }
};
const extraStt = readSettings("stt");
const extraSts = readSettings("sts");

const voice = outsideVoice();
const { evaluate, close } = await openPage({
  page: "/room.html",
  // --meters=0: no level meters, so the page opens no microphone stream of its own.
  query: new URLSearchParams(args.meters === "0" ? { meters: "0" } : {}),
  profile: "speech-room-chrome",
  // The throwaway profile is allowed the microphone without a prompt.
  chromeArgs: ["--window-size=700,600", "--use-fake-ui-for-media-stream"],
});
/** Runs `window.__room.<code>` in the page and returns its value. */
const room = async (code) => {
  const text = await evaluate(`(async () => JSON.stringify((await (window.__room.${code})) ?? null))()`);
  return text === undefined ? null : JSON.parse(text);
};

const db = (x) => Math.round(200 * Math.log10(Math.max(x, 1e-6))) / 10;
const rms = (xs) => (xs.length ? Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / xs.length) : 0);
const median = (xs) => {
  const s = xs.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};
const range = (xs) => {
  const s = xs.filter((x) => x !== null && x !== undefined);
  return s.length ? `median ${median(s)}, ${Math.min(...s)} to ${Math.max(...s)}, ${s.length} runs` : "none";
};
// Level columns, as the page records them.
const T = 0, OUT = 1, MIC = 2, RAW = 3;
const AUDIBLE = 0.004;

/** Events and loudness readings collected over one stretch of a scenario. */
const newBag = () => ({ events: [], levels: [] });
async function gather(bag) {
  const taken = await room("take()");
  bag.events.push(...taken.events);
  bag.levels.push(...taken.levels);
  return bag;
}
async function waitFor(bag, test, timeoutMs) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    await gather(bag);
    if (test(bag)) return true;
    if (Date.now() > until) return false;
    await sleep(150);
  }
}
const of = (bag, type) => bag.events.filter((e) => e.type === type);
/** What happened, as lines of "ms since `zero`, what, text". */
const timeline = (bag, zero) => bag.events.map((e) => `${Math.round(e.t - zero)} ${e.type}${e.text ? ` ${e.text}` : ""}`);
const openWith = (setting) =>
  room(`open(${JSON.stringify({ sts: { ...extraSts, ...setting.sts }, stt: { ...extraStt, ...setting.stt }, log: Boolean(args.log) })})`);

let clips = {};
/** Delay between asking the outside player for a clip and its sound reaching the microphone. */
let outsideDelayMs = 200;
async function sayOutside(id) {
  const playedAt = await voice.say(id);
  const clip = clips[id];
  return { playedAt, start: playedAt + outsideDelayMs + clip.onsetMs, end: playedAt + outsideDelayMs + clip.endMs };
}
const clipIds = (kind) => Object.values(clips).filter((c) => c.kind === kind && voices.includes(c.voice)).map((c) => c.id);
const REPLY = ["a1_f", "a2_f", "a3_f", "a4_f"];

const normalise = (text) =>
  text
    .toLowerCase()
    .replace(/\b42\b/g, "forty two")
    .replace(/\b5\b/g, "five")
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
/**
 * Words lost at the start: where in what was said the recognised text begins,
 * going by the first pair of its first words that was said in that order, or
 * failing that the first of its first three words that was said at all. null
 * when none was (a human has to read `heard`).
 */
function compare(saidText, heardText) {
  const said = normalise(saidText);
  const heard = normalise(heardText);
  let leadLost = heard.length === 0 ? said.length : null;
  // A pair of words first: "I went out" must not be placed at the first "I" of the sentence.
  for (let i = 0; i + 1 < Math.min(4, heard.length) && leadLost === null; i++) {
    const at = said.findIndex((word, k) => word === heard[i] && said[k + 1] === heard[i + 1]);
    if (at >= 0) leadLost = Math.max(0, at - i);
  }
  for (let i = 0; i < Math.min(3, heard.length) && leadLost === null; i++) {
    const at = said.indexOf(heard[i]);
    if (at >= 0) leadLost = Math.max(0, at - i);
  }
  return { words: said.length, leadLost, missing: said.filter((word) => !heard.includes(word)).length };
}

const rows = [];
const summary = {};
const count = (list, test) => `${list.filter(test).length} of ${list.length}`;

// --------------------------------------------------------------- scenarios

/** Noise floor, how loud each voice is at the microphone, and the outside player's delay. */
async function levels() {
  let bag = await gather(newBag());
  await sleep(2500);
  bag = await gather(newBag());
  const floorRaw = rms(bag.levels.map((l) => l[RAW]));
  const floorMic = rms(bag.levels.map((l) => l[MIC]));

  const delays = [];
  const userRaw = [];
  const userMic = [];
  for (const id of clipIds("turn").slice(0, 3)) {
    await gather(newBag());
    const playedAt = await voice.say(id);
    const clip = clips[id];
    await sleep(clip.endMs + 1500);
    bag = await gather(newBag());
    const gate = Math.max(floorRaw * 3, 0.0005);
    const after = bag.levels.filter((l) => l[T] >= playedAt);
    const first = after.findIndex((l, i) => l[RAW] > gate && after[i + 1]?.[RAW] > gate && after[i + 2]?.[RAW] > gate);
    if (first < 0) {
      rows.push({ scenario: "levels", clip: id, error: "the microphone did not hear the outside voice" });
      continue;
    }
    const onset = after[first][T];
    delays.push(Math.round(onset - playedAt - clip.onsetMs));
    const during = after.filter((l) => l[T] >= onset && l[T] <= onset + (clip.endMs - clip.onsetMs));
    userRaw.push(rms(during.map((l) => l[RAW])));
    userMic.push(rms(during.map((l) => l[MIC])));
    rows.push({ scenario: "levels", clip: id, delayMs: delays.at(-1), rawDb: db(userRaw.at(-1)), micDb: db(userMic.at(-1)) });
  }
  // One reading, or a reading far from the usual 0.2 s, means the room was not quiet: keep the usual figure.
  const usable = delays.length >= 2 && median(delays) > 0 && median(delays) < 600;
  if (usable) outsideDelayMs = median(delays);

  await gather(newBag());
  await room(`play(${JSON.stringify(REPLY.slice(0, 2))})`);
  await sleep(300);
  bag = await gather(newBag());
  const playing = bag.levels.filter((l) => l[OUT] > 0.01);
  const out = rms(playing.map((l) => l[OUT]));
  const agentRaw = rms(playing.map((l) => l[RAW]));
  const agentMic = rms(playing.map((l) => l[MIC]));
  rows.push({ scenario: "levels", clip: "assistant", outDb: db(out), rawDb: db(agentRaw), micDb: db(agentMic) });

  summary["Room noise at the microphone (untouched / as the library gets it)"] = `${db(floorRaw)} / ${db(floorMic)} dB`;
  summary["Voice in the room at the microphone (untouched / as the library gets it)"] = userRaw.length
    ? `${db(rms(userRaw))} / ${db(rms(userMic))} dB`
    : "not heard";
  summary["Assistant at the microphone (untouched / as the library gets it)"] = `${db(agentRaw)} / ${db(agentMic)} dB, played at ${db(out)} dB`;
  if (userRaw.length) {
    const kept = db(rms(userMic)) - db(rms(userRaw));
    const assistantKept = db(agentMic) - db(agentRaw);
    summary["Echo taken out by the browser (beyond what it does to a voice in the room)"] = `${Math.round((kept - assistantKept) * 10) / 10} dB`;
  }
  summary["Delay of the outside player"] = `${range(delays)} ms` + (usable ? "" : ` (not used: ${outsideDelayMs} ms assumed. Was the room quiet?)`);
}

/** Every microphone of this computer: which ones hear the loudspeakers? */
async function devices() {
  const quiet = await room("listenOnEveryMicrophone(2000)");
  const playing = room(`play(${JSON.stringify(REPLY.slice(0, 1))})`);
  await sleep(600);
  const assistant = await room("listenOnEveryMicrophone(2500)");
  await playing;
  await sleep(500);
  const id = clipIds("turn")[0];
  await voice.say(id);
  await sleep(clips[id].onsetMs + 250);
  const listenMs = Math.round(Math.min(2500, clips[id].endMs - clips[id].onsetMs - 200));
  const outside = await room(`listenOnEveryMicrophone(${listenMs})`);
  await sleep(clips[id].endMs - listenMs + 800); // let the clip finish
  for (const label of Object.keys(quiet)) {
    rows.push({ scenario: "devices", microphone: label, quietDb: db(quiet[label]), assistantDb: db(assistant[label]), outsideVoiceDb: db(outside[label]) });
    summary[`Microphone "${label}": quiet / assistant playing / voice in the room`] = `${db(quiet[label])} / ${db(assistant[label])} / ${db(outside[label])} dB`;
  }
}

/** How long Chrome's recogniser takes to open and close. */
async function timing() {
  const runs = await room(`recogniserTiming(${Number(args.runs || 10)})`);
  for (const run of runs) rows.push({ scenario: "timing", ...run });
  summary["Recogniser: start() to audio being captured"] = `${range(runs.map((r) => r.audioStartMs))} ms`;
  summary["Recogniser: stop() to end"] = `${range(runs.map((r) => r.stopToEndMs))} ms`;
  const failed = runs.filter((r) => r.error);
  if (failed.length) summary["Recogniser errors"] = failed.map((r) => r.error).join(", ");
}

/** A voice in the room says a turn while the assistant is silent. */
async function turns() {
  const settings = [
    { name: "listen-ahead off", stt: { listenAhead: false } },
    { name: "listen-ahead on", stt: { listenAhead: true } },
  ];
  for (const setting of settings) {
    const mine = [];
    for (const id of clipIds("turn")) {
      await openWith(setting);
      await sleep(1500);
      const bag = await gather(newBag());
      bag.events = [];
      const said = await sayOutside(id);
      await sleep(said.end - Date.now() + 4500);
      await gather(bag);
      await room("close()");
      const finals = of(bag, "final");
      const heard = finals.map((f) => f.text).join(" ");
      const score = compare(clips[id].text, heard);
      const row = {
        scenario: "turn",
        setting: setting.name,
        clip: id,
        said: clips[id].text,
        heard,
        delivered: finals.length > 0,
        endOfTurnMs: finals.length ? Math.round(finals[0].t - said.end) : null,
        leadWordsLost: score.leadLost,
        wordsLost: score.missing,
        words: score.words,
        detectorHeardSpeech: of(bag, "speaking-on").length > 0,
        errors: of(bag, "error").map((e) => e.text).join(", "),
        events: timeline(bag, said.start),
      };
      rows.push(row);
      mine.push(row);
      console.log(`  turn [${setting.name}] ${id}: said "${row.said}" heard "${heard}"`);
      await sleep(400);
    }
    summary[`Turns delivered, ${setting.name}`] = count(mine, (r) => r.delivered);
    summary[`Turns that lost their first word, ${setting.name}`] = `${count(mine, (r) => r.leadWordsLost !== 0)} (${mine.filter((r) => r.leadWordsLost === null).length} unclear: read "heard")`;
    summary[`Words lost, ${setting.name}`] = `${mine.reduce((a, r) => a + r.wordsLost, 0)} of ${mine.reduce((a, r) => a + r.words, 0)}`;
    summary[`End of speech to final text, ${setting.name}`] = `${range(mine.map((r) => r.endOfTurnMs))} ms`;
  }
}

/** Starts the reply and waits until it is audible. Returns false if it never was. */
async function startReply(bag) {
  await room(`speak(${JSON.stringify(REPLY)})`);
  return waitFor(bag, (b) => b.levels.some((l) => l[OUT] > AUDIBLE), 5000);
}

/** The assistant speaks and nobody else does: does it stop for its own voice? */
async function echo() {
  const settings = [
    { name: "echo guard off", sts: { echoGuard: false } },
    { name: "echo guard on", sts: {} },
    { name: "echo guard on, recogniser open during replies", sts: {}, stt: { listenAhead: "always" } },
  ];
  for (const setting of settings) {
    await openWith(setting);
    await sleep(1500);
    const bag = await gather(newBag());
    bag.events = [];
    const audible = await startReply(bag);
    await waitFor(bag, (b) => of(b, "spoken").length > 0, 40000);
    await sleep(2500);
    await gather(bag);
    await room("close()");
    const playing = bag.levels.filter((l) => l[OUT] > 0.01);
    const row = {
      scenario: "echo",
      setting: setting.name,
      audible,
      pausedItself: of(bag, "pause").length,
      interruptedItself: of(bag, "barge-in").length,
      detectorHeardSpeech: of(bag, "speaking-on").length,
      deliveredAsUser: of(bag, "final").map((f) => f.text).join(" | "),
      lastInterim: of(bag, "interim").at(-1)?.text ?? "",
      micDb: db(rms(playing.map((l) => l[MIC]))),
      outDb: db(rms(playing.map((l) => l[OUT]))),
      errors: of(bag, "error").map((e) => e.text).join(", "),
      events: timeline(bag, bag.events[0]?.t ?? 0),
    };
    rows.push(row);
    summary[`Nobody speaking, ${setting.name}: paused itself / interrupted itself`] =
      `${row.pausedItself} / ${row.interruptedItself}` + (row.deliveredAsUser ? `, delivered as the user's words: "${row.deliveredAsUser}"` : "");
    await sleep(500);
  }
}

/** The recogniser alone: does it write down what the loudspeaker plays? */
async function hears(onOurStream = false) {
  const wrote = [];
  const controls = [];
  const which = onOurStream ? "Recogniser on the library's echo-cancelled stream" : "Recogniser alone";
  for (let i = 0; i < Number(args.repeat || 3); i++) {
    const row = await hearsOnce(onOurStream);
    wrote.push(row.recogniserWrote);
    controls.push(row.controlWrote);
    console.log(`  hears: assistant -> "${row.recogniserWrote}", voice in the room -> "${row.controlWrote}"`);
    await sleep(800);
  }
  summary[`${which}, while the assistant played: wrote some of its words`] =
    `${count(wrote, Boolean)}` + (wrote.some(Boolean) ? `, for example "${wrote.find(Boolean)}"` : "");
  summary[`${which}, voice in the room afterwards (the check that it was listening): wrote it down`] = count(controls, Boolean);
}
async function hearsOnce(onOurStream) {
  await room(`startHearing(${onOurStream})`);
  const bag = await gather(newBag());
  bag.events = [];
  await room(`play(${JSON.stringify(REPLY.slice(0, 2))})`);
  await sleep(2500);
  await gather(bag);
  const assistantEnd = Date.now();
  const control = clipIds("turn")[2] ?? clipIds("turn")[0];
  const said = await sayOutside(control);
  await sleep(said.end - Date.now() + 3500);
  await room("stopHearing()");
  await gather(bag);
  const text = (from, to) => {
    const events = bag.events.filter((e) => e.t >= from && e.t < to && e.type.startsWith("heard-") && e.text);
    const finals = events.filter((e) => e.type === "heard-final").map((e) => e.text);
    // Interim text can shrink again before it is final: keep the longest.
    const longest = events.filter((e) => e.type === "heard-interim").reduce((a, e) => (e.text.length > a.length ? e.text : a), "");
    return finals.length ? finals.join(" ") : longest;
  };
  const duringAssistant = text(0, assistantEnd);
  const duringVoice = text(assistantEnd, Infinity);
  const row = {
    scenario: onOurStream ? "hears-own-stream" : "hears",
    assistantSaid: REPLY.slice(0, 2).map((id) => clips[id].text).join(" "),
    recogniserWrote: duringAssistant,
    controlSaid: clips[control].text,
    controlWrote: duringVoice,
    errors: of(bag, "error").map((e) => e.text).join(", "),
    events: timeline(bag, bag.events[0]?.t ?? 0),
  };
  rows.push(row);
  return row;
}

/** A voice in the room speaks 1.5 s into the assistant's reply. */
async function over(scenario, kind, settings) {
  for (const setting of settings) {
    const mine = [];
    for (const id of clipIds(kind)) {
      await openWith(setting);
      await sleep(1500);
      const bag = await gather(newBag());
      bag.events = [];
      if (!(await startReply(bag))) {
        rows.push({ scenario, setting: setting.name, clip: id, error: "assistant never audible" });
        await room("close()");
        continue;
      }
      await sleep(1500);
      const said = await sayOutside(id);
      await sleep(said.end - Date.now() + 4500);
      await gather(bag);
      await room("close()");
      const from = said.start - 200;
      const pause = of(bag, "pause").find((e) => e.t >= from);
      const quietAtEnd = bag.levels.filter((l) => l[T] > said.end + 3000).every((l) => l[OUT] < AUDIBLE);
      const during = bag.levels.filter((l) => l[T] >= said.start && l[T] <= said.end);
      const row = {
        scenario,
        setting: setting.name,
        clip: id,
        said: clips[id].text,
        pausedBeforeTheVoice: of(bag, "pause").filter((e) => e.t < from).length,
        paused: Boolean(pause),
        pausedAfterMs: pause ? Math.round(pause.t - said.start) : null,
        detectorHeardSpeech: of(bag, "speaking-on").some((e) => e.t >= from),
        interrupted: of(bag, "barge-in").some((e) => e.t >= from),
        assistantQuietAtEnd: quietAtEnd,
        heard: of(bag, "final").map((f) => f.text).join(" | "),
        lastInterim: of(bag, "interim").at(-1)?.text ?? "",
        micDbDuringVoice: db(rms(during.map((l) => l[MIC]))),
        untouchedDbDuringVoice: db(rms(during.map((l) => l[RAW]))),
        errors: of(bag, "error").map((e) => e.text).join(", "),
        events: timeline(bag, said.start),
      };
      rows.push(row);
      mine.push(row);
      console.log(`  ${scenario} [${setting.name}] ${id}: paused ${row.paused}, interrupted ${row.interrupted}, heard "${row.heard}"`);
      await sleep(500);
    }
    summary[`${scenario}, ${setting.name}: assistant paused / interrupted`] =
      `${count(mine, (r) => r.paused)} / ${count(mine, (r) => r.interrupted)}; pause after ${range(mine.map((r) => r.pausedAfterMs))} ms`;
    const early = mine.reduce((a, r) => a + r.pausedBeforeTheVoice, 0);
    if (early) summary[`${scenario}, ${setting.name}: pauses before the voice spoke`] = String(early);
  }
}

// --------------------------------------------------------------------- run

let exitCode = 0;
const started = Date.now();
// Never left running with the microphone open: --timeout=<minutes>, 30 unless given.
setTimeout(async () => {
  console.error("Real-room test timed out; closing the browser.");
  voice.close();
  await close();
  process.exit(1);
}, Number(args.timeout || 30) * 60000).unref();
try {
  await voice.ready;
  for (let i = 0; !(await evaluate("Boolean(window.__room)")); i++) {
    if (i > 100) throw new Error("The room page did not load");
    await sleep(300);
  }
  await room("ready");
  clips = await room("clips()");
  console.log("Real-room test running. Keep the room quiet.");
  if (args.volume) await room(`setVolume(${Number(args.volume)})`);
  const usual = [{ name: "usual settings", sts: {} }];
  const guardOff = { name: "echo guard off", sts: { echoGuard: false } };
  const steps = [
    ["devices", devices],
    ["levels", levels],
    ["timing", timing],
    ["turn", turns],
    ["echo", echo],
    ["hears", () => hears(false)],
    ["hears-own-stream", () => hears(true)],
    ["interrupt", () => over("interrupt", "interrupt", [...usual, guardOff])],
    ["stop-word", () => over("stop-word", "stop", [...usual, guardOff, { name: "recogniser open during replies", sts: {}, stt: { listenAhead: "always" } }])],
    ["backchannel", () => over("backchannel", "backchannel", usual)],
  ];
  for (const [name, run] of steps) {
    // The levels step also measures the outside player's delay, which the others need.
    const needsNoLevels = args.meters === "0" || only.every((n) => n === "devices" || n === "timing");
    if (!wanted(name) && !(name === "levels" && !needsNoLevels)) continue;
    if (name === "levels" && args.meters === "0") continue;
    console.log(`- ${name}`);
    await run();
  }
  const label = args.label || "room";
  // Says whether the conversations really had the recogniser on the detector's stream.
  const starts = await room("recogniserStarts()");
  summary["Recogniser sessions started on the shared stream / on its own microphone"] = `${starts.onTheSharedStream} / ${starts.onItsOwnMicrophone}`;
  fs.mkdirSync(path.join(here, "results"), { recursive: true });
  fs.writeFileSync(path.join(here, "results", `${label}.json`), JSON.stringify({ when: new Date().toISOString(), voices, stt: extraStt, sts: extraSts, volume: args.volume ?? "1", recogniserStarts: starts, summary, rows }, null, 1));
  console.log(`\nReal-room test: ${label}   (${Math.round((Date.now() - started) / 1000)} s)`);
  const width = Math.max(...Object.keys(summary).map((k) => k.length));
  for (const [key, value] of Object.entries(summary)) console.log(`  ${key.padEnd(width)}  ${value}`);
  console.log(`\nEvery row: bench/results/${label}.json`);
} catch (error) {
  console.error(String(error?.stack ?? error));
  exitCode = 1;
} finally {
  voice.close();
  await close();
  process.exit(exitCode);
}
