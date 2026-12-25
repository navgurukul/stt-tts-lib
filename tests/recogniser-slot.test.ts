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

import { resetSpeechRuntime, speechRuntime } from "../src/consumer/runtime";
import { createSpeechToTextControls } from "../src/consumer/speech-to-text";

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
  resetSpeechRuntime();
});

afterEach(() => {
  resetSpeechRuntime();
  vi.useRealTimers();
});

describe("the page's one recogniser, with two consumers", () => {
  it("a replaced consumer cannot open its recogniser again", () => {
    const first = createSpeechToTextControls();
    const firstRecognition = FakeSpeechRecognition.last;
    first.startTranscription();
    firstRecognition.emitStart();

    const second = createSpeechToTextControls();
    const secondRecognition = FakeSpeechRecognition.last;
    first.startTranscription();
    second.startTranscription();

    expect(firstRecognition.startCalls).toBe(1);
    expect(first.isListening()).toBe(false);
    expect(secondRecognition.startCalls).toBe(1);
    expect(second.isListening()).toBe(true);
  });

  it("a replaced consumer that is destroyed late leaves the new one in place", () => {
    const first = createSpeechToTextControls();
    const second = createSpeechToTextControls();
    second.startTranscription();
    const current = speechRuntime.stt;

    first.destroyTranscription();
    expect(speechRuntime.stt).toBe(current);

    // So the next consumer still closes the second one's recogniser.
    createSpeechToTextControls();
    expect(second.isListening()).toBe(false);
  });

  it("the consumer in place frees the slot when destroyed", () => {
    const only = createSpeechToTextControls();
    only.destroyTranscription();
    expect(speechRuntime.stt).toBeNull();
  });
});
