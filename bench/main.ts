/**
 * Conversation bench: plays voice clips into a stand-in microphone and scores
 * how the conversation layer behaves. See bench/README.md.
 *
 * Real: the Silero voice detector, the conversation layer, the audio player.
 * Stand-ins: the microphone (a Web Audio graph), the recogniser (scripted from
 * each clip's word timings), the voice synthesiser (returns recorded clips).
 * No real microphone is opened and nothing is sent to a speech service.
 */

import { speechRuntime } from "../src/consumer/runtime.js";
import {
  conversationVadOptions,
  createSpeechToSpeechControls,
} from "../src/consumer/speech-to-speech.js";
import { createTextToSpeechControls } from "../src/consumer/text-to-speech.js";
import { useSharedAudioPlayer } from "../src/consumer/shared-audio-player.js";
import { VADController } from "../src/stt/vad-controller.js";
import type { SpeechToSpeechInitConfig } from "../src/consumer/types.js";

// ---------------------------------------------------------------- settings

const params = new URLSearchParams(location.search);
const jsonParam = <T>(name: string, fallback: T): T => {
  const raw = params.get(name);
  return raw ? (JSON.parse(raw) as T) : fallback;
};

/** How Chrome's recogniser is modelled. Change with ?model={...}. */
const model = {
  /** Time from start() until audio is captured. Measured on Chrome 159: 260 and 404 ms. */
  audioStartMs: 300,
  /** A word shows up as an interim result this long after it was said. */
  resultLagMs: 300,
  /** A pause this long makes the words so far final. */
  finalAfterMs: 800,
  /** Time from stop() until the last final result and `end`. */
  stopFlushMs: 150,
  /** Share of a word that must be captured for it to be recognised. */
  minHeardFraction: 0.6,
  /** A session that hears nothing for this long ends by itself. */
  idleEndMs: 8000,
  /** Worst case for loudspeakers: the recogniser also hears the assistant. */
  hearsAssistant: false,
  ...jsonParam<Record<string, number | boolean>>("model", {}),
};

/** Extra `stt` settings for the run, for example ?stt={"vad":{"minSilenceMs":800}}. */
const sttOverrides = jsonParam<Record<string, unknown>>("stt", {});
/** Extra top-level settings, for example ?sts={"smartBargeIn":false}. */
const stsOverrides = jsonParam<Record<string, unknown>>("sts", {});
const only = (params.get("only") ?? "").split(",").filter(Boolean);
const voices = (params.get("voices") ?? "m,f").split(",");

const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logLines: string[] = [];
const note = (line: string) => {
  logLines.push(`${Math.round(now())} ${line}`);
  const el = document.getElementById("log");
  if (el) el.textContent = logLines.slice(-40).join("\n");
};

// ------------------------------------------------------- stand-in microphone

const micCtx = new AudioContext();
const micBus = micCtx.createGain();
/** What the assistant plays, as picked up by the microphone. 0 = headphones. */
const echoGain = micCtx.createGain();
/** ?echo=-12 feeds the assistant back into the microphone in every scenario. */
const echoAlways = params.get("echo") ? 10 ** (Number(params.get("echo")) / 20) : 0;
echoGain.gain.value = echoAlways;
const echoDelay = micCtx.createDelay(1);
/** ?echoDelay=400 brings the echo back that many ms late (at most 1000). */
echoDelay.delayTime.value = Number(params.get("echoDelay") ?? 40) / 1000;
echoDelay.connect(echoGain).connect(micBus);
const agentLevel = micCtx.createAnalyser();
agentLevel.fftSize = 1024;

{
  // A faint noise floor, as a real microphone has.
  const noise = micCtx.createBuffer(1, micCtx.sampleRate * 2, micCtx.sampleRate);
  const data = noise.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * 0.0005;
  const src = micCtx.createBufferSource();
  src.buffer = noise;
  src.loop = true;
  src.connect(micBus);
  src.start();
}

navigator.mediaDevices.getUserMedia = async () => {
  const out = micCtx.createMediaStreamDestination();
  micBus.connect(out);
  return out.stream;
};

// Everything the page plays on another audio context is the assistant: copy
// it to the level meter and, scaled by the echo setting, into the microphone.
const taps = new WeakMap<BaseAudioContext, MediaStreamAudioDestinationNode>();
const originalConnect = AudioNode.prototype.connect as (
  this: AudioNode,
  ...args: unknown[]
) => unknown;
AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
  const result = originalConnect.apply(this, args);
  const target = args[0];
  if (target instanceof AudioDestinationNode && this.context !== micCtx) {
    let tap = taps.get(this.context);
    if (!tap) {
      tap = (this.context as AudioContext).createMediaStreamDestination();
      taps.set(this.context, tap);
      const inMic = micCtx.createMediaStreamSource(tap.stream);
      inMic.connect(agentLevel);
      inMic.connect(echoDelay);
    }
    originalConnect.call(this, tap);
  }
  return result;
} as typeof AudioNode.prototype.connect;

