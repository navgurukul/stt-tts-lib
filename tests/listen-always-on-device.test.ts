import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeMicTrack,
  FakeSpeechRecognition,
  enableFakeOnDeviceRecognition,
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
import type { VADController } from "../src/stt/vad-controller";
import type { SpeechToSpeechInitConfig } from "../src/consumer/types";

/** On-device recognition took about this long to begin listening (README). */
const SLOW_START_MS = 3000;
/** A word is in the recogniser's text this long after it was said. */
const TEXT_DELAY_MS = 200;
const STEP_MS = 10;
let unsubscribe = () => {};

/**
 * A conversation with `listenAhead: "always"` and on-device recognition. The
 * recogniser opens at once but begins to listen `slowStartMs` later, and
 * hears a word only if it was listening when the word was said. The voice
 * detector reports nothing unless the test says so.
 */
async function conversation(slowStartMs = SLOW_START_MS) {
  enableFakeOnDeviceRecognition("available");
  const listeners = new Set<(playing: boolean) => void>();
  const player = {
    playing: false,
    pauses: 0,
    queue: 0,
    isPlaying: () => player.playing,
    getQueueSize: () => player.queue,
    getAgentQueueSize: () => player.queue,
    setPlayingChangeCallback: () => {},
    addPlayingChangeListener: (fn: (playing: boolean) => void) => (
      listeners.add(fn), () => listeners.delete(fn)
    ),
    set: (playing: boolean) => {
      if (player.playing === playing) return;
      player.playing = playing;
      listeners.forEach((fn) => fn(playing));
    },
    pauseKeepingPosition: () => {
      player.pauses += 1;
      player.set(false);
    },
    discardAgentAudio: () => {
      player.queue = 0;
      player.set(false);
    },
    discardFillers: () => {},
    discardQueuedBefore: () => {},
    stopAndClear: () => player.discardAgentAudio(),
    stop: () => {},
    resume: () => {},
  };
  // As the real player does: a paused reply carries on by itself once nobody
  // speaks. (A confirmed interruption has emptied the queue by then.)
  unsubscribe = internalSpeechState.onSpeakingChange((speaking) => {
    if (!speaking && player.queue > 0) player.set(true);
  });
  const track = new FakeMicTrack();
  const voice = { start: () => {}, stop: () => {} };
  speechRuntime.stsInit = {
    stt: { mode: "vad", listenAhead: "always", onDeviceRecognition: "require" },
    tts: {},
  } as SpeechToSpeechInitConfig;
  speechRuntime.stt = null;
  speechRuntime.vad = {
    prepare: async () => {},
    start: async () => {},
    stop: () => {},
    destroy: () => {},
    isActive: () => true,
    onVoiceStart: (fn: () => void) => ((voice.start = fn), () => {}),
    onVoiceStop: (fn: () => void) => ((voice.stop = fn), () => {}),
    onVoiceMisfire: () => () => {},
    onSoundStart: () => () => {},
    onError: () => () => {},
    getAudioTrack: () => track,
  } as unknown as VADController;

  const finals: string[] = [];
  const errors: unknown[] = [];
  const ready: { delayMs: number; onDevice: boolean }[] = [];
  let barges = 0;
  const controls = createSpeechToSpeechControls(
    {
      onFinalTranscript: (text) => finals.push(text),
      onBargeIn: () => (barges += 1),
      onError: (error) => errors.push(error),
      onListeningReady: ({ delayMs, onDevice }) => ready.push({ delayMs, onDevice }),
    },
    { player: player as any },
  );
  await controls.startConversation();
  await controls.startTranscription();

  let session = { calls: 0, openedAt: 0, live: false, text: "" };
  let due: { at: number; calls: number; word: string }[] = [];
  const tick = () => {
    const rec = FakeSpeechRecognition.last;
    if (!rec.open) return;
    if (rec.stopping) return rec.emitEnd();
    if (rec.startCalls !== session.calls) {
      session = { calls: rec.startCalls, openedAt: Date.now(), live: false, text: "" };
    }
    if (!session.live && Date.now() - session.openedAt >= slowStartMs) {
      session.live = true;
      rec.emitStart();
    }
    const now = due.filter((d) => d.at <= Date.now());
    due = due.filter((d) => d.at > Date.now());
    for (const { calls, word } of now) {
      if (calls !== session.calls) continue; // that session is over
      session.text = `${session.text} ${word}`.trim();
      rec.emitResults([{ text: session.text, final: false }]);
    }
  };
  const pass = async (ms: number) => {
    for (let t = 0; t < ms; t += STEP_MS) {
      await vi.advanceTimersByTimeAsync(STEP_MS);
      tick();
    }
  };
  tick();
  return {
    player,
    voice,
    finals,
    errors,
    ready,
    pass,
    barges: () => barges,
    starts: () => FakeSpeechRecognition.last.starts,
    replyStarts: () => {
      player.queue = 1;
      player.set(true);
    },
    /** The user says one word. Lost if the recogniser is not listening yet. */
    says: (word: string) => {
      const rec = FakeSpeechRecognition.last;
      if (rec.open && !rec.stopping && session.live && rec.startCalls === session.calls) {
        due.push({ at: Date.now() + TEXT_DELAY_MS, calls: session.calls, word });
      }
    },
  };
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
  unsubscribe();
  speechRuntime.stt?.destroy();
  speechRuntime.stt = null;
  speechRuntime.vad = null;
  speechRuntime.stsInit = null;
  internalSpeechState.setSpeaking(false);
  vi.restoreAllMocks();
});

