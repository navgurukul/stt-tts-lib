import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeMicTrack,
  FakeSpeechRecognition,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";

vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));
vi.mock("@ricky0123/vad-web", () => ({
  getDefaultRealTimeVADOptions: () => ({}),
  MicVAD: { new: vi.fn() },
}));
vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} } }));

import { createSpeechToSpeechControls } from "../src/consumer/speech-to-speech";
import { speechRuntime } from "../src/consumer/runtime";
import { internalSpeechState } from "../src/internal/speech-state";
import { TurnEndDetector } from "../src/stt/turn-end-detector";
import type { VADController } from "../src/stt/vad-controller";
import type { SpeechToSpeechInitConfig } from "../src/consumer/types";

const FRAME_MS = 32;
/** On-device recognition took about this long to begin listening (README). */
const SLOW_START_MS = 3000;
/** Silence that ends a turn: with the plain timer, and at the latest in smart mode. */
const TIMER_MS = 1200;
const MAX_WAIT_MS = 3000;
/** From the start of a sound to the VAD calling it speech. */
const MIN_SPEECH_MS = 400;
/** A word is in the recogniser's text this long after it was said. */
const TEXT_DELAY_MS = 200;

type Said = { word: string; at: number };

/**
 * A conversation with a recogniser that opens at once but only begins to
 * listen `slowStartMs` later, as on-device recognition does. It hears a word
 * only if it was listening when the word was said. The turn detector is the
 * real one, on a voice detector's frames; the model always says "finished".
 */
async function conversation(mode: "smart" | "timer", slowStartMs = SLOW_START_MS) {
  const track = new FakeMicTrack();
  const on = { start: [] as (() => void)[], stop: [] as (() => void)[], sound: [] as (() => void)[] };
  const tell = (fns: (() => void)[]) => fns.forEach((fn) => fn());
  let probe: (() => number | null) | null = null;
  const vad = {
    prepare: async () => {},
    start: async () => {},
    stop: () => {},
    destroy: () => {},
    isActive: () => true,
    onVoiceStart: (fn: () => void) => (on.start.push(fn), () => {}),
    onVoiceStop: (fn: () => void) => (on.stop.push(fn), () => {}),
    onVoiceMisfire: () => () => {},
    onSoundStart: (fn: () => void) => (on.sound.push(fn), () => {}),
    onError: () => () => {},
    getAudioTrack: () => track,
    setTranscriptProbe: (fn: typeof probe) => (probe = fn),
  };

  const t0 = Date.now();
  const clock = () => Date.now() - t0;
  const finals: { text: string; at: number }[] = [];
  const turnEnds: number[] = [];
  const detector = new TurnEndDetector(
    {
      check: async () => ({ probability: 0.95, ms: 0 }),
      transcriptQuietMs: () => probe!(),
      now: () => Date.now(),
      onTurnStart: () => tell(on.start),
      onTurnEnd: () => (turnEnds.push(clock()), tell(on.stop)),
      onSoundStart: () => tell(on.sound),
    },
    {
      pauseMs: 300,
      fallbackSilenceMs: TIMER_MS,
      threshold: 0.5,
      minSpeechMs: MIN_SPEECH_MS,
      positiveSpeechThreshold: 0.3,
      negativeSpeechThreshold: 0.25,
      frameMs: FRAME_MS,
    },
  );

  speechRuntime.stsInit = { stt: { mode: "vad" }, tts: {} } as SpeechToSpeechInitConfig;
  speechRuntime.stt = null;
  speechRuntime.vad = vad as unknown as VADController;
  const player = {
    isPlaying: () => false,
    getQueueSize: () => 0,
    getAgentQueueSize: () => 0,
    setPlayingChangeCallback: () => {},
    addPlayingChangeListener: () => () => {},
    discardAgentAudio: () => {},
    discardFillers: () => {},
    discardQueuedBefore: () => {},
    stopAndClear: () => {},
    stop: () => {},
    resume: () => {},
  };
  const controls = createSpeechToSpeechControls(
    { onFinalTranscript: (text) => finals.push({ text, at: clock() }) },
    { player: player as any },
  );
  await controls.startConversation();
  await controls.startTranscription();

  // The recogniser: which session is open, since when, and what it heard.
  const listeningFrom: number[] = [];
  let session = { calls: 0, openedAt: 0, live: false, told: "" };
  const recogniserTick = (said: Said[]) => {
    const rec = FakeSpeechRecognition.last;
    if (!rec.open) return;
    if (rec.startCalls !== session.calls) {
      session = { calls: rec.startCalls, openedAt: clock(), live: false, told: "" };
    }
    if (rec.stopping) {
      rec.emitEnd();
      return;
    }
    if (!session.live) {
      if (clock() - session.openedAt < slowStartMs) return;
      session.live = true;
      listeningFrom.push(clock());
      rec.emitStart();
    }
    const from = listeningFrom.at(-1)!;
    const text = said
      .filter((w) => w.at >= from && w.at + TEXT_DELAY_MS <= clock())
      .map((w) => w.word)
      .join(" ");
    if (text !== session.told) {
      session.told = text;
      rec.emitResults([{ text, final: false }]);
    }
  };

  /** Run to `untilMs`; one word every 300 ms in each stretch of speech. */
  const run = async (speech: { from: number; words: string }[], untilMs: number) => {
    const said: Said[] = speech.flatMap(({ from, words }) =>
      words.split(" ").map((word, i) => ({ word, at: from + i * 300 })),
    );
    const speaking = (at: number) => said.some((w) => at >= w.at && at < w.at + 300);
    let speechMs = 0;
    let silenceMs = 0;
    let segment = false;
    while (clock() < untilMs) {
      await vi.advanceTimersByTimeAsync(FRAME_MS);
      const talking = speaking(clock());
      if (talking) {
        if (speechMs === 0 && !segment) tell(on.sound);
        speechMs += FRAME_MS;
        silenceMs = 0;
        if (!segment && speechMs >= MIN_SPEECH_MS) {
          segment = true;
          if (mode === "smart") detector.segmentRealStart();
          else tell(on.start);
        }
      } else {
        silenceMs += FRAME_MS;
      }
      if (mode === "smart") detector.frame(talking ? 0.9 : 0.01, new Float32Array(512));
      if (segment && silenceMs >= (mode === "smart" ? MAX_WAIT_MS : TIMER_MS)) {
        segment = false;
        speechMs = 0;
        if (mode === "smart") detector.segmentEnd();
        else (turnEnds.push(clock()), tell(on.stop));
      }
      recogniserTick(said);
    }
  };
  return { run, finals, turnEnds, listeningFrom };
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  vi.useRealTimers();
  speechRuntime.stt?.destroy();
  speechRuntime.stt = null;
  speechRuntime.vad = null;
  speechRuntime.stsInit = null;
  internalSpeechState.setSpeaking(false);
  vi.restoreAllMocks();
});