/** When the assistant was audible, sampled every 20 ms. */
const audible: Array<{ t: number; on: boolean }> = [];
{
  const buf = new Float32Array(agentLevel.fftSize);
  setInterval(() => {
    agentLevel.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    audible.push({ t: now(), on: Math.sqrt(sum / buf.length) > 0.004 });
    if (audible.length > 60000) audible.splice(0, 30000);
  }, 20);
}
/** How long after a pause to start listening for the assistant again. */
const QUIET_MS = 300;
function agentSoundedBetween(from: number, to: number): boolean {
  return audible.some((s) => s.t >= from && s.t <= to && s.on);
}

// ------------------------------------------------------------------- clips

interface ClipMeta {
  id: string;
  file: string;
  kind: string;
  voice: string;
  text: string;
  words?: Array<{ t: number; w: string }>;
}
interface Clip extends ClipMeta {
  buffer: AudioBuffer;
  /** Speech start and end inside the file, in ms. */
  onsetMs: number;
  endMs: number;
  timed: Array<{ text: string; start: number; end: number }>;
}
const clips = new Map<string, Clip>();
const agentClipByText = new Map<string, Clip>();
const normalise = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

function speechBounds(buffer: AudioBuffer): [number, number] {
  const data = buffer.getChannelData(0);
  const win = Math.round(buffer.sampleRate / 100);
  const loud = (i: number) => {
    let sum = 0;
    for (let j = 0; j < win; j++) sum += data[i + j] * data[i + j];
    return Math.sqrt(sum / win) > 0.01;
  };
  let first = 0;
  let last = data.length;
  for (let i = 0; i + win < data.length; i += win) if (loud(i)) { first = i; break; }
  for (let i = data.length - win; i > 0; i -= win) if (loud(i)) { last = i + win; break; }
  return [(first / buffer.sampleRate) * 1000, (last / buffer.sampleRate) * 1000];
}

async function loadClips(): Promise<void> {
  const meta = (await (await fetch("/clips/meta.json")).json()) as ClipMeta[];
  for (const item of meta) {
    const bytes = await (await fetch(`/clips/${item.file}`)).arrayBuffer();
    const buffer = await micCtx.decodeAudioData(bytes);
    const [onsetMs, endMs] = speechBounds(buffer);
    const words = normalise(item.text);
    let timed: Clip["timed"];
    const marks = (item.words ?? []).filter((w) => normalise(w.w).length > 0);
    if (marks.length === words.length) {
      // Word start times from the voice engine; a word ends where the next begins.
      timed = marks.map((mark, i) => ({
        text: words[i],
        start: Math.max(onsetMs, mark.t),
        end: i + 1 < marks.length ? Math.max(mark.t + 60, marks[i + 1].t) : endMs,
      }));
    } else {
      // No timings (a recording of a person): spread the words by their length.
      const total = words.reduce((a, w) => a + w.length, 0) || 1;
      let at = onsetMs;
      timed = words.map((w) => {
        const span = ((endMs - onsetMs) * w.length) / total;
        const entry = { text: w, start: at, end: at + span };
        at += span;
        return entry;
      });
    }
    const clip: Clip = { ...item, buffer, onsetMs, endMs, timed };
    clips.set(item.id, clip);
    if (item.kind === "agent") agentClipByText.set(item.text, clip);
  }
}

/** Everything said, by whom and when (page clock, ms). */
const spoken: Array<{ text: string; start: number; end: number; who: "user" | "agent" }> = [];

/**
 * Plays a clip into the microphone. Returns when its speech starts and ends.
 * With `inMs`, its speech starts that long from now: the silence a clip
 * begins with is allowed for, so a "700 ms pause" is 700 ms of silence.
 */
function say(id: string, inMs = 0, gainDb = 0): { start: number; end: number; words: string[] } {
  const clip = clips.get(id);
  if (!clip) throw new Error(`No clip ${id}`);
  const src = micCtx.createBufferSource();
  src.buffer = clip.buffer;
  const level = micCtx.createGain();
  level.gain.value = 10 ** (gainDb / 20);
  src.connect(level).connect(micBus);
  const leadMs = Math.max(50, inMs - clip.onsetMs);
  src.start(micCtx.currentTime + leadMs / 1000);
  const base = now() + leadMs;
  for (const w of clip.timed) {
    spoken.push({ text: w.text, start: base + w.start, end: base + w.end, who: "user" });
  }
  return { start: base + clip.onsetMs, end: base + clip.endMs, words: clip.timed.map((w) => w.text) };
}

