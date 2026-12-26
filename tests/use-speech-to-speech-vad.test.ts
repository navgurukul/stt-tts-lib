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
    /** When set, loading the model waits for it. */
    static hold: Promise<void> | null = null;
    destroyed = false;
    listening = false;
    stream: unknown = null;
    constructor(readonly options: any) {}
    static async new(options: any) {
      await FakeMicVAD.hold;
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
      this.destroyed = true;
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
  detector.FakeMicVAD.hold = null;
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

describe("useSpeechToSpeech, torn down while initialize() is loading", () => {
  function gate() {
    let open!: () => void;
    const closed = new Promise<void>((resolve) => (open = resolve));
    return { closed, open };
  }
  const recognisers = () => FakeSpeechRecognition.instances.length;

  /** Starts `initialize()` and stops it while that part is loading. */
  async function loading(part: "voice" | "detector") {
    const { closed, open } = gate();
    if (part === "voice") FakeTTSLogic.holdInitialize = closed;
    else detector.FakeMicVAD.hold = closed;
    const hook = renderHook(() => useSpeechToSpeech());
    let initialized!: Promise<void>;
    act(() => {
      initialized = hook.current.initialize(config);
    });
    await settle();
    expect(hook.current.initializing).toBe(true);
    return { hook, initialized, open };
  }

  it.each(["voice", "detector"] as const)(
    "destroy() while the %s loads: not ready, and nothing is left behind",
    async (part) => {
      const { hook, initialized, open } = await loading(part);
      const before = recognisers();

      act(() => hook.current.destroy());
      expect(hook.current.initializing).toBe(false);
      await act(async () => {
        open();
        await initialized;
      });
      await settle();

      expect(hook.current.ready).toBe(false);
      expect(hook.current.initializing).toBe(false);
      expect(recognisers()).toBe(before);
      expect(speechRuntime.stt).toBeNull();
      expect(speechRuntime.vad).toBeNull();
      expect(detector.FakeMicVAD.instances.every((d) => d.destroyed)).toBe(true);
      await expect(hook.current.startConversation()).rejects.toThrow("not ready");
      hook.unmount();
    },
  );

  it.each(["voice", "detector"] as const)(
    "unmounting while the %s loads leaves nothing behind",
    async (part) => {
      const { hook, initialized, open } = await loading(part);

      hook.unmount();
      await act(async () => {
        open();
        await initialized;
      });
      await settle();

      expect(speechRuntime.stt).toBeNull();
      expect(speechRuntime.vad).toBeNull();
      expect(detector.FakeMicVAD.instances.every((d) => d.destroyed)).toBe(true);
    },
  );

  it.each(["voice", "detector"] as const)(
    "destroy() and a new initialize() while the %s loads: only the new one counts",
    async (part) => {
      const { hook, initialized, open } = await loading(part);
      act(() => hook.current.destroy());

      // The new one finishes first.
      FakeTTSLogic.holdInitialize = null;
      detector.FakeMicVAD.hold = null;
      await act(() => hook.current.initialize(config));
      expect(hook.current.ready).toBe(true);
      const current = { stt: speechRuntime.stt, vad: speechRuntime.vad };
      const kept = lastDetector();

      await act(async () => {
        open();
        await initialized;
      });
      await settle();

      expect(hook.current.ready).toBe(true);
      expect(speechRuntime.stt).toBe(current.stt);
      expect(speechRuntime.vad).toBe(current.vad);
      expect(kept.destroyed).toBe(false);
      expect(
        detector.FakeMicVAD.instances.filter((d) => !d.destroyed),
      ).toEqual([kept]);
      await act(() => hook.current.startConversation());
      await act(async () => {
        expect(await hook.current.startTranscription()).toBe(true);
      });
      hook.unmount();
    },
  );

  it("a load that fails after destroy() is not reported", async () => {
    const { hook, initialized, open } = await loading("detector");
    detector.FakeMicVAD.failNextNew = true;

    act(() => hook.current.destroy());
    await act(async () => {
      open();
      await expect(initialized).resolves.toBeUndefined();
    });

    expect(hook.current.ready).toBe(false);
    hook.unmount();
  });
});
