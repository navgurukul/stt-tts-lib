import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeSpeechRecognition,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";
import { FakeTTSLogic } from "./helpers/fake-tts-logic";
import { act, renderHook } from "./helpers/render-hook";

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
  MicVAD: { new: vi.fn() },
}));
vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} } }));

import { useSpeechToSpeech } from "../src/consumer/react/use-speech-to-speech";
import { resetSpeechRuntime, speechRuntime } from "../src/consumer/runtime";
import type {
  SpeechToSpeechHandlers,
  SpeechToSpeechInitConfig,
} from "../src/consumer/types";
import { internalSpeechState } from "../src/internal/speech-state";

// Manual mode: the app opens and closes the turns, so no voice detector.
const config = {
  stt: { mode: "manual" },
  tts: { voiceId: "a-voice", enableWasmCache: false },
} as SpeechToSpeechInitConfig;

beforeEach(() => {
  FakeTTSLogic.reset();
  installFakeSpeechRecognition();
  resetSpeechRuntime();
});

afterEach(() => {
  resetSpeechRuntime();
  internalSpeechState.setSpeaking(false);
});

/** A conversation that is running, with the recogniser open. */
async function listening(handlers: SpeechToSpeechHandlers = {}) {
  const hook = renderHook(() => useSpeechToSpeech(handlers));
  await act(() => hook.current.initialize(config));
  await act(() => hook.current.startConversation());
  await act(async () => {
    await hook.current.startTranscription();
  });
  return hook;
}

describe("useSpeechToSpeech", () => {
  it("refuses to start or speak before initialize()", async () => {
    const hook = renderHook(() => useSpeechToSpeech());

    await expect(hook.current.startConversation()).rejects.toThrow("not ready");
    await expect(hook.current.speak("hello")).rejects.toThrow("not ready");
    hook.unmount();
  });

  it("shows a running conversation and the words being heard", async () => {
    const onInterimTranscript = vi.fn();
    const hook = await listening({ onInterimTranscript });
    expect(hook.current.ready).toBe(true);
    expect(hook.current.conversationActive).toBe(true);
    expect(hook.current.transcriptionActive).toBe(true);

    act(() => {
      FakeSpeechRecognition.last.emitStart();
      FakeSpeechRecognition.last.emitResults([
        { text: "good morning", final: false },
      ]);
    });

    expect(hook.current.interimTranscript).toBe("good morning");
    expect(onInterimTranscript).toHaveBeenCalledWith("good morning");
    hook.unmount();
  });

  it("shows nothing running after stopConversation()", async () => {
    const hook = await listening();

    act(() => hook.current.stopConversation());

    expect(hook.current.conversationActive).toBe(false);
    expect(hook.current.transcriptionActive).toBe(false);
    expect(hook.current.ready).toBe(true);
    hook.unmount();
  });

  it("shows nothing running after destroy()", async () => {
    const hook = await listening();

    act(() => hook.current.destroy());

    expect(hook.current.ready).toBe(false);
    expect(hook.current.conversationActive).toBe(false);
    expect(hook.current.transcriptionActive).toBe(false);
    hook.unmount();
  });

  it("shows nothing running after a second initialize(), which ends the conversation", async () => {
    const hook = await listening();

    await act(() => hook.current.initialize(config));

    expect(hook.current.ready).toBe(true);
    expect(hook.current.conversationActive).toBe(false);
    expect(hook.current.transcriptionActive).toBe(false);
    hook.unmount();
  });

  it("shows nothing running when a second initialize() fails", async () => {
    const hook = await listening();
    FakeTTSLogic.failNextInitialize = true;

    await act(async () => {
      await expect(hook.current.initialize(config)).rejects.toThrow(
        "voice could not be loaded",
      );
    });

    expect(hook.current.ready).toBe(false);
    expect(hook.current.conversationActive).toBe(false);
    expect(hook.current.transcriptionActive).toBe(false);
    hook.unmount();
  });

  it("closes the recogniser when its component goes away", async () => {
    const hook = await listening();
    const recognition = FakeSpeechRecognition.last;

    hook.unmount();

    expect(recognition.stopping).toBe(true);
    expect(speechRuntime.stt).toBeNull();
  });
});