function playSound(make: (ctx: AudioContext) => AudioBuffer): { start: number; end: number } {
  const buffer = make(micCtx);
  const src = micCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(micBus);
  const when = micCtx.currentTime + 0.05;
  src.start(when);
  const base = now() + 50;
  return { start: base, end: base + buffer.duration * 1000 };
}
const noises: Record<string, (ctx: AudioContext) => AudioBuffer> = {
  burst: (ctx) => fill(ctx, 0.5, () => (Math.random() * 2 - 1) * 0.3),
  claps: (ctx) => fill(ctx, 0.8, (t) => ((t % 0.4) < 0.03 ? (Math.random() * 2 - 1) * 0.8 : 0)),
  tone: (ctx) => fill(ctx, 0.7, (t) => Math.sin(2 * Math.PI * 1000 * t) * 0.3),
  keys: (ctx) => fill(ctx, 1.2, (t) => ((t % 0.15) < 0.008 ? (Math.random() * 2 - 1) * 0.5 : 0)),
  hum: (ctx) => fill(ctx, 1.5, (t) => Math.sin(2 * Math.PI * 110 * t) * 0.2),
};
function fill(ctx: AudioContext, seconds: number, sample: (t: number) => number): AudioBuffer {
  const buffer = ctx.createBuffer(1, Math.round(ctx.sampleRate * seconds), ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = sample(i / ctx.sampleRate);
  return buffer;
}

// The player's clips: note when each starts so the assistant's words can be
// placed on the clock (used only when the recogniser is set to hear them).
const agentClipByLength = new Map<number, Clip>();
const originalStart = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, when?: number, offset?: number, duration?: number) {
  if (this.context !== micCtx && this.buffer) {
    const clip = agentClipByLength.get(this.buffer.length);
    if (clip) {
      const base = now() - (offset ?? 0) * 1000;
      for (const w of clip.timed) {
        if (w.end > (offset ?? 0) * 1000) {
          spoken.push({ text: w.text, start: base + w.start, end: base + w.end, who: "agent" });
        }
      }
    }
  }
  return originalStart.call(this, when, offset, duration as number);
};

// ----------------------------------------------------- scripted recogniser

