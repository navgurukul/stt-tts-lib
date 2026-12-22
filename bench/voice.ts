/**
 * Voice check, page side: a test a person runs with their own voice.
 *
 * Everything is the real thing: the microphone, the loudspeakers or headset,
 * Chrome's own recogniser and the library's Piper voice. The page says what
 * to say and when, notes what the library and Chrome do, and hands each try
 * to bench/voice-check.ts to be judged. bench/voice.mjs opens this page and
 * writes the result. See bench/README.md, "Voice check".
 *
 * The recogniser tap, the noted player and the loudness meter are copied from
 * room.ts on purpose: sharing them means editing room.ts, which needs a real
 * room to check again. Bring them together when somebody next runs bench:room.
 */

import { speechRuntime } from "../src/consumer/runtime.js";
import { conversationVadOptions, createSpeechToSpeechControls } from "../src/consumer/speech-to-speech.js";
import { createTextToSpeechControls, initializeTextToSpeech } from "../src/consumer/text-to-speech.js";
import { useSharedAudioPlayer } from "../src/consumer/shared-audio-player.js";
import { VADController } from "../src/stt/vad-controller.js";
import type { SpeechToSpeechInitConfig } from "../src/consumer/types.js";
import {
  LONG_REPLY,
  pcm16Base64,
  SHORT_SOUND,
  scorecard,
  sayings,
  scoreTry,
  scriptFor,
  stepsOf,
  STOP_QUESTION,
  voiceThreshold,
  toMarkdown,
  toText,
  windowMs,
  type Row,
  type RunInfo,
  type Step,
  type TryEvent,
} from "./voice-check.js";

const query = new URLSearchParams(location.search);
const readJson = (name: string): Record<string, unknown> => {
  try {
    return JSON.parse(query.get(name) || "{}");
  } catch {
    throw new Error(`--${name} must be JSON`);
  }
};
/** A dry run of the page itself: nobody presses keys. Proves nothing about voices. */
const auto = query.get("auto") === "1";
/**
 * A computer voice says the phrases in place of a person: the name of that voice. The runner plays it
 * through the loudspeakers from outside the browser, when `window.__voiceSay` changes. Nobody presses keys.
 */
const robot = query.get("robot") || "";
const language = query.get("lang") || "en-US";
const voiceId = query.get("voice") || "en_US-hfc_female-medium";
const withMeters = query.get("meters") !== "0";
/**
 * The tester asked for the sound of each try to be kept (`--save-audio`). Off unless they typed it.
 * The pieces go to the runner, which writes them into one folder on this machine. Nothing is sent anywhere.
 */
const saveAudio = query.get("saveAudio") === "1";
const audioFolderName = `bench/results/audio-${query.get("label") || "voice"}/`;

const now = () => Date.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const $ = (id: string) => document.getElementById(id) as HTMLElement;
if (saveAudio) {
  $("saving").textContent = `The sound of each try is being saved on this computer, in ${audioFolderName} Nothing is sent anywhere.`;
  $("saving").hidden = false;
  $("sound-note").textContent = `The sound of each try is saved on this computer, in ${audioFolderName}`;
}

// ------------------------------------------------------------------- notes

let events: TryEvent[] = [];
const mark = (type: string, text?: string) => {
  events.push({ t: now(), type, text });
  $("log").textContent = events.slice(-12).map((e) => `${e.t % 100000} ${e.type} ${e.text ?? ""}`).join("\n");
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden) mark("hidden");
});

// ------------------------------------------------------------------ screen

type Tone = "wait" | "go" | "hush" | "ask";
function show(tone: Tone, title: string, say = "", hint = ""): void {
  document.body.className = tone === "wait" ? "" : tone;
  $("title").textContent = title;
  $("say").textContent = say;
  $("hint").textContent = hint;
}

/** Waits for one of these keys. In a dry run, answers `whenAuto` at once. */
function key(keys: string[], whenAuto: string): Promise<string> {
  if (auto || robot) return Promise.resolve(whenAuto);
  return new Promise((resolve) => {
    const onKey = (event: KeyboardEvent) => {
      const pressed = event.key.toLowerCase();
      if (!keys.includes(pressed)) return;
      window.removeEventListener("keydown", onKey);
      resolve(pressed);
    };
    window.addEventListener("keydown", onKey);
  });
}

// ------------------------------------------------- Chrome's own recogniser