/** The same speech with smart end of turn and with the plain timer. */
async function both(speech: { from: number; words: string }[], untilMs: number) {
  const smart = await conversation("smart");
  await smart.run(speech, untilMs);
  speechRuntime.stt?.destroy();
  const timer = await conversation("timer");
  await timer.run(speech, untilMs);
  return { smart, timer };
}
const texts = (c: { finals: { text: string }[] }) => c.finals.map((f) => f.text);

describe("smart end of turn with a recogniser that begins to listen late", () => {
  it("delivers a whole sentence, sooner than the timer, once the recogniser listens", async () => {
    const { smart, timer } = await both([{ from: 3500, words: "one two three four five" }], 7000);
    expect(texts(smart)).toEqual(["one two three four five"]);
    expect(texts(timer)).toEqual(["one two three four five"]);
    expect(smart.finals[0].at).toBeLessThan(timer.finals[0].at - 500);
  });

  it("delivers what was said after the recogniser began, as the timer does", async () => {
    // It begins to listen in the middle of "four".
    const { smart, timer } = await both(
      [{ from: 2000, words: "one two three four five six seven" }],
      7000,
    );
    expect(texts(smart)).toEqual(["five six seven"]);
    expect(texts(timer)).toEqual(texts(smart));
  });

  it("does not close a recogniser that has not begun any sooner than the timer would", async () => {
    // The whole sentence is over before the recogniser listens: lost either
    // way. Ending the turn closes the session, and the wait begins again.
    const { smart, timer } = await both(
      [
        { from: 200, words: "one two three four" },
        { from: 9000, words: "five six seven eight" },
      ],
      13000,
    );
    expect(smart.turnEnds).toHaveLength(2);
    expect(timer.turnEnds).toHaveLength(2);
    expect(smart.turnEnds[0]).toBeGreaterThanOrEqual(timer.turnEnds[0]);
    // The next sentence is heard.
    expect(texts(smart)).toEqual(["five six seven eight"]);
    expect(texts(timer)).toEqual(texts(smart));
  });
});