type Handler = ((event: unknown) => void) | null;
let recogniserSessions = 0;
class ScriptedRecognition {
  lang = "";
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  onstart: Handler = null;
  onend: Handler = null;
  onerror: Handler = null;
  onresult: Handler = null;
  private listeners = new Map<string, Set<(event: unknown) => void>>();
  private open = false;
  private openAt = 0;
  private closeAt = Infinity;
  private finals: string[] = [];
  private segmentFrom = 0;
  private counted = 0;
  private lastNewAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  addEventListener(type: string, fn: (event: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  private fire(type: string, event: Record<string, unknown> = {}) {
    const payload = { type, ...event };
    (this as unknown as Record<string, Handler>)[`on${type}`]?.(payload);
    this.listeners.get(type)?.forEach((fn) => fn(payload));
  }

  start() {
    if (this.open) throw new DOMException("recognition has already started", "InvalidStateError");
    recogniserSessions++;
    this.open = true;
    this.openAt = now() + (model.audioStartMs as number);
    this.closeAt = Infinity;
    this.finals = [];
    this.segmentFrom = 0;
    this.counted = 0;
    this.lastNewAt = now();
    setTimeout(() => this.open && this.fire("start"), 5);
    this.timer = setInterval(() => this.tick(), 40);
  }

  /** Words captured by this session whose results would have arrived by `upTo`. */
  private heard(upTo: number, flush = false): string[] {
    const lag = flush ? 0 : (model.resultLagMs as number);
    return spoken
      .filter((w) => {
        if (w.who === "agent") {
          if (!model.hearsAssistant) return false;
          if (!agentSoundedBetween(w.start, w.end)) return false;
        }
        const captured = Math.min(w.end, this.closeAt) - Math.max(w.start, this.openAt);
        if (captured / Math.max(1, w.end - w.start) < (model.minHeardFraction as number)) return false;
        return w.end + lag <= upTo;
      })
      .sort((a, b) => a.start - b.start)
      .map((w) => w.text);
  }

  private emit(words: string[], finalise: boolean) {
    const segment = words.slice(this.segmentFrom).join(" ");
    const results: Array<Record<string, unknown>> = this.finals.map((text) => result(text, true));
    if (segment) results.push(result(segment, finalise));
    if (finalise && segment) {
      this.finals.push(segment);
      this.segmentFrom = words.length;
    }
    if (results.length === 0) return;
    this.fire("result", {
      resultIndex: Math.max(0, results.length - 1),
      results: Object.assign(results, { item: (i: number) => results[i] }),
    });
  }

  private tick() {
    if (!this.open || this.closeAt !== Infinity) return;
    const words = this.heard(now());
    if (words.length > this.counted) {
      this.counted = words.length;
      this.lastNewAt = now();
      this.emit(words, false);
    } else if (words.length > this.segmentFrom && now() - this.lastNewAt > (model.finalAfterMs as number)) {
      this.emit(words, true);
    } else if (now() - this.lastNewAt > (model.idleEndMs as number)) {
      // Chrome gives up on a session that hears nothing.
      const silent = this.counted === 0;
      this.finish(() => silent && this.fire("error", { error: "no-speech", message: "" }));
    }
  }

  private finish(before?: () => void) {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!this.open) return;
    before?.();
    this.open = false;
    this.fire("end");
  }

  stop() {
    if (!this.open || this.closeAt !== Infinity) return;
    this.closeAt = now();
    setTimeout(() => {
      const words = this.heard(Infinity, true);
      if (words.length > this.segmentFrom) this.emit(words, true);
      this.finish();
    }, model.stopFlushMs as number);
  }

  abort() {
    if (!this.open) return;
    this.closeAt = now();
    setTimeout(() => this.finish(), 20);
  }
}
function result(text: string, isFinal: boolean): Record<string, unknown> {
  const alt = { transcript: text, confidence: 0.9 };
  return { isFinal, length: 1, 0: alt, item: () => alt };
}
const w = window as unknown as Record<string, unknown>;
w.SpeechRecognition = ScriptedRecognition;
w.webkitSpeechRecognition = ScriptedRecognition;

// ------------------------------------------------------------ conversation

interface Session {
  finals: Array<{ t: number; text: string }>;
  bargeIns: number[];
  /** When the conversation layer paused the assistant to listen. */
  pauses: number[];
  errors: string[];
  speak: (ids: string[]) => Promise<void>;
  close: () => void;
}

async function openConversation(vad?: Record<string, unknown>): Promise<Session> {
  const config = {
    ...stsOverrides,
    stt: {
      language: "en-US",
      ...sttOverrides,
      ...(vad ? { vad: { ...(sttOverrides.vad as object | undefined), ...vad } } : {}),
    },
    tts: {},
  } as unknown as SpeechToSpeechInitConfig;
  speechRuntime.stsInit = config;
  // The voice: recorded clips looked up by their text, no synthesis.
  speechRuntime.tts = {
    synthesize: async (text: string) => {
      const clip = agentClipByText.get(text.trim());
      if (!clip) throw new Error(`No agent clip for "${text}"`);
      await sleep(120); // a synthesiser takes a moment
      const audio = clip.buffer.getChannelData(0).slice();
      agentClipByLength.set(audio.length, clip);
      return { audio, sampleRate: clip.buffer.sampleRate };
    },
  } as unknown as typeof speechRuntime.tts;
  speechRuntime.ttsReady = true;
  speechRuntime.vad?.destroy();
  speechRuntime.vad = new VADController(conversationVadOptions(config.stt.vad));
  await speechRuntime.vad.prepare();

  const session: Session = {
    finals: [],
    bargeIns: [],
    pauses: [],
    errors: [],
    speak: async () => {},
    close: () => {},
  };
  // The real player, with one note taken: when it is told to pause.
  const base = useSharedAudioPlayer();
  const player = {
    ...base,
    pauseKeepingPosition: () => {
      session.pauses.push(now());
      note("assistant paused");
      base.pauseKeepingPosition();
    },
  };
  const controls = createSpeechToSpeechControls({
    onFinalTranscript: (text) => {
      session.finals.push({ t: now(), text });
      note(`final: ${text}`);
    },
    onBargeIn: () => {
      session.bargeIns.push(now());
      note("barge-in confirmed");
    },
    onError: (error) => session.errors.push(String((error as { code?: string }).code ?? error)),
    onLog: (message) => {
      if (params.get("log")) note(message);
    },
    onStopWordModel: (event) => {
      if (event.type === "state") {
        if (event.state !== "loading") modelSettled?.();
        return;
      }
      hearings.push({
        words: event.words.join(" "),
        stop: event.stopWord !== null,
        stops: event.acted || event.why.startsWith("listening only"),
      });
      note(`stop-word model: "${event.words.join(" ")}" ${event.acted ? "stopped the reply" : `(${event.why})`}`);
    },
  }, { player });
  const tts = createTextToSpeechControls({ player });
  session.speak = (ids) =>
    tts.speakSentences(ids.map((id) => clips.get(id)!.text).join(" "));
  session.close = () => {
    try {
      controls.stopConversation();
      controls.destroy();
    } catch (error) {
      note(`close failed: ${error}`);
    }
  };
  // With the stop-word model on (--sts), a try waits until the model is ready or has failed.
  const settled = new Promise<void>((resolve) => (modelSettled = resolve));
  await controls.startConversation();
  if (modelOn) await Promise.race([settled, sleep(120_000)]);
  await controls.startTranscription();
  await sleep(700); // let the detector settle on the noise floor
  return session;
}

const REPLY = ["a1_f", "a2_f", "a3_f", "a4_f"];

/** Waits until the assistant is audible, or gives up. */
async function waitForAgent(timeoutMs = 4000): Promise<number | null> {
  const from = now();
  while (now() - from < timeoutMs) {
    const hit = audible.find((s) => s.t >= from && s.on);
    if (hit) return hit.t;
    await sleep(20);
  }
  return null;
}

// --------------------------------------------------------------- scenarios

type Row = Record<string, string | number | boolean | null>;
const rows: Row[] = [];

// The stop-word model, when --sts turns it on: what it made of each short sound. A row takes what was heard
// since the row before it, which is its own try.
const modelOn = Boolean((stsOverrides as { stopWordModel?: unknown }).stopWordModel);
const hearings: Array<{ words: string; stop: boolean; stops: boolean }> = [];
let modelSettled: (() => void) | null = null;
if (modelOn) {
  const push = rows.push.bind(rows);
  rows.push = (...added: Row[]) => {
    for (const row of added) {
      row.modelHeard = hearings.map((h) => h.words || "-").join(" | ");
      row.modelLoneStops = hearings.filter((h) => h.stop).length;
      row.modelStops = hearings.filter((h) => h.stops).length;
    }
    hearings.length = 0;
    return push(...added);
  };
}
const wanted = (name: string) => only.length === 0 || only.includes(name);
const clipIds = (kind: string) =>
  [...clips.values()].filter((c) => c.kind === kind && voices.includes(c.voice)).map((c) => c.id);

function compare(reference: string[], heardText: string) {
  const heardWords = normalise(heardText);
  // Leading words lost: where in the reference the heard text begins.
  let lead = 0;
  const startsAt = (i: number) =>
    reference[i] === heardWords[0] &&
    (heardWords.length < 2 || i + 1 >= reference.length || reference[i + 1] === heardWords[1]);
  while (lead < reference.length && !startsAt(lead)) lead++;
  const leadLost = heardWords.length === 0 ? reference.length : lead;
  const missing = reference.filter((word) => !heardWords.includes(word)).length;
  return { leadLost, missing };
}

async function turns(): Promise<void> {
  for (const id of clipIds("turn")) {
    const session = await openConversation();
    const said = say(id);
    await sleep(said.end - now() + 4000);
    // Every final of the session: a turn delivered in two parts has lost
    // no words, and `finals` says it came in two.
    const heard = session.finals.map((f) => f.text).join(" ");
    const last = session.finals.at(-1);
    const { leadLost, missing } = compare(said.words, heard);
    rows.push({
      scenario: "turn",
      clip: id,
      words: said.words.length,
      delivered: Boolean(last),
      endOfTurnMs: last ? Math.round(last.t - said.end) : null,
      leadWordsLost: leadLost,
      wordsLost: missing,
      heard,
      finals: session.finals.length,
    });
    session.close();
    await sleep(300);
  }
}

/** Speech the detector must have before it calls a sound speech, in `short`. */
const SHORT_MIN_SPEECH_MS = 700;

/**
 * One-word answers the voice detector calls too short. A person's quick
 * "yes" is shorter than the detector's minimum; a computer voice says it
 * slowly enough to pass. So the minimum is raised here until these clips
 * fall under it, which puts the detector where a quick human "yes" puts it.
 */
async function shortWords(): Promise<void> {
  const ids = [...clips.values()]
    .filter(
      (c) =>
        voices.includes(c.voice) &&
        (c.kind === "turn" || c.kind === "stop") &&
        c.timed.length === 1 &&
        c.endMs - c.onsetMs < SHORT_MIN_SPEECH_MS,
    )
    .map((c) => c.id);
  for (const id of ids) {
    const session = await openConversation({ minSpeechMs: SHORT_MIN_SPEECH_MS });
    const said = say(id);
    await sleep(said.end - now() + 4000);
    const heard = session.finals.map((f) => f.text).join(" ");
    const last = session.finals.at(-1);
    rows.push({
      scenario: "short",
      clip: id,
      speechMs: Math.round(said.end - said.start),
      delivered: compare(said.words, heard).missing === 0,
      endOfTurnMs: last ? Math.round(last.t - said.end) : null,
      heard,
    });
    session.close();
    await sleep(300);
  }
}

/**
 * The user answers soon after the assistant's voice stops: about 300 ms
 * (an ordinary gap between speakers) and about 900 ms.
 */
async function answers(): Promise<void> {
  for (const gapMs of [300, 900])
  for (const id of clipIds("turn")) {
    const session = await openConversation();
    session.speak(["a1_f"]).catch((error) => note(`speak failed: ${error}`));
    if ((await waitForAgent()) === null) {
      rows.push({ scenario: "answer", clip: id, error: "assistant never audible" });
      session.close();
      continue;
    }
    let quietMs = 0;
    while (quietMs < 100) {
      await sleep(20);
      quietMs = agentSoundedBetween(now() - 60, now()) ? 0 : quietMs + 20;
    }
    const quietSince = now() - quietMs;
    // The speech starts `gapMs` after the assistant's last sound.
    const said = say(id, gapMs - quietMs);
    await sleep(said.end - now() + 4000);
    const heard = session.finals.map((f) => f.text).join(" ");
    const { leadLost, missing } = compare(said.words, heard);
    rows.push({
      scenario: "answer",
      clip: id,
      gapMs: Math.round(said.start - quietSince),
      playerBusyAtStart: session.pauses.some((t) => t >= said.start - 50),
      words: said.words.length,
      delivered: session.finals.length > 0,
      leadWordsLost: leadLost,
      wordsLost: missing,
      heard,
    });
    session.close();
    await sleep(300);
  }
}

/** A far voice, too faint for the detector, speaks shortly before the user does. */
async function stray(): Promise<void> {
  const farId = clipIds("interrupt")[0];
  for (const id of clipIds("turn").slice(0, 4)) {
    const session = await openConversation();
    const far = say(farId, 0, -45);
    await sleep(far.end - now() + 900);
    const said = say(id);
    await sleep(said.end - now() + 4000);
    const heard = session.finals.map((f) => f.text).join(" ");
    const { leadLost, missing } = compare(said.words, textFrom(heard, said.words));
    rows.push({
      scenario: "stray",
      clip: id,
      // Any of the far voice's words: the turn starts before the user's
      // own first word, or has the far voice's opening in it.
      strayDelivered:
        normalise(heard).indexOf(said.words[0]) > 0 ||
        normalise(heard).join(" ").includes(far.words.slice(0, 3).join(" ")),
      finals: session.finals.length,
      leadWordsLost: leadLost,
      wordsLost: missing,
      heard,
    });
    session.close();
    await sleep(300);
  }
}

/** `heard` from the first place the user's own first word appears. */
function textFrom(heard: string, reference: string[]): string {
  const words = normalise(heard);
  const at = words.indexOf(reference[0]);
  return at < 0 ? heard : words.slice(at).join(" ");
}

async function pauses(): Promise<void> {
  const pairs = ["p1", "p2", "p3"];
  for (const gap of [700, 1000, 1500]) {
    for (const pair of pairs) {
      for (const voice of voices) {
        if (!clips.has(`${pair}a_${voice}`)) continue;
        const session = await openConversation();
        const first = say(`${pair}a_${voice}`);
        const second = say(`${pair}b_${voice}`, first.end - now() + gap);
        await sleep(second.end - now() + 4000);
        // The turn ended in the pause: a final arrived before the second
        // half began, or (the final of a turn can arrive a little after
        // the turn has ended) the sentence came in more than one part.
        const cutOff =
          session.finals.length > 1 || session.finals.some((f) => f.t < second.start);
        const actualPauseMs = Math.round(second.start - first.end);
        const all = session.finals.map((f) => f.text).join(" | ");
        const { missing } = compare([...first.words, ...second.words], all);
        rows.push({
          scenario: "pause",
          clip: `${pair}_${voice}`,
          pauseMs: gap,
          actualPauseMs,
          cutOff,
          finals: session.finals.length,
          wordsLost: missing,
          heard: all,
        });
        session.close();
        await sleep(300);
      }
    }
  }
}

/** The assistant speaks; a clip or a noise comes in 1.5 s later. */
async function overAssistant(
  scenario: string,
  label: string,
  make: () => { start: number; end: number; words?: string[] },
): Promise<void> {
  const session = await openConversation();
  const speaking = session.speak(REPLY);
  speaking.catch((error) => note(`speak failed: ${error}`));
  const audibleAt = await waitForAgent();
  if (audibleAt === null) {
    rows.push({ scenario, clip: label, error: "assistant never audible" });
    session.close();
    return;
  }
  await sleep(1500);
  const said = make();
  const watchUntil = said.end + 5000;
  await sleep(watchUntil - now());
  // A pause is the conversation layer telling the player to pause, not a
  // silence: the assistant is also silent between two sentences.
  const quietAt = session.pauses.find((t) => t >= said.start - 50) ?? null;
  // An interruption confirmed before the user's clip began was not theirs.
  const confirmedAt = session.bargeIns.find((t) => t >= said.start - 50) ?? null;
  const selfInterrupted = session.bargeIns.some((t) => t < said.start - 50);
  // "Resumed" means the assistant was heard again after it was paused.
  const resumed = quietAt !== null && agentSoundedBetween(quietAt + QUIET_MS, watchUntil);
  const final = session.finals[0];
  rows.push({
    scenario,
    clip: label,
    paused: quietAt !== null,
    quietAfterMs: quietAt !== null ? Math.round(quietAt - said.start) : null,
    confirmed: confirmedAt !== null,
    selfInterrupted,
    confirmedAfterMs: confirmedAt !== null ? Math.round(confirmedAt - said.start) : null,
    resumed,
    heard: final?.text ?? "",
    wordsLost: said.words ? compare(said.words, final?.text ?? "").missing : null,
  });
  session.close();
  await sleep(300);
}

/** Echo levels tried, in dB. ?echoLevels=-12 for one. */
const DBS = (params.get("echoLevels") ?? "-6,-12,-20,-30,-40").split(",").map(Number);
async function echo(): Promise<void> {
  for (const db of DBS) {
    echoGain.gain.value = Math.pow(10, db / 20);
    const session = await openConversation();
    const from = now();
    const speaking = session.speak(REPLY);
    speaking.catch((error) => note(`speak failed: ${error}`));
    await waitForAgent();
    const replyMs = REPLY.reduce((a, id) => a + clips.get(id)!.buffer.duration * 1000, 0);
    await sleep(replyMs + 6000);
    const selfPauses = session.pauses.filter((t) => t >= from).length;
    rows.push({
      scenario: "echo",
      clip: `${db} dB`,
      selfPauses,
      selfInterrupts: session.bargeIns.length,
      userTurnsInvented: session.finals.length,
      heard: session.finals.map((f) => f.text).join(" | "),
    });
    session.close();
    echoGain.gain.value = echoAlways;
    await sleep(300);
  }
}

/**
 * The assistant's reply begins with a stop word of its own ("No. The water
 * cycle…"), and the recogniser hears the loudspeaker. The first moments of
 * a reply are where the echo guard has learnt least. Does the assistant
 * take its own word for the user's and stop itself?
 */
async function ownWord(): Promise<void> {
  const hearsBefore = model.hearsAssistant;
  model.hearsAssistant = true;
  // The stop words in the assistant's voice, whichever voices the run uses.
  const ids = [...new Set(clipIds("stop").map((stop) => stop.replace(/_[^_]+$/, "_f")))];
  try {
  for (const db of DBS) {
    for (const id of ids) {
      const word = clips.get(id);
      // One word only: two interrupt by the other path.
      if (!word || word.timed.length !== 1) continue;
      agentClipByText.set(word.text, word);
      echoGain.gain.value = Math.pow(10, db / 20);
      const session = await openConversation();
      const from = now();
      const reply = [id, ...REPLY.slice(0, 3)];
      const speaking = session.speak(reply);
      speaking.catch((error) => note(`speak failed: ${error}`));
      await waitForAgent();
      const replyMs = reply.reduce((a, clip) => a + clips.get(clip)!.buffer.duration * 1000, 0);
      await sleep(replyMs + 4000);
      rows.push({
        scenario: "own-word",
        clip: `"${word.text}" at ${db} dB`,
        selfPauses: session.pauses.filter((t) => t >= from).length,
        selfInterrupts: session.bargeIns.length,
        userTurnsInvented: session.finals.length,
        heard: session.finals.map((f) => f.text).join(" | "),
      });
      session.close();
      echoGain.gain.value = echoAlways;
      await sleep(300);
    }
  }
  } finally {
    model.hearsAssistant = hearsBefore;
    echoGain.gain.value = echoAlways;
  }
}

function summarise() {
  const of = (scenario: string) => rows.filter((r) => r.scenario === scenario);
  const share = (list: Row[], test: (r: Row) => boolean) =>
    list.length ? `${list.filter(test).length} of ${list.length}` : "not run";
  const median = (values: number[]) => {
    const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
  };
  const turnRows = of("turn");
  const summary: Record<string, string | number | null> = {
    "turns delivered": share(turnRows, (r) => r.delivered === true),
    "turns that lost their first word": share(turnRows, (r) => Number(r.leadWordsLost) > 0),
    "words lost across turns": `${turnRows.reduce((a, r) => a + Number(r.wordsLost), 0)} of ${turnRows.reduce((a, r) => a + Number(r.words), 0)}`,
    "end of turn, median ms after speech": median(turnRows.map((r) => Number(r.endOfTurnMs ?? NaN))),
  };
  const answerRows = of("answer");
  for (const [name, list] of [
    ["under 600 ms", answerRows.filter((r) => Number(r.gapMs) < 600)],
    ["over 600 ms", answerRows.filter((r) => Number(r.gapMs) >= 600)],
  ] as const) {
    summary[`answers ${name} after the assistant: delivered`] = share(list, (r) => r.delivered === true);
    summary[`answers ${name} after the assistant: lost their first word`] = share(list, (r) => Number(r.leadWordsLost) > 0);
  }
  summary["a far voice delivered as the user's words"] = share(of("stray"), (r) => r.strayDelivered === true);
  summary["one-word answers the detector called too short: delivered"] = share(
    of("short"),
    (r) => r.delivered === true,
  );
  for (const gap of [700, 1000, 1500]) {
    summary[`cut off during a ${gap} ms pause`] = share(
      of("pause").filter((r) => r.pauseMs === gap),
      (r) => r.cutOff === true,
    );
  }
  const good = (r: Row) => r.confirmed === true && r.resumed === false;
  summary["one-word interruptions that stopped the assistant"] = share(of("stop-word"), good);
  // The recogniser's word came after the VAD had let the reply carry on.
  summary["one-word interruptions that stopped it only after it had carried on"] = share(
    of("stop-word"),
    (r) => r.confirmed === true && r.resumed === true,
  );
  summary["sentence interruptions that stopped the assistant"] = share(of("interrupt"), good);
  summary["assistant quiet, median ms after the user starts"] = median(
    [...of("stop-word"), ...of("interrupt")].map((r) => Number(r.quietAfterMs ?? NaN)),
  );
  summary["'okay' / 'right' wrongly treated as an interruption"] = share(of("backchannel"), (r) => r.confirmed === true);
  summary["noises that paused the assistant"] = share(of("noise"), (r) => r.paused === true);
  summary["noises that stopped the assistant"] = share(of("noise"), (r) => r.confirmed === true);
  for (const r of of("echo")) {
    summary[`echo at ${r.clip}: self-pauses / self-interruptions`] = `${r.selfPauses} / ${r.selfInterrupts}`;
  }
  if (of("own-word").length > 0) {
    summary["the assistant's own stop word, heard by the recogniser: it stopped itself"] = share(
      of("own-word"),
      (r) => (r.selfInterrupts as number) > 0,
    );
    summary["the assistant's own stop word, heard by the recogniser: it paused itself"] = share(
      of("own-word"),
      (r) => (r.selfPauses as number) > 0,
    );
  }
  if (modelOn) {
    // Outside stop-word, and interrupt where a sentence begins with a stop word, nobody says a stop word over the
    // assistant: a reply stopped there is a false stop.
    for (const scenario of [...new Set(rows.map((r) => String(r.scenario)))]) {
      const list = of(scenario).filter((r) => !r.error);
      if (list.length === 0) continue;
      summary[`stop-word model, ${scenario}: tries in which it heard a lone stop word`] = share(list, (r) => Number(r.modelLoneStops) > 0);
      summary[`stop-word model, ${scenario}: tries in which it stopped the reply`] = share(list, (r) => Number(r.modelStops) > 0);
    }
  }
  summary["recogniser sessions opened"] = recogniserSessions;
  return summary;
}

async function run() {
  await micCtx.resume();
  await loadClips();
  note(`${clips.size} clips loaded`);
  if (wanted("turn")) await turns();
  if (wanted("short")) await shortWords();
  if (wanted("answer")) await answers();
  if (wanted("stray")) await stray();
  if (wanted("pause")) await pauses();
  if (wanted("stop-word")) for (const id of clipIds("stop")) await overAssistant("stop-word", id, () => say(id));
  if (wanted("interrupt")) for (const id of clipIds("interrupt")) await overAssistant("interrupt", id, () => say(id));
  if (wanted("backchannel")) for (const id of clipIds("backchannel")) await overAssistant("backchannel", id, () => say(id));
  if (wanted("noise")) for (const name of Object.keys(noises)) await overAssistant("noise", name, () => playSound(noises[name]));
  if (wanted("echo")) await echo();
  if (wanted("own-word")) await ownWord();
  return {
    model,
    stt: sttOverrides,
    sts: stsOverrides,
    summary: summarise(),
    rows,
    ...(params.get("log") ? { log: logLines } : {}),
  };
}

run().then(
  (result) => {
    w.__benchResult = result;
    note("done");
  },
  (error) => {
    w.__benchResult = { error: String(error?.stack ?? error), log: logLines };
    note(`failed: ${error}`);
  },
);
