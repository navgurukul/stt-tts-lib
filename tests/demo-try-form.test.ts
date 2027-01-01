import { describe, expect, it } from "vitest";
import {
  defaultTryForm,
  describeTryForm,
  toSpeechToSpeechInitConfig,
  tryFormForMode,
  type StsInitForm,
} from "../sample-consumer/lib/stsForm";

/**
 * The demo lets a person try each behaviour on and off. These check that a
 * choice in the panel is the option the library is started with, and that
 * "library default" sets nothing at all.
 */
function form(tryOut?: StsInitForm["tryOut"]): StsInitForm {
  return {
    voiceId: "en_US-hfc_female-medium",
    apiEndpoint: "/nvidia/v1/chat/completions",
    apiKey: "",
    model: "some-model",
    sttMode: "vad",
    heuristics: {
      shortFillerWords: true,
      longFillerWords: true,
      shortFillerDelayMs: 5000,
      longFillerDelayMs: 10000,
      fillerRequestTimeoutMs: 15000,
      languageHint: "English",
    },
    wasm: { enableWasmCache: true, wasmBaseUrl: "", onnxWasmUrl: "" },
    ...(tryOut ? { tryOut } : {}),
  };
}

describe("demo: try it on and off", () => {
  it("sets nothing when every choice is the library default", () => {
    for (const config of [
      toSpeechToSpeechInitConfig(form()),
      toSpeechToSpeechInitConfig(form(defaultTryForm)),
    ]) {
      expect("listenAhead" in config.stt).toBe(false);
      expect("sharedMicrophone" in config.stt).toBe(false);
      expect("echoGuard" in config).toBe(false);
    }
  });

  it("passes on, off and always as the library's own values", () => {
    const on = toSpeechToSpeechInitConfig(
      form({ listenAhead: "on", sharedMicrophone: "on", echoGuard: "on" }),
    );
    expect(on.stt.listenAhead).toBe(true);
    expect(on.stt.sharedMicrophone).toBe(true);
    expect(on.echoGuard).toBe(true);

    const off = toSpeechToSpeechInitConfig(
      form({ listenAhead: "off", sharedMicrophone: "off", echoGuard: "off" }),
    );
    expect(off.stt.listenAhead).toBe(false);
    expect(off.stt.sharedMicrophone).toBe(false);
    expect(off.echoGuard).toBe(false);

    const always = toSpeechToSpeechInitConfig(
      form({ ...defaultTryForm, listenAhead: "always" }),
    );
    expect(always.stt.listenAhead).toBe("always");
    expect("sharedMicrophone" in always.stt).toBe(false);
  });

  it("changes one behaviour without touching the others", () => {
    const config = toSpeechToSpeechInitConfig(
      form({ ...defaultTryForm, echoGuard: "off" }),
    );
    expect(config.echoGuard).toBe(false);
    expect("listenAhead" in config.stt).toBe(false);
    expect(config.bargeIn).toBe(true);
    expect(config.stt.vad).toEqual({ minSpeechMs: 200, minSilenceMs: 1500 });
  });

  it("says in one line what a conversation was started with", () => {
    expect(describeTryForm(undefined)).toBe(
      "listen ahead: library default, shared microphone: library default, echo guard: library default, voice made in a worker: library default",
    );
    expect(
      describeTryForm({
        listenAhead: "always",
        sharedMicrophone: "off",
        echoGuard: "on",
        speechWorker: "on",
      }),
    ).toBe(
      "listen ahead: always, shared microphone: off, echo guard: on, voice made in a worker: on",
    );
  });

  it("makes the voice in a worker only when the form says on", () => {
    const makeSpeechWorker = () => ({}) as Worker;
    const on = toSpeechToSpeechInitConfig(
      form({ ...defaultTryForm, speechWorker: "on" }),
      makeSpeechWorker,
    );
    expect(on.tts.synthesisWorker).toBe(makeSpeechWorker);
    for (const choice of ["default", "off"] as const) {
      const config = toSpeechToSpeechInitConfig(
        form({ ...defaultTryForm, speechWorker: choice }),
        makeSpeechWorker,
      );
      expect("synthesisWorker" in config.tts).toBe(false);
    }
  });

  it("keeps the worker choice in manual mode, and only that one", () => {
    const chosen = {
      listenAhead: "always",
      sharedMicrophone: "off",
      echoGuard: "off",
      speechWorker: "on",
    } as const;
    expect(tryFormForMode(chosen, "vad")).toEqual(chosen);
    const manual = tryFormForMode(chosen, "manual");
    expect(manual).toEqual({ ...defaultTryForm, speechWorker: "on" });

    const makeSpeechWorker = () => ({}) as Worker;
    const config = toSpeechToSpeechInitConfig(
      { ...form(manual), sttMode: "manual" },
      makeSpeechWorker,
    );
    expect(config.tts.synthesisWorker).toBe(makeSpeechWorker);
    expect("listenAhead" in config.stt).toBe(false);
    expect(describeTryForm(manual, "manual")).toBe(
      "voice made in a worker: on",
    );
  });
});
