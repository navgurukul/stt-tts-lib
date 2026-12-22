/**
 * Real-room test, page side. Unlike the conversation bench (main.ts), nothing
 * here is a stand-in except the assistant's voice, which is a recorded clip:
 * the microphone is the real one, the assistant plays through the real
 * loudspeakers, and the recogniser is the browser's own, so what the
 * microphone picks up is sent to the browser's speech service.
 *
 * The page only offers building blocks on `window.__room`; bench/room.mjs
 * decides what happens when and does the scoring. See bench/README.md.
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

/** Wall-clock ms, so that the runner (another process) can line its own times up. */
const now = () => Date.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface RoomEvent {
  t: number;
  type: string;
  text?: string;
}
let events: RoomEvent[] = [];
const mark = (type: string, text?: string) => {
  events.push({ t: now(), type, text });
  const el = document.getElementById("log");
  if (el) el.textContent = events.slice(-30).map((e) => `${e.t % 1000000} ${e.type} ${e.text ?? ""}`).join("\n");
};

// ------------------------------------------------------------------- clips

interface ClipMeta {
  id: string;
  file: string;
  kind: string;
  voice: string;
  text: string;
}
interface ClipInfo extends ClipMeta {
  /** Speech start and end inside the file, in ms. */
  onsetMs: number;
  endMs: number;
}
const clipInfo: Record<string, ClipInfo> = {};
const agentAudio = new Map<string, { audio: Float32Array; sampleRate: number }>();

async function loadClips(): Promise<void> {
  const meta = (await (await fetch("/clips/meta.json")).json()) as ClipMeta[];
  // 16 kHz, as the clips are: decoding does not resample them.
  const decoder = new OfflineAudioContext(1, 1, 16000);
  for (const item of meta) {
    const buffer = await decoder.decodeAudioData(await (await fetch(`/clips/${item.file}`)).arrayBuffer());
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
    clipInfo[item.id] = {
      id: item.id,
      file: item.file,
      kind: item.kind,
      voice: item.voice,
      text: item.text,
      onsetMs: (first / buffer.sampleRate) * 1000,
      endMs: (last / buffer.sampleRate) * 1000,
    };
    if (item.kind === "agent") agentAudio.set(item.text, { audio: data.slice(), sampleRate: buffer.sampleRate });
  }
}

// The assistant's voice: recorded clips looked up by their text, no synthesis.
function useRecordedVoice(): void {
  speechRuntime.tts = {
    synthesize: async (text: string) => {
      const clip = agentAudio.get(text.trim());
      if (!clip) throw new Error(`No agent clip for "${text}"`);
      await sleep(120); // a synthesiser takes a moment
      return { audio: clip.audio.slice(), sampleRate: clip.sampleRate };
    },
  } as unknown as typeof speechRuntime.tts;
  speechRuntime.ttsReady = true;
}

const player = useSharedAudioPlayer();
const sentences = (ids: string[]) => ids.map((id) => clipInfo[id].text).join(" ");

// ------------------------------------------------------------------ meters

/** RMS of a stretch of samples, full scale 1. */
function loudness(samples: Float32Array): number {
  let squares = 0;
  for (let i = 0; i < samples.length; i++) squares += samples[i] * samples[i];
  return Math.sqrt(squares / samples.length);
}

/**
 * A meter on a microphone stream. Everything under 100 Hz is taken off first:
 * some microphones sit a constant step away from zero and drift slowly (a USB
 * one here read 0.008 in a silent room, which is -42 dB of nothing), and the
 * browser's own processing removes that too.
 */
function meterOn(ctx: AudioContext, stream: MediaStream): AnalyserNode {
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = 100;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(highpass).connect(analyser);
  return analyser;
}

/**
 * Loudness every 20 ms as [time, what the player is putting out, the
 * microphone as the library gets it (echo cancellation, noise suppression
 * and gain control on), the microphone with all three off]. RMS, full scale 1.
 */