interface Recogniser extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(track?: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
}
type Results = ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
{
  const w = window as unknown as Record<string, (new () => EventTarget) | undefined>;
  const Original = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  if (Original) {
    class Tapped extends Original {
      constructor() {
        super();
        for (const type of ["start", "audiostart", "speechstart", "speechend", "audioend", "end", "nomatch"]) {
          this.addEventListener(type, () => mark(`chrome-${type}`));
        }
        this.addEventListener("error", (event) => mark("chrome-error", (event as unknown as { error: string }).error));
        this.addEventListener("result", (event) => {
          const results = (event as unknown as { results: Results }).results;
          mark("chrome-result", Array.from(results).map((r) => (r.isFinal ? "[final] " : "") + r[0].transcript.trim()).join(" | "));
        });
      }
    }
    w.SpeechRecognition = Tapped;
    w.webkitSpeechRecognition = Tapped;
  }
}

// ------------------------------------------------------------------ meters

const player = useSharedAudioPlayer();
/** Below this the assistant is not audible. RMS, full scale 1. */
const AUDIBLE = 0.004;
const db = (x: number) => Math.round(200 * Math.log10(Math.max(x, 1e-6))) / 10;
const rms = (xs: number[]) => (xs.length ? Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / xs.length) : 0);

/** [time, what the player puts out, the microphone as the library gets it]. Every 20 ms. */
let levels: number[][] = [];
/**
 * For noting when a paused reply sounds again. The library carries on by itself, without calling the
 * player's `resume`, so the meter has to see it. null: no pause is open. false: paused, the player has
 * not gone quiet yet. true: quiet since the pause.
 */
let quietSincePause: boolean | null = null;
let microphoneName = "not looked at";
async function startMeters(): Promise<void> {
  let microphone = () => 0;
  if (withMeters) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true },
    });
    microphoneName = stream.getAudioTracks()[0]?.label || "unnamed";
    const ctx = new AudioContext();
    // Under 100 Hz off first: some microphones sit a step away from zero.
    const highpass = ctx.createBiquadFilter();
    highpass.type = "highpass";
    highpass.frequency.value = 100;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(highpass).connect(analyser);
    const buf = new Float32Array(1024);
    microphone = () => {
      analyser.getFloatTimeDomainData(buf);
      let squares = 0;
      for (let i = 0; i < buf.length; i++) squares += buf[i] * buf[i];
      return Math.sqrt(squares / buf.length);
    };
  }
  const round = (x: number) => Math.round(x * 1e5) / 1e5;
  setInterval(() => {
    const out = player.getOutputLevel?.() ?? 0;
    if (quietSincePause !== null) {
      if (out <= AUDIBLE) quietSincePause = true;
      else if (quietSincePause) {
        quietSincePause = null;
        mark("resume");
      }
    }
    levels.push([now(), round(out), round(microphone())]);
    if (levels.length > 60000) levels.splice(0, 30000);
  }, 20);
}
const levelsSince = (from: number) => levels.filter((l) => l[0] >= from);
const audibleLately = (ms: number) => levelsSince(now() - ms).some((l) => l[1] > AUDIBLE);
async function waitUntil(test: () => boolean, timeoutMs: number): Promise<boolean> {
  const until = now() + timeoutMs;
  while (now() < until) {
    if (test()) return true;
    await sleep(50);
  }
  return test();
}

// ------------------------------------------------------- the assistant's voice

const splitSentences = (text: string) => text.split(/(?<=[.!?;])\s+/).map((s) => s.trim()).filter(Boolean);
const spoken = new Map<string, { audio: Float32Array; sampleRate: number }>();
let realVoice: { synthesize: (text: string) => Promise<{ audio: Float32Array; sampleRate: number }> } | null = null;

/**
 * The real Piper voice, each sentence made once and kept. Making it again for
 * every try would put gaps of a different length into every reply, and a
 * word said in a gap is not said over the assistant.
 */
function useKeptVoice(): void {
  speechRuntime.tts = {
    synthesize: async (text: string) => {
      const sentence = text.trim();
      let made = spoken.get(sentence);
      if (!made) {
        const result = await realVoice!.synthesize(sentence);
        made = { audio: result.audio.slice(), sampleRate: result.sampleRate };
        spoken.set(sentence, made);
      }
      return { audio: made.audio.slice(), sampleRate: made.sampleRate };
    },
  } as unknown as typeof speechRuntime.tts;
  speechRuntime.ttsReady = true;
}

