import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeSpeechRecognition,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";
import { FakeTTSLogic } from "./helpers/fake-tts-logic";
import { act, renderHook } from "./helpers/render-hook";

/**
 * vad-web's MicVAD, as far as a hook test needs it. The controller above it
 * is the real one; `vad-lifecycle.test.ts` has a closer stand-in.
 */
const detector = vi.hoisted(() => {
  class FakeMicVAD {
    static instances: FakeMicVAD[] = [];
    static failNextNew = false;
    listening = false;
    stream: unknown = null;
    constructor(readonly options: any) {}
    static async new(options: any) {
      if (FakeMicVAD.failNextNew) {
        FakeMicVAD.failNextNew = false;
        throw new Error("model could not be loaded");
      }
      const vad = new FakeMicVAD({ ...options });
      FakeMicVAD.instances.push(vad);
      return vad;
    }
    start = async () => {
      this.stream = await this.options.getStream();
      this.listening = true;
    };
    pause = async () => {
      this.listening = false;
      await this.options.pauseStream(this.stream);
    };
    destroy = async () => {
      if (this.listening) await this.pause();
    };
  }
  return { FakeMicVAD };
});

vi.mock("../src/tts/piper-synthesizer", async () => ({
  TTSLogic: (await import("./helpers/fake-tts-logic")).FakeTTSLogic,
}));
vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));
vi.mock("@ricky0123/vad-web", () => ({
  getDefaultRealTimeVADOptions: () => ({}),
  MicVAD: detector.FakeMicVAD,
}));
vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} } }));

import { useSpeechToSpeech } from "../src/consumer/react/use-speech-to-speech";
import { resetSpeechRuntime, speechRuntime } from "../src/consumer/runtime";
import type {
  SpeechToSpeechHandlers,
  SpeechToSpeechInitConfig,
} from "../src/consumer/types";
import { internalSpeechState } from "../src/internal/speech-state";

// No `mode`: the voice detector is the default.
const config = {
  stt: {},
  tts: { voiceId: "a-voice", enableWasmCache: false },
} as SpeechToSpeechInitConfig;

class FakeTrack extends EventTarget {
  readyState: "live" | "ended" = "live";
  stop() {
    this.readyState = "ended";
  }
  clone() {
    const copy = new FakeTrack();
    mic.tracks.push(copy);
    return copy;
  }
}

const mic = {
  tracks: [] as FakeTrack[],
  error: null as Error | null,
  /** When set, the request waits for it: the browser's permission prompt. */
  prompt: null as Promise<void> | null,
};
const openTracks = () =>
  mic.tracks.filter((track) => track.readyState === "live").length;

function denied(): Error {
  const error = new Error("Permission denied");
  error.name = "NotAllowedError";
  return error;
}

const lastDetector = () => detector.FakeMicVAD.instances.at(-1)!;

beforeEach(() => {
  mic.tracks = [];
  mic.error = null;
  mic.prompt = null;
  detector.FakeMicVAD.instances = [];
  detector.FakeMicVAD.failNextNew = false;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => {
        await mic.prompt;
        if (mic.error) throw mic.error;
        const track = new FakeTrack();
        mic.tracks.push(track);
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    },
  });
  FakeTTSLogic.reset();
  installFakeSpeechRecognition();
  resetSpeechRuntime();
});

afterEach(() => {
  vi.useRealTimers();
  resetSpeechRuntime();
  internalSpeechState.setSpeaking(false);
  Reflect.deleteProperty(navigator, "mediaDevices");
});

