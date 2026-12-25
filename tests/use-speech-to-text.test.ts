import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeSpeechRecognition,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";
import { act, renderHook } from "./helpers/render-hook";

// STTLogic pulls in the filler manager, which imports Piper. Nothing here
// synthesizes speech, so the real package (WASM, workers) is not needed.
vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));

import { useSpeechToText } from "../src/consumer/react/use-speech-to-text";
import { initializeSpeechToText } from "../src/consumer/speech-to-text";
import { speechRuntime } from "../src/consumer/runtime";

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
  speechRuntime.stt = null;
  speechRuntime.sttInit = null;
});

afterEach(() => {
  speechRuntime.stt = null;
  speechRuntime.sttInit = null;
  vi.useRealTimers();
});

describe("useSpeechToText", () => {
  it("listens with the settings of initializeSpeechToText() when started without any", () => {
    // What the README tells an app to do: settings once at load, then start.
    initializeSpeechToText({ language: "hi-IN" });
    const hook = renderHook(() => useSpeechToText());

    act(() => hook.current.startTranscription());

    expect(FakeSpeechRecognition.last.lang).toBe("hi-IN");
    expect(hook.current.listening).toBe(true);
    hook.unmount();
  });

  it("listens with the defaults when nothing was set", () => {
    const hook = renderHook(() => useSpeechToText());

    act(() => hook.current.startTranscription());

    expect(FakeSpeechRecognition.last.lang).toBe("en-US");
    hook.unmount();
  });

  it("takes settings given to startTranscription()", () => {
    initializeSpeechToText({ language: "hi-IN" });
    const hook = renderHook(() => useSpeechToText());

    act(() => hook.current.startTranscription({ language: "mr-IN" }));

    expect(FakeSpeechRecognition.last.lang).toBe("mr-IN");
    hook.unmount();
  });

  it("closes the recogniser when its component goes away", () => {
    const hook = renderHook(() => useSpeechToText());
    act(() => hook.current.startTranscription());
    const recognition = FakeSpeechRecognition.last;

    hook.unmount();

    expect(recognition.abortCalls).toBe(1);
    expect(speechRuntime.stt).toBeNull();
  });
});