let levels: number[][] = [];
async function startMeters(withMicrophones: boolean): Promise<void> {
  const round = (x: number) => Math.round(x * 1e5) / 1e5;
  const sample = (processed: () => number, raw: () => number) =>
    setInterval(() => {
      levels.push([now(), round(player.getOutputLevel?.() ?? 0), round(processed()), round(raw())]);
      if (levels.length > 30000) levels.splice(0, 15000);
    }, 20);
  if (!withMicrophones) {
    // The scenarios still need to know when the assistant is audible.
    sample(() => 0, () => 0);
    return;
  }
  const ctx = new AudioContext();
  const meter = async (processing: boolean) => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: processing, autoGainControl: processing, noiseSuppression: processing },
    });
    return meterOn(ctx, stream);
  };
  const processed = await meter(true);
  const raw = await meter(false);
  const buf = new Float32Array(1024);
  const rms = (analyser: AnalyserNode) => {
    analyser.getFloatTimeDomainData(buf);
    return loudness(buf);
  };
  sample(() => rms(processed), () => rms(raw));
}

/**
 * How loud each microphone of this computer is over the next `ms`, with no
 * processing: tells you which one hears the loudspeakers, and which one the
 * browser uses by default.
 */
let allMics: Array<{ label: string; analyser: AnalyserNode }> | null = null;
async function listenOnEveryMicrophone(ms: number): Promise<Record<string, number>> {
  if (!allMics) {
    const ctx = new AudioContext();
    allMics = [];
    for (const device of await navigator.mediaDevices.enumerateDevices()) {
      if (device.kind !== "audioinput" || device.deviceId === "communications") continue;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: device.deviceId }, channelCount: 1, echoCancellation: false, autoGainControl: false, noiseSuppression: false },
      });
      allMics.push({ label: device.label || device.deviceId, analyser: meterOn(ctx, stream) });
    }
  }
  const sums = allMics.map(() => 0);
  const buf = new Float32Array(1024);
  let n = 0;
  const until = now() + ms;
  while (now() < until) {
    allMics.forEach((mic, i) => {
      mic.analyser.getFloatTimeDomainData(buf);
      sums[i] += loudness(buf) ** 2;
    });
    n++;
    await sleep(20);
  }
  return Object.fromEntries(allMics.map((mic, i) => [mic.label, Math.sqrt(sums[i] / Math.max(1, n))]));
}

// ------------------------------------------------------------ conversation

/**
 * With `log` on, everything Chrome's recogniser itself reports is noted as
 * "chrome-...", next to what the library made of it. Shows whether a missing
 * word was never sent by the browser or was dropped on the way.
 */
let tapping = false;
/**
 * What the library's recogniser sessions were asked to listen on, counted
 * while a conversation is open. It shows what was asked, not what the browser
 * did with it: the `hears` scenarios show that.
 */
const recogniserStarts = { onTheSharedStream: 0, onItsOwnMicrophone: 0 };
{
  const w = window as unknown as Record<string, (new () => EventTarget) | undefined>;
  const Original = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  if (Original) {
    class Tapped extends Original {
      constructor() {
        super();
        for (const type of ["start", "audiostart", "speechstart", "speechend", "audioend", "end", "nomatch"]) {
          this.addEventListener(type, () => tapping && mark(`chrome-${type}`));
        }
        this.addEventListener("error", (event) => tapping && mark("chrome-error", (event as unknown as { error: string }).error));
        this.addEventListener("result", (event) => {
          if (!tapping) return;
          const results = (event as unknown as { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }).results;
          mark("chrome-result", Array.from(results).map((r) => (r.isFinal ? "[final] " : "") + r[0].transcript.trim()).join(" | "));
        });
        const start = (this as unknown as { start: (track?: MediaStreamTrack) => void }).start.bind(this);
        (this as unknown as { start: (track?: MediaStreamTrack) => void }).start = (track?: MediaStreamTrack) => {
          if (track) start(track);
          else start();
          // Only the library's sessions: the page's own recognisers (timing, hears) are not a conversation.
          if (!closeConversation) return;
          if (track) recogniserStarts.onTheSharedStream += 1;
          else recogniserStarts.onItsOwnMicrophone += 1;
        };
      }
    }
    w.SpeechRecognition = Tapped;
    w.webkitSpeechRecognition = Tapped;
  }
}