describe('listenAhead "always" with on-device recognition, which begins to listen late', () => {
  it("takes one 'stop' over a reply when the recogniser was listening before it", async () => {
    const t = await conversation();
    await t.pass(SLOW_START_MS + 100);
    expect(t.ready).toHaveLength(1);
    expect(t.ready[0].onDevice).toBe(true);
    expect(t.ready[0].delayMs).toBeGreaterThanOrEqual(SLOW_START_MS);

    t.replyStarts();
    await t.pass(1000);
    // The reply did not close the session: a new one would be deaf for 3 s.
    expect(t.starts()).toHaveLength(1);
    t.says("stop");
    await t.pass(1500);
    expect(t.barges()).toBe(1);
    expect(t.finals).toEqual(["stop"]);
    expect(t.starts().every((s) => s.processLocally)).toBe(true);
    expect(t.errors).toEqual([]);
  });

  it("a reply that starts meanwhile does not begin the wait again", async () => {
    const t = await conversation();
    await t.pass(500);
    t.replyStarts();
    await t.pass(1000);
    t.says("stop"); // 1.5 s after opening: nobody hears it
    await t.pass(1000);
    expect(t.player.pauses).toBe(0);
    expect(t.finals).toEqual([]);

    await t.pass(1000); // 3.5 s after opening
    expect(t.starts()).toHaveLength(1);
    t.says("stop");
    await t.pass(1500);
    expect(t.barges()).toBe(1);
    expect(t.finals).toEqual(["stop"]);
  });

  it("speech the detector reports meanwhile pauses the reply, which carries on, and the wait goes on", async () => {
    const t = await conversation();
    await t.pass(500);
    t.replyStarts();
    await t.pass(500);
    t.voice.start();
    await t.pass(500);
    expect(t.player.pauses).toBe(1);
    t.voice.stop();
    await t.pass(1700);
    expect(t.player.playing).toBe(true);
    expect(t.barges()).toBe(0);
    expect(t.finals).toEqual([]);

    expect(t.starts()).toHaveLength(1);
    t.says("stop");
    await t.pass(1500);
    expect(t.barges()).toBe(1);
    expect(t.finals).toEqual(["stop"]);
  });

  /** One word has stopped a reply; the next reply starts, and "stop" is said `afterMs` into it. */
  const secondStop = async (afterMs: number, slowStartMs?: number) => {
    const t = await conversation(slowStartMs);
    await t.pass(SLOW_START_MS + 100);
    t.replyStarts();
    await t.pass(1000);
    t.says("stop");
    await t.pass(1500);
    expect(t.finals).toEqual(["stop"]);
    t.replyStarts();
    await t.pass(afterMs);
    t.says("stop");
    await t.pass(1500);
    return t;
  };

  // A limit, not a wish: every turn ends by closing the session, and the
  // next one is deaf until the device's recogniser has started again.
  it("does not hear a 'stop' early in the reply that follows a turn", async () => {
    const t = await secondStop(1000);
    expect(t.barges()).toBe(1);
    expect(t.finals).toEqual(["stop"]);
    expect(t.player.playing).toBe(true);
  });

  it("hears it there when the recogniser starts at once", async () => {
    const t = await secondStop(1000, 0);
    expect(t.barges()).toBe(2);
    expect(t.finals).toEqual(["stop", "stop"]);
  });

  it("hears it later in that reply", async () => {
    const t = await secondStop(SLOW_START_MS);
    expect(t.barges()).toBe(2);
    expect(t.finals).toEqual(["stop", "stop"]);
  });
});