async function prepareVoice(sentences: string[]): Promise<void> {
  show("wait", "Getting the assistant's voice ready", "", "The first time this downloads the voice. It needs the internet.");
  await initializeTextToSpeech({
    voiceId,
    onDownloadProgress: (progress) => {
      const p = progress as unknown as { loaded?: number; total?: number };
      if (p.total) $("hint").textContent = `Downloading the voice: ${Math.round((100 * (p.loaded ?? 0)) / p.total)}%`;
    },
  });
  realVoice = speechRuntime.tts as unknown as typeof realVoice;
  useKeptVoice();
  for (let i = 0; i < sentences.length; i++) {
    $("hint").textContent = `Preparing what the assistant will say: ${i + 1} of ${sentences.length}`;
    await speechRuntime.tts!.synthesize(sentences[i]);
  }
}

// ------------------------------------------------------------ conversation

const settings = { stt: readJson("stt"), sts: readJson("sts") };

// --mic='{"echoCancellation":false}': a test of the browser's own sound processing, not a library setting.
// Every microphone this page opens (the library's and the meters') is asked for these instead.
const micOverrides = readJson("mic") as Record<string, unknown>;
/** What the browser says it gave for those, on the microphone opened last. */
let micGot: Record<string, unknown> = {};
if (Object.keys(micOverrides).length > 0) {
  const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = (constraints?: MediaStreamConstraints) => {
    if (!constraints?.audio) return open(constraints);
    const audio = typeof constraints.audio === "object" ? constraints.audio : {};
    return open({ ...constraints, audio: { ...audio, ...micOverrides } }).then((stream) => {
      const got = stream.getAudioTracks()[0]?.getSettings() as Record<string, unknown> | undefined;
      if (got) micGot = Object.fromEntries(Object.keys(micOverrides).map((key) => [key, got[key]]));
      return stream;
    });
  };
}
let closeConversation: (() => void) | null = null;
/** Called when the stop-word model of the conversation being opened is ready, or has failed. */
let modelSettled: (() => void) | null = null;
let speak: (text: string) => void = () => {
  throw new Error("open() first");
};

/** Opens a conversation in vad mode, as an app would, and starts listening. */
async function open(): Promise<void> {
  closeConversation?.();
  const config = {
    ...settings.sts,
    stt: { language, ...settings.stt },
    tts: { voiceId },
  } as unknown as SpeechToSpeechInitConfig;
  speechRuntime.stsInit = config;
  useKeptVoice();
  speechRuntime.vad?.destroy();
  speechRuntime.vad = new VADController(conversationVadOptions(config.stt.vad));
  // Every short sound at the microphone is noted, so that a try with no reaction can be told from one with no sound.
  // Its audio is kept only when the tester asked for that, and only from the cue on.
  speechRuntime.vad.onShortSound((sound) => {
    mark(SHORT_SOUND, `${Math.round(sound.soundMs)} ms${sound.confirmed ? ", called speech by the detector" : ""}`);
    if (collecting && collecting.cueAt > 0 && sound.endedAt >= collecting.cueAt && collecting.sounds.length < 6) collecting.sounds.push(sound.audio);
  });
  await speechRuntime.vad.prepare();

  // The real player, with notes taken when it is told to pause and carry on.
  const noted = {
    ...player,
    pauseKeepingPosition: () => {
      mark("pause");
      quietSincePause = false;
      player.pauseKeepingPosition();
    },
    resume: () => {
      // Not the way the library carries on after a pause (the meter notes that), but an app may call it.
      if (quietSincePause !== null) mark("resume");
      quietSincePause = null;
      return player.resume();
    },
  };
  const controls = createSpeechToSpeechControls(
    {
      onFinalTranscript: (text) => mark("final", text),
      onInterimTranscript: (text) => mark("interim", text),
      onBargeIn: () => {
        // What sounds after this is the next reply or a filler, not the paused one.
        quietSincePause = null;
        mark("barge-in");
      },
      onSpeakingChange: (speaking) => mark(speaking ? "speaking-on" : "speaking-off"),
      onError: (error) => mark("error", String((error as { code?: string }).code ?? error)),
      onLog: (message) => mark("log", message),
      onStopWordModel: (event) => {
        if (event.type === "state" && event.state !== "loading") modelSettled?.();
      },
    },
    { player: noted },
  );
  const tts = createTextToSpeechControls({ player: noted });
  speak = (text) => {
    mark("speak");
    tts.speakSentences(text).then(
      () => player.waitUntilIdle().then(() => mark("spoken")),
      (error) => mark("error", `speak: ${error}`),
    );
  };
  closeConversation = () => {
    closeConversation = null;
    quietSincePause = null;
    try {
      controls.stopConversation();
      controls.destroy();
    } catch (error) {
      mark("error", `close: ${error}`);
    }
    player.stopAndClear();
  };
  // With the stop-word model on (--sts), a try waits until the model is ready or has failed: a try made while it
  // was still downloading would count against it. The first time that is a 40 MB download.
  const modelWanted = Boolean((settings.sts as { stopWordModel?: unknown }).stopWordModel);
  const settled = new Promise<void>((resolve) => (modelSettled = resolve));
  await controls.startConversation();
  if (modelWanted) await Promise.race([settled, sleep(120_000)]);
  await controls.startTranscription();
  mark("open");
}