let closeConversation: (() => void) | null = null;

/** Opens a conversation in vad mode with the given settings and starts listening. */
async function open(settings: { sts?: Record<string, unknown>; stt?: Record<string, unknown>; log?: boolean } = {}): Promise<void> {
  closeConversation?.();
  tapping = Boolean(settings.log);
  const config = {
    ...settings.sts,
    stt: { language: "en-US", ...settings.stt },
    tts: {},
  } as unknown as SpeechToSpeechInitConfig;
  speechRuntime.stsInit = config;
  useRecordedVoice();
  speechRuntime.vad?.destroy();
  speechRuntime.vad = new VADController(conversationVadOptions(config.stt.vad));
  await speechRuntime.vad.prepare();

  // The real player, with notes taken when it is told to pause and carry on.
  const noted = {
    ...player,
    pauseKeepingPosition: () => {
      mark("pause");
      player.pauseKeepingPosition();
    },
    resume: () => {
      mark("resume");
      return player.resume();
    },
  };
  const controls = createSpeechToSpeechControls(
    {
      onFinalTranscript: (text) => mark("final", text),
      onInterimTranscript: (text) => mark("interim", text),
      onBargeIn: () => mark("barge-in"),
      onSpeakingChange: (speaking) => mark(speaking ? "speaking-on" : "speaking-off"),
      onError: (error) => mark("error", String((error as { code?: string }).code ?? error)),
      onLog: (message) => {
        if (settings.log) mark("log", message);
      },
    },
    { player: noted },
  );
  const tts = createTextToSpeechControls({ player: noted });
  speak = (ids) => {
    mark("speak", ids.join(","));
    tts.speakSentences(sentences(ids)).then(
      () => player.waitUntilIdle().then(() => mark("spoken")),
      (error) => mark("error", `speak: ${error}`),
    );
  };
  closeConversation = () => {
    closeConversation = null;
    try {
      controls.stopConversation();
      controls.destroy();
    } catch (error) {
      mark("error", `close: ${error}`);
    }
    player.stopAndClear();
  };
  await controls.startConversation();
  await controls.startTranscription();
  mark("open");
}

/** The assistant says these clips. Returns at once; "spoken" is noted when it has finished. */
let speak: (ids: string[]) => void = () => {
  throw new Error("open() first");
};

// ---------------------------------------------- the recogniser by itself

