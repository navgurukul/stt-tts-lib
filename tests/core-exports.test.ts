import { beforeEach, describe, expect, it, vi } from "vitest";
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

import * as core from "../src/core";
import * as root from "../src/index";

/** What an app without React needs in order to listen, speak and converse. */
const CONTROLS = [
  "createSpeechToTextControls",
  "createTextToSpeechControls",
  "createSpeechToSpeechControls",
  "createSharedAudioPlayer",
] as const;

beforeEach(() => {
  installFakeSpeechRecognition();
});

describe("speech-to-speech/core, the entry for apps without React", () => {
  it.each(CONTROLS)("exports %s", (name) => {
    expect(typeof (core as Record<string, unknown>)[name]).toBe("function");
  });

  it("can listen from start to final transcript with nothing but its own exports", () => {
    const api = core as unknown as {
      initializeSpeechToText(config: { language: string }): void;
      createSpeechToTextControls(handlers: {
        onFinalTranscript(text: string): void;
      }): {
        startTranscription(): void;
        stopTranscription(): string;
        destroyTranscription(): void;
      };
    };
    const finals: string[] = [];
    api.initializeSpeechToText({ language: "hi-IN" });
    const stt = api.createSpeechToTextControls({
      onFinalTranscript: (text) => finals.push(text),
    });

    stt.startTranscription();
    const recognition = FakeSpeechRecognition.last;
    expect(recognition.lang).toBe("hi-IN");
    recognition.emitStart();
    recognition.emitResults([{ text: "namaste", final: true }]);

    expect(stt.stopTranscription()).toBe("namaste");
    expect(finals).toEqual(["namaste"]);
    stt.destroyTranscription();
  });
});

describe("speech-to-speech, the main entry", () => {
  it.each(CONTROLS)("exports %s as well", (name) => {
    expect(typeof (root as Record<string, unknown>)[name]).toBe("function");
  });
});
