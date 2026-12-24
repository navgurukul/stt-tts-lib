import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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
import { createTextToSpeechControls } from "../src/consumer/text-to-speech";
import { speechRuntime } from "../src/consumer/runtime";
import { internalSpeechState } from "../src/internal/speech-state";
import type { VADController } from "../src/stt/vad-controller";
import type { SpeechToSpeechInitConfig } from "../src/consumer/types";

/** The shared player as the library uses it here: a queue of clips. */
function fakePlayer() {
  let onPlaying: ((playing: boolean) => void) | null = null;
  const player = {
    queue: [] as string[],
    current: null as string | null,
    isPlaying: () => player.current !== null,
    getQueueSize: () => player.queue.length,
    getAgentQueueSize: () => player.queue.length,
    setPlayingChangeCallback: (cb: (playing: boolean) => void) => {
      onPlaying = cb;
    },
    enqueue: (audio: Float32Array) => {
      player.queue.push(`a${audio[0]}`);
    },
    pauseKeepingPosition: () => {
      if (player.current) player.queue.unshift(player.current);
      player.current = null;
      onPlaying?.(false);
    },
    discardQueuedBefore: (count: number) => {
      player.current = null;
      player.queue = player.queue.slice(count);
    },
    discardAgentAudio: () => {
      player.current = null;
      player.queue = [];
    },
    discardFillers: () => {},
    stopAndClear: () => {
      player.current = null;
      player.queue = [];
      onPlaying?.(false);
    },
    stop: () => {},
    resume: () => {},
  };
  return player;
}

function fakeVad() {
  const starts = new Set<() => void>();
  const vad = {
    prepare: async () => {},
    start: async () => {},
    stop: () => {},
    destroy: () => {},
    isActive: () => true,
    onVoiceStart: (fn: () => void) => (starts.add(fn), () => {}),
    onVoiceStop: () => () => {},
    onVoiceMisfire: () => () => {},
    onError: () => () => {},
  };
  return {
    vad: vad as unknown as VADController,
    voiceStart: () => starts.forEach((fn) => fn()),
  };
}

/**
 * A synthesiser whose sentences finish only when the test says so: the
 * n-th call resolves with a clip named `a<n>` when `finish(n)` is called.
 */
function slowSynthesiser() {
  const waiting: Array<() => void> = [];
  speechRuntime.tts = {
    synthesize: () =>
      new Promise((resolve) => {
        const n = waiting.length + 1;
        waiting.push(() =>
          resolve({ audio: new Float32Array([n]), sampleRate: 22050 }),
        );
      }),
  } as never;
  speechRuntime.ttsReady = true;
  return {
    started: () => waiting.length,
    finish: (n: number) => waiting[n - 1](),
  };
}

async function conversation() {
  const player = fakePlayer();
  const mic = fakeVad();
  speechRuntime.stsInit = {
    tts: {},
    stt: { mode: "vad", listenAhead: false },
  } as SpeechToSpeechInitConfig;
  speechRuntime.stt = null;
  speechRuntime.vad = mic.vad;
  const controls = createSpeechToSpeechControls({}, { player: player as any });
  await controls.startConversation();
  await controls.startTranscription();
  const tts = createTextToSpeechControls({ player: player as any });
  return { controls, player, mic, tts };
}

beforeEach(() => {
  installFakeSpeechRecognition();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  speechRuntime.tts = null;
  speechRuntime.ttsReady = false;
  speechRuntime.stsInit = null;
  speechRuntime.vad = null;
  speechRuntime.stt = null;
  internalSpeechState.setSpeaking(false);
});

describe("stopping text to speech", () => {
  it("does not queue the sentence that was being synthesised, nor start the next", async () => {
    const player = fakePlayer();
    const synth = slowSynthesiser();
    const tts = createTextToSpeechControls({ player: player as any });
    // No abort signal: the app relies on the library.
    const speaking = tts.speakSentences("One. Two. Three.");
    await vi.waitFor(() => expect(synth.started()).toBe(1));
    synth.finish(1);
    await vi.waitFor(() => expect(synth.started()).toBe(2));
    expect(player.queue).toEqual(["a1"]);

    tts.stopSpeaking();
    synth.finish(2); // sentence two finishes after the stop
    await speaking;

    expect(player.queue).toEqual([]);
    expect(synth.started()).toBe(2); // sentence three was never started
  });

  it("does not queue a single spoken line that finishes after the stop", async () => {
    const player = fakePlayer();
    const synth = slowSynthesiser();
    const tts = createTextToSpeechControls({ player: player as any });
    const speaking = tts.speak("And another thing.");
    await vi.waitFor(() => expect(synth.started()).toBe(1));

    tts.stopSpeaking();
    synth.finish(1);
    await speaking;

    expect(player.queue).toEqual([]);
  });

  it("speaks what is asked for after the stop", async () => {
    const player = fakePlayer();
    const synth = slowSynthesiser();
    const tts = createTextToSpeechControls({ player: player as any });
    tts.stopSpeaking();

    const speaking = tts.speak("A new reply.");
    await vi.waitFor(() => expect(synth.started()).toBe(1));
    synth.finish(1);
    await speaking;

    expect(player.queue).toEqual(["a1"]);
  });
});

describe("ending a conversation while a reply is still being synthesised", () => {
  it.each([
    ["stopConversation()", "stopConversation"],
    ["clearSpeaking()", "clearSpeaking"],
    ["destroy()", "destroy"],
  ] as const)("%s: the rest of the reply is not played", async (_name, call) => {
    const t = await conversation();
    const synth = slowSynthesiser();
    const speaking = t.tts.speakSentences("One. Two. Three.");
    await vi.waitFor(() => expect(synth.started()).toBe(1));
    synth.finish(1);
    await vi.waitFor(() => expect(synth.started()).toBe(2));

    t.controls[call]();
    synth.finish(2);
    await speaking;

    expect(t.player.queue).toEqual([]);
    expect(synth.started()).toBe(2);
  });
});

describe("destroying a conversation while the user is speaking", () => {
  it("frees the page's speaking state, so later speech is not held back", async () => {
    const t = await conversation();
    t.mic.voiceStart();
    FakeSpeechRecognition.last.emitStart();
    expect(internalSpeechState.isSpeaking()).toBe(true);

    t.controls.destroy();
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });
});
