import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeSpeechRecognition } from "./helpers/fake-speech-recognition";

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
import type { VADController, VadFailure } from "../src/stt/vad-controller";
import type {
  SpeechToSpeechAgentState,
  SpeechToSpeechHandlers,
} from "../src/consumer/types";

/** The controller as the conversation layer sees it. */
function fakeVad() {
  const state = {
    active: false,
    stopCalls: 0,
    /** When set, start() waits for it: the browser's permission prompt. */
    prompt: null as Promise<void> | null,
    startError: null as unknown,
    wantRunning: false,
    errorListeners: new Set<(failure: VadFailure) => void>(),
  };
  const vad = {
    prepare: async () => {},
    start: async () => {
      state.wantRunning = true;
      if (state.prompt) await state.prompt;
      if (state.startError) throw state.startError;
      state.active = state.wantRunning;
    },
    stop: () => {
      state.stopCalls += 1;
      state.wantRunning = false;
      state.active = false;
    },
    destroy: () => {
      state.active = false;
    },
    isActive: () => state.active,
    onVoiceStart: () => () => {},
    onVoiceStop: () => () => {},
    onVoiceMisfire: () => () => {},
    onError: (listener: (failure: VadFailure) => void) => {
      state.errorListeners.add(listener);
      return () => state.errorListeners.delete(listener);
    },
    onTurnCheck: () => () => {},
    setTranscriptProbe: () => {},
  };
  return { vad: vad as unknown as VADController, state };
}

/** Any method the conversation layer calls on the player does nothing. */
const player = new Proxy(
  {
    isPlaying: () => false,
    getQueueSize: () => 0,
  } as Record<string, unknown>,
  { get: (target, key: string) => target[key] ?? (() => {}) },
) as any;

function setup(vad: VADController | null) {
  speechRuntime.stsInit = { stt: { mode: "vad" }, tts: {} } as any;
  speechRuntime.vad = vad;
  const errors: VadFailure[] = [];
  const states: SpeechToSpeechAgentState[] = [];
  const handlers: SpeechToSpeechHandlers = {
    onError: (error) => errors.push(error),
    onAgentStateChange: (state) => states.push(state),
  };
  const controls = createSpeechToSpeechControls(handlers, { player });
  return { controls, errors, states };
}

beforeEach(() => {
  installFakeSpeechRecognition();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  speechRuntime.stsInit = null;
  speechRuntime.vad = null;
  speechRuntime.stt?.destroy();
  speechRuntime.stt = null;
});

describe("speech-to-speech: voice detection failures reach the app", () => {
  it("reports a denied microphone through onError", async () => {
    const { vad, state } = fakeVad();
    const denied = new Error("Permission denied");
    denied.name = "NotAllowedError";
    state.startError = denied;
    const { controls, errors } = setup(vad);
    await controls.startConversation();

    expect(await controls.startTranscription()).toBe(false);
    expect(errors).toEqual([
      { code: "not-allowed", message: "Microphone permission was denied." },
    ]);
    expect(controls.isTranscriptionActive()).toBe(false);

    // Allowed on the second try.
    state.startError = null;
    expect(await controls.startTranscription()).toBe(true);
    expect(controls.isTranscriptionActive()).toBe(true);
  });

  it("does not report listening when the conversation was stopped during the prompt", async () => {
    const { vad, state } = fakeVad();
    let allow = () => {};
    state.prompt = new Promise<void>((resolve) => (allow = resolve));
    const { controls, errors, states } = setup(vad);
    await controls.startConversation();

    const starting = controls.startTranscription();
    controls.stopConversation();
    allow();

    expect(await starting).toBe(false);
    expect(controls.isTranscriptionActive()).toBe(false);
    expect(states).not.toContain("listening");
    expect(state.active).toBe(false);
    expect(errors).toEqual([]);
  });

  it("stops listening and reports it when the microphone is lost", async () => {
    const { vad, state } = fakeVad();
    const { controls, errors, states } = setup(vad);
    await controls.startConversation();
    await controls.startTranscription();
    expect(states.at(-1)).toBe("listening");

    const lost = { code: "audio-capture", message: "No audio is arriving from the microphone." };
    state.active = false;
    for (const listener of state.errorListeners) listener(lost);

    expect(errors).toEqual([lost]);
    expect(controls.isTranscriptionActive()).toBe(false);
    expect(states.at(-1)).toBe("idle");

    // The app can start listening again.
    expect(await controls.startTranscription()).toBe(true);
  });

  it("reports it when voice detection could not be created at all", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: undefined,
    });
    const { controls, errors } = setup(null);
    await controls.startConversation();

    expect(await controls.startTranscription()).toBe(false);
    expect(errors).toEqual([
      {
        code: "vad-failed",
        message:
          "Voice detection could not start: Microphone access is not available.",
      },
    ]);
  });
});