interface Recogniser {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  /** Newer Chrome takes an audio track to listen to in place of its own copy of the microphone. */
  start(track?: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
  onstart: (() => void) | null;
  onaudiostart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onresult: ((event: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
}
function newRecogniser(): Recogniser {
  const w = window as unknown as Record<string, new () => Recogniser>;
  const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  if (!Ctor) throw new Error("This browser has no speech recognition");
  const recogniser = new Ctor();
  recogniser.lang = "en-US";
  recogniser.continuous = true;
  recogniser.interimResults = true;
  return recogniser;
}

/** How long the recogniser takes to open and to close, `runs` times over. */
async function recogniserTiming(runs: number): Promise<Array<Record<string, number | string | null>>> {
  const rows: Array<Record<string, number | string | null>> = [];
  for (let i = 0; i < runs; i++) {
    const recogniser = newRecogniser();
    const row: Record<string, number | string | null> = { startMs: null, audioStartMs: null, stopToEndMs: null, error: null };
    const t0 = performance.now();
    let stopAt = 0;
    recogniser.onstart = () => (row.startMs = Math.round(performance.now() - t0));
    recogniser.onaudiostart = () => (row.audioStartMs = Math.round(performance.now() - t0));
    recogniser.onerror = (event) => (row.error = event.error);
    const ended = new Promise<void>((resolve) => {
      recogniser.onend = () => {
        if (stopAt) row.stopToEndMs = Math.round(performance.now() - stopAt);
        resolve();
      };
    });
    recogniser.start();
    await Promise.race([ended, sleep(1500)]);
    stopAt = performance.now();
    recogniser.stop();
    await Promise.race([ended, sleep(5000)]);
    rows.push(row);
    await sleep(400);
  }
  return rows;
}

/**
 * Opens the recogniser alone, without the library, and notes everything it
 * returns until `stopHearing()`. Used to see whether it writes down what the
 * loudspeaker plays.
 */
let hearing: { stop: () => Promise<void> } | null = null;
/**
 * @param onOurStream  give the recogniser the microphone stream the library
 *   uses (echo cancellation on) in place of letting it open its own
 */
async function startHearing(onOurStream = false): Promise<void> {
  useRecordedVoice();
  const track = onOurStream
    ? (
        await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true },
        })
      ).getAudioTracks()[0]
    : null;
  let wanted = true;
  let current: Recogniser | null = null;
  let ended: Promise<void> = Promise.resolve();
  let started = false;
  // A session that hears nothing ends by itself after a few seconds
  // ("no-speech"): open the next one, as the library does.
  const openSession = (): Promise<void> => {
    const recogniser = newRecogniser();
    current = recogniser;
    recogniser.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        mark(result.isFinal ? "heard-final" : "heard-interim", result[0].transcript.trim());
      }
    };
    recogniser.onerror = (event) => mark(event.error === "no-speech" ? "heard-nothing" : "error", `recogniser: ${event.error}`);
    recogniser.onstart = () => (started = true);
    ended = new Promise<void>((resolve) => {
      recogniser.onend = () => {
        mark("heard-end");
        resolve();
        if (wanted) void openSession();
      };
    });
    const audio = new Promise<void>((resolve) => (recogniser.onaudiostart = () => resolve()));
    if (track) recogniser.start(track);
    else recogniser.start();
    return audio;
  };
  await Promise.race([openSession(), sleep(4000)]);
  hearing = {
    stop: async () => {
      wanted = false;
      current?.stop();
      await Promise.race([ended, sleep(5000)]);
      track?.stop();
    },
  };
  mark(started ? "hearing" : "error", started ? undefined : "recogniser: never started");
}
async function stopHearing(): Promise<void> {
  await hearing?.stop();
  hearing = null;
}
/** Plays assistant clips through the player with no conversation open. */
async function play(ids: string[]): Promise<void> {
  useRecordedVoice();
  mark("speak", ids.join(","));
  await createTextToSpeechControls({ player }).speakSentences(sentences(ids));
  await player.waitUntilIdle();
  mark("spoken");
}

// ------------------------------------------------------------------- door

const room = {
  ready: (async () => {
    await loadClips();
    await startMeters(new URLSearchParams(location.search).get("meters") !== "0");
    return true;
  })(),
  clips: () => clipInfo,
  open,
  speak: (ids: string[]) => speak(ids),
  close: () => closeConversation?.(),
  play,
  recogniserTiming,
  recogniserStarts: () => ({ ...recogniserStarts }),
  /** How loud the assistant plays, 0 to 1. Lower it to stand in for a user who is louder than the loudspeaker. */
  setVolume: (volume: number) => player.setVolume(volume),
  listenOnEveryMicrophone,
  startHearing,
  stopHearing,
  /** Everything noted since the last call, and the loudness readings for the same time. */
  take: () => {
    const taken = { now: now(), events, levels };
    events = [];
    levels = [];
    return taken;
  },
};
(window as unknown as { __room: typeof room }).__room = room;