// --------------------------------------------------------------- preflight

interface Preflight {
  heardTheAssistant: boolean;
  chromeWroteTheCheck: string;
  echoDb: number | null;
  voiceDb: number | null;
}

/** About half a minute: is there sound, is there a microphone, does Chrome write anything. */
async function preflight(): Promise<Preflight> {
  const result: Preflight = { heardTheAssistant: true, chromeWroteTheCheck: "", echoDb: null, voiceDb: null };

  show("hush", "First a sound check. Stay silent.", "", "The assistant will say one sentence.");
  await sleep(auto ? 200 : 1500);
  const from = now();
  await createTextToSpeechControls({ player }).speakSentences(LONG_REPLY[0]);
  await player.waitUntilIdle();
  const during = levelsSince(from).filter((l) => l[1] > AUDIBLE);
  if (withMeters && during.length) result.echoDb = db(rms(during.map((l) => l[2])));
  show("ask", "Did you hear the assistant?", "Y / N", "Press Y for yes, N for no.");
  result.heardTheAssistant = (await key(["y", "n"], "y")) === "y";
  if (!result.heardTheAssistant) throw new Error("The tester did not hear the assistant. Check the sound output and its volume, then run again.");

  const Ctor = (window as unknown as Record<string, new () => Recogniser>).SpeechRecognition;
  if (!Ctor) throw new Error("This browser has no speech recognition. Use Google Chrome.");
  for (;;) {
    show("go", "Now say:", "Hello, this is a microphone check", "Speak as you normally would.");
    const recogniser = new Ctor();
    recogniser.lang = language;
    recogniser.continuous = true;
    recogniser.interimResults = true;
    let wrote = "";
    recogniser.addEventListener("result", (event) => {
      wrote = Array.from((event as unknown as { results: Results }).results).map((r) => r[0].transcript.trim()).join(" ");
    });
    const began = now();
    recogniser.start();
    sayNow("Hello, this is a microphone check");
    await sleep(auto ? 3000 : 6000);
    recogniser.stop();
    await sleep(600);
    const heard = levelsSince(began).map((l) => l[2]).sort((a, b) => b - a);
    // The louder half of the readings: the rest is the silence around the words.
    if (withMeters && heard.length) result.voiceDb = db(rms(heard.slice(0, Math.ceil(heard.length / 2))));
    result.chromeWroteTheCheck = wrote;
    if (wrote || auto) break;
    show("ask", "Chrome wrote nothing down", "R / C", "Check that the right microphone is chosen and not muted. R tries again. C carries on anyway.");
    if ((await key(["r", "c"], "c")) === "c") break;
  }
  events = [];
  return result;
}

// --------------------------------------------------------------- the tries