/** Lets the detector's own promises (closing the microphone) finish. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

async function inConversation(handlers: SpeechToSpeechHandlers = {}) {
  const hook = renderHook(() => useSpeechToSpeech(handlers));
  await act(() => hook.current.initialize(config));
  await act(() => hook.current.startConversation());
  return hook;
}

async function listening(handlers: SpeechToSpeechHandlers = {}) {
  const hook = await inConversation(handlers);
  await act(async () => {
    expect(await hook.current.startTranscription()).toBe(true);
  });
  return hook;
}

describe("useSpeechToSpeech with the voice detector", () => {
  it("opens the microphone at startTranscription(), not before", async () => {
    const hook = await inConversation();
    expect(hook.current.conversationActive).toBe(true);
    expect(hook.current.transcriptionActive).toBe(false);
    expect(openTracks()).toBe(0);

    await act(async () => {
      await hook.current.startTranscription();
    });

    expect(hook.current.transcriptionActive).toBe(true);
    expect(hook.current.agentState).toBe("listening");
    expect(openTracks()).toBeGreaterThan(0);
    hook.unmount();
  });

  it("delivers a turn the detector opened and closed", async () => {
    vi.useFakeTimers();
    const onFinalTranscript = vi.fn();
    const onSpeakingChange = vi.fn();
    const hook = await listening({ onFinalTranscript, onSpeakingChange });

    act(() => {
      FakeSpeechRecognition.last.emitStart();
      lastDetector().options.onSpeechStart();
      lastDetector().options.onSpeechRealStart();
      FakeSpeechRecognition.last.emitResults([
        { text: "good morning", final: false },
      ]);
    });
    expect(hook.current.interimTranscript).toBe("good morning");
    expect(onSpeakingChange).toHaveBeenLastCalledWith(true);

    act(() => {
      FakeSpeechRecognition.last.emitResults([
        { text: "good morning", final: true },
      ]);
      lastDetector().options.onSpeechEnd();
    });
    await act(async () => {
      FakeSpeechRecognition.settle();
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(onFinalTranscript.mock.calls).toEqual([["good morning"]]);
    expect(onSpeakingChange).toHaveBeenLastCalledWith(false);
    // Still listening for the next turn.
    expect(hook.current.transcriptionActive).toBe(true);
    hook.unmount();
  });

  it("shows nothing listening when the microphone is refused, and can try again", async () => {
    const onError = vi.fn();
    const hook = await inConversation({ onError });
    mic.error = denied();

    await act(async () => {
      expect(await hook.current.startTranscription()).toBe(false);
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "not-allowed" }),
    );
    expect(hook.current.transcriptionActive).toBe(false);
    expect(hook.current.conversationActive).toBe(true);

    mic.error = null;
    await act(async () => {
      expect(await hook.current.startTranscription()).toBe(true);
    });
    expect(hook.current.transcriptionActive).toBe(true);
    hook.unmount();
  });

  it.each(["stopConversation", "destroy"] as const)(
    "%s() closes the microphone and shows nothing running",
    async (end) => {
      const hook = await listening();

      act(() => hook.current[end]());
      await settle();
      // The recogniser has its own copy of the track until it has closed.
      act(() => FakeSpeechRecognition.settle());

      expect(hook.current.conversationActive).toBe(false);
      expect(hook.current.transcriptionActive).toBe(false);
      expect(hook.current.agentState).toBe("idle");
      expect(openTracks()).toBe(0);
      hook.unmount();
    },
  );

  it.each(["stopConversation", "destroy", "unmount"] as const)(
    "%s during the permission prompt leaves no microphone open",
    async (end) => {
      const onError = vi.fn();
      const hook = await inConversation({ onError });
      let allow = () => {};
      mic.prompt = new Promise<void>((resolve) => (allow = resolve));

      let starting!: Promise<boolean>;
      act(() => {
        starting = hook.current.startTranscription();
      });
      await settle();
      if (end === "unmount") hook.unmount();
      else act(() => hook.current[end]());
      await act(async () => {
        allow();
        expect(await starting).toBe(false);
      });
      await settle();

      expect(mic.tracks).toHaveLength(1); // it was opened, and closed again
      expect(openTracks()).toBe(0);
      expect(hook.current.transcriptionActive).toBe(false);
      expect(onError).not.toHaveBeenCalled();
      if (end !== "unmount") hook.unmount();
    },
  );

  it("a second initialize() closes the first microphone, and the hook works again", async () => {
    const hook = await listening();
    const recognition = FakeSpeechRecognition.last;

    await act(() => hook.current.initialize(config));
    await settle();
    expect(recognition.stopping).toBe(true);
    act(() => FakeSpeechRecognition.settle());
    expect(openTracks()).toBe(0);
    expect(hook.current.transcriptionActive).toBe(false);

    await act(() => hook.current.startConversation());
    await act(async () => {
      expect(await hook.current.startTranscription()).toBe(true);
    });
    expect(hook.current.transcriptionActive).toBe(true);
    hook.unmount();
  });

  it("is not ready when the detector's model cannot be loaded, and can try again", async () => {
    const hook = renderHook(() => useSpeechToSpeech());
    detector.FakeMicVAD.failNextNew = true;

    await act(async () => {
      await expect(hook.current.initialize(config)).rejects.toThrow(
        "model could not be loaded",
      );
    });
    expect(hook.current.ready).toBe(false);
    expect(hook.current.initializing).toBe(false);

    await act(() => hook.current.initialize(config));
    expect(hook.current.ready).toBe(true);
    hook.unmount();
  });

  it("closes the microphone when its component goes away", async () => {
    const hook = await listening();

    hook.unmount();
    await settle();

    expect(openTracks()).toBe(0);
    expect(speechRuntime.stt).toBeNull();
  });
});