type Taken = Row & { levels: number[][]; audio?: string[] };
interface Collected {
  cueAt: number;
  sounds: Float32Array[];
  whole: Float32Array | null;
  /** The try is over: a timer that fires now must not take the next try's sound for this one. */
  closed: boolean;
}
/** The sound of the try now running, when the tester asked for it to be kept. */
let collecting: Collected | null = null;
/** From the cue to 2.6 s after it, as the voice detector got it: taken once, when that time has passed or the try ends sooner. */
const WHOLE_MS = 2600;
function takeWhole(of: Collected | null): void {
  if (!of || of.closed || of.whole || of.cueAt === 0) return;
  of.whole = speechRuntime.vad?.getRecentSound(Math.min(2500, now() - of.cueAt)) ?? null;
}
/** How loud a sound has to be to count as the tester's; set by the sound check. null: not measured. */
let testerLevel: number | null = null;
const allRows: Taken[] = [];
const expose = window as unknown as {
  __voiceRows: Taken[];
  __voiceResult: unknown;
  __voiceStatus: string;
  __voiceSay: { n: number; text: string };
  /** Pieces of sound waiting for the runner to write them (`--save-audio`). The runner takes them out. */
  __voiceAudio: { name: string; sampleRate: number; pcm16: string }[];
};
expose.__voiceAudio = [];
expose.__voiceRows = allRows;
expose.__voiceStatus = "waiting for Start";
expose.__voiceSay = { n: 0, text: "" };
/** The moment a person would speak. With `--robot` the runner says the phrase when it sees this. */
const sayNow = (text: string) => {
  expose.__voiceSay = { n: expose.__voiceSay.n + 1, text };
};

async function oneTry(step: Step, attempt: number): Promise<{ row: Taken; missed: boolean }> {
  const over = step.kind === "stop" || step.kind === "sentence" || step.kind === "small";
  let cueAt = 0;
  let audibleAtCue: boolean | undefined;
  events = [];
  const mine: Collected | null = saveAudio ? { cueAt: 0, sounds: [], whole: null, closed: false } : null;
  collecting = mine;
  /** The cue was given: from here the try's sound is kept. */
  const cued = () => {
    if (!mine) return;
    mine.cueAt = cueAt;
    setTimeout(() => takeWhole(mine), WHOLE_MS);
  };
  if (document.hidden) mark("hidden");

  if (step.kind === "silent") {
    show("hush", "Stay silent", "", "Say nothing and let the assistant finish.");
    await open();
    await sleep(1200);
    cueAt = now();
    mark("cue");
    cued();
    speak(step.say);
    await waitUntil(() => events.some((e) => e.type === "spoken" || e.type === "barge-in"), 25000);
    await sleep(1500);
  } else if (over) {
    show("wait", "Get ready to say:", step.say, "The assistant will start talking. Speak when the screen turns green.");
    await open();
    await sleep(1200);
    speak(LONG_REPLY.join(" "));
    const started = await waitUntil(() => audibleLately(100), 8000);
    await sleep(1500);
    audibleAtCue = started && audibleLately(400);
    cueAt = now();
    mark("cue");
    cued();
    sayNow(step.say);
    // Said again, a stop word is another test (part 6): people do say it again when nothing happens.
    show("go", "NOW say:", step.say, step.kind === "sentence" ? "" : step.say.includes(" ") ? "Say it as written, and not again, even if the assistant goes on." : "Say it once only, even if the assistant goes on.");
    await sleep(windowMs(step.kind));
  } else {
    show("wait", "Get ready to say:", step.say, "Speak when the screen turns green.");
    await open();
    await sleep(1500);
    cueAt = now();
    mark("cue");
    cued();
    sayNow(step.say);
    show("go", "NOW say:", step.say);
    // An answer that has arrived needs no more waiting; a late second part gets a moment.
    await waitUntil(() => events.some((e) => e.type === "final"), windowMs(step.kind));
    await sleep(1200);
  }
  const taken = events.slice();
  const levelsOfTry = levelsSince(cueAt - 2000).map((l) => [l[0] - cueAt, l[1], l[2]]);
  // Before the conversation closes: closing forgets the sound the detector kept.
  takeWhole(mine);
  const kept = mine;
  if (mine) mine.closed = true;
  collecting = null;
  closeConversation?.();

  let testerSaysStopped: boolean | undefined;
  let missed = false;
  // A computer voice cannot say whether the assistant stopped: the question is left out.
  if (over && !robot) {
    show("ask", STOP_QUESTION.title, STOP_QUESTION.keys, STOP_QUESTION.hint);
    const answer = await key(["y", "n", "m"], "n");
    missed = answer === "m";
    if (!missed) testerSaysStopped = answer === "y";
  }
  const saidAt = testerLevel === null ? null : sayings(levelsOfTry, testerLevel).map((t) => t + cueAt);
  const row = scoreTry(step, { cueAt, events: taken, audibleAtCue, testerSaysStopped, attempt, missed, saidAt });
  const audio: string[] = [];
  if (kept) {
    const hand = (name: string, samples: Float32Array | null) => {
      if (!samples || samples.length === 0) return;
      expose.__voiceAudio.push({ name, sampleRate: 16000, pcm16: pcm16Base64(samples) });
      audio.push(`${name}.wav`);
    };
    const base = `${step.id}-try${attempt}-${step.say.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "phrase"}`;
    hand(`${base}-whole`, kept.whole);
    kept.sounds.forEach((sound, i) => hand(`${base}-sound${i + 1}`, sound));
  }
  return { row: { ...row, levels: levelsOfTry, ...(kept ? { audio } : {}) }, missed };
}

function browserName(): string {
  const data = (navigator as unknown as { userAgentData?: { brands?: { brand: string; version: string }[]; platform?: string } }).userAgentData;
  const brand = data?.brands?.find((b) => /Chrome|Edge|Opera/.test(b.brand) && !/Not/.test(b.brand)) ?? data?.brands?.find((b) => b.brand === "Chromium");
  if (brand) return `${brand.brand} ${brand.version} on ${data?.platform ?? "an unknown system"}`;
  return navigator.userAgent;
}

async function run(): Promise<void> {
  const groups = scriptFor(language);
  const only = (query.get("only") || "").split(",").map(Number).filter(Boolean);
  const rounds = Number(query.get("tries")) || undefined;
  const steps = stepsOf(groups, { only, rounds });
  const output = auto ? "not said" : robot ? "loudspeakers" : (document.getElementById("output") as HTMLSelectElement).value;
  $("setup").hidden = true;
  $("stage").hidden = false;

  expose.__voiceStatus = "preparing";
  await startMeters();
  const replies = new Set<string>(LONG_REPLY);
  for (const step of steps) if (step.kind === "silent") splitSentences(step.say).forEach((s) => replies.add(s));
  await prepareVoice([...replies]);
  expose.__voiceStatus = "sound check";
  const checked = await preflight();
  testerLevel = voiceThreshold(checked.echoDb, checked.voiceDb);

  let lastGroup = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const group = groups.find((g) => g.n === step.group)!;
    if (step.group !== lastGroup) {
      lastGroup = step.group;
      const parts = groups.filter((g) => !g.onlyWhenAsked).length;
      show("wait", group.onlyWhenAsked ? "An extra part" : `Part ${group.n} of ${parts}`, group.title, "Starting in a moment.");
      $("progress").textContent = "";
      await sleep(auto ? 300 : 3500);
    }
    for (let attempt = 1; ; attempt++) {
      expose.__voiceStatus = `try ${i + 1} of ${steps.length}`;
      $("progress").textContent = `Try ${i + 1} of ${steps.length}`;
      const { row, missed } = await oneTry(step, attempt);
      // A missed try is kept, so that the result file shows it; its repeat replaces it in the counts.
      allRows.push(row);
      if (!missed || attempt >= 3) break;
    }
    await sleep(600);
  }

  const info: RunInfo = {
    label: query.get("label") || "voice",
    when: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC",
    browser: browserName(),
    output,
    microphone: microphoneName,
    language,
    stt: JSON.stringify(settings.stt),
    sts: JSON.stringify(settings.sts),
    mic: Object.keys(micOverrides).length > 0 ? `asked for ${JSON.stringify(micOverrides)}, got ${JSON.stringify(micGot)}` : undefined,
    echoDb: checked.echoDb,
    voiceDb: checked.voiceDb,
    ...(robot ? { saidBy: robot } : {}),
    ...(saveAudio ? { audioKeptIn: audioFolderName } : {}),
    ...(query.get("code") ? { code: query.get("code") as string } : {}),
  };
  const lines = scorecard(groups, allRows);
  const text = toText(info, lines);
  show("wait", "Done. Thank you.", "", "The result is in the terminal. You can close this window.");
  $("progress").textContent = "";
  $("card").textContent = text;
  expose.__voiceStatus = "done";
  expose.__voiceResult = { info, preflight: checked, voice: voiceId, auto, lines, text, markdown: toMarkdown(info, lines), rows: allRows };
}

function begin(): void {
  run().catch((error) => {
    closeConversation?.();
    const message = String((error as Error)?.message ?? error);
    show("hush", "The voice check stopped", "", message);
    expose.__voiceStatus = "failed";
    expose.__voiceResult = { error: message, rows: allRows };
  });
}
if (auto || robot) begin();
else $("start").addEventListener("click", begin, { once: true });
