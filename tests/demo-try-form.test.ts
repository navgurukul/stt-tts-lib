import { describe, expect, it } from "vitest";
import {
  DEMO_STOP_WORD_ENGINE_URL,
  DEMO_STOP_WORD_MODEL_URLS,
  defaultTryForm,
  describeStopWordModel,
  describeTryForm,
  toSpeechToSpeechInitConfig,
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
      "listen ahead: library default, shared microphone: library default, echo guard: library default, stop-word model: off",
    );
    expect(
      describeTryForm({
        listenAhead: "always",
        sharedMicrophone: "off",
        echoGuard: "on",
      }),
    ).toBe(
      "listen ahead: always, shared microphone: off, echo guard: on, stop-word model: off",
    );
    expect(
      describeTryForm({ ...defaultTryForm, stopWordModel: "listen" }),
    ).toMatch(/stop-word model: listening only \(English\), also in a quiet moment: off$/);
    expect(describeTryForm({ ...defaultTryForm, stopWordModel: "on" })).toMatch(
      /stop-word model: on \(English\), also in a quiet moment: off$/,
    );
  });

  it("leaves the stop-word model out unless it is turned on", () => {
    for (const config of [
      toSpeechToSpeechInitConfig(form()),
      toSpeechToSpeechInitConfig(form(defaultTryForm)),
      toSpeechToSpeechInitConfig(
        form({ ...defaultTryForm, stopWordModel: "off", stopWordModelUrl: "/m.tzf.gz" }),
      ),
    ]) {
      expect("stopWordModel" in config).toBe(false);
    }
  });

  it("turns the stop-word model on, with the demo's address unless another is typed", () => {
    const on = toSpeechToSpeechInitConfig(
      form({ ...defaultTryForm, stopWordModel: "on" }),
    );
    expect(on.stopWordModel).toEqual({ modelUrl: DEMO_STOP_WORD_MODEL_URLS.en, engineUrl: DEMO_STOP_WORD_ENGINE_URL });

    const own = toSpeechToSpeechInitConfig(
      form({
        ...defaultTryForm,
        stopWordModel: "on",
        stopWordModelUrl: "  /models/small.tzf.gz ",
      }),
    );
    expect(own.stopWordModel).toEqual({ modelUrl: "/models/small.tzf.gz", engineUrl: DEMO_STOP_WORD_ENGINE_URL });
  });

  it("the Hindi words bring the Hindi model and its language", () => {
    const hindi = toSpeechToSpeechInitConfig(
      form({ ...defaultTryForm, stopWordModel: "on", stopWordLanguage: "hi" }),
    );
    expect(hindi.stopWordModel).toEqual({
      modelUrl: DEMO_STOP_WORD_MODEL_URLS.hi,
      engineUrl: DEMO_STOP_WORD_ENGINE_URL,
      language: "hi",
    });
  });

  it("listening only: the model is on and told not to act", () => {
    const listen = toSpeechToSpeechInitConfig(
      form({ ...defaultTryForm, stopWordModel: "listen" }),
    );
    expect(listen.stopWordModel).toEqual({
      modelUrl: DEMO_STOP_WORD_MODEL_URLS.en, engineUrl: DEMO_STOP_WORD_ENGINE_URL,
      act: false,
    });
  });

  it("says in one line what the stop-word model last reported", () => {
    expect(describeStopWordModel({ type: "state", state: "loading" })).toMatch(
      /downloading or starting/,
    );
    expect(
      describeStopWordModel({ type: "state", state: "ready", ms: 700 }),
    ).toBe("ready, loaded in 700 ms");
    expect(
      describeStopWordModel({ type: "state", state: "failed", message: "404" }),
    ).toBe("not available: 404");
    expect(
      describeStopWordModel({
        type: "heard",
        words: ["stop"],
        stopWord: "stop",
        ms: 150,
        soundMs: 400,
        quietBeforeMs: null,
        acted: true,
        asTurn: false,
        why: "the voice detector had paused the reply for this sound",
      }),
    ).toBe("ready. Last sound: “stop”, checked in 150 ms, the reply was stopped");
    expect(
      describeStopWordModel({
        type: "heard",
        words: [],
        stopWord: null,
        ms: 120,
        soundMs: 300,
        quietBeforeMs: null,
        acted: false,
        asTurn: false,
        why: "no word in the sound",
      }),
    ).toBe("ready. Last sound: no word, checked in 120 ms, not acted on (no word in the sound)");
    expect(
      describeStopWordModel({
        type: "heard",
        words: ["no"],
        stopWord: "no",
        ms: 130,
        soundMs: 300,
        quietBeforeMs: null,
        acted: false,
        asTurn: true,
        why: "no reply was in progress: it is the user's turn, unless the recogniser has words for it",
      }),
    ).toMatch(/^ready\. Last sound: “no”, checked in 130 ms, taken \(no reply was in progress/);
  });

  it("the quiet-moment switch goes into the model's settings only when ticked", () => {
    const on = toSpeechToSpeechInitConfig(
      form({ ...defaultTryForm, stopWordModel: "on", stopWordQuietMoment: true }),
    );
    expect(on.stopWordModel).toEqual({
      modelUrl: DEMO_STOP_WORD_MODEL_URLS.en, engineUrl: DEMO_STOP_WORD_ENGINE_URL,
      quietMoment: true,
    });
    const off = toSpeechToSpeechInitConfig(
      form({ ...defaultTryForm, stopWordModel: "off", stopWordQuietMoment: true }),
    );
    expect("stopWordModel" in off).toBe(false);
    expect(
      describeTryForm({ ...defaultTryForm, stopWordModel: "on", stopWordQuietMoment: true }),
    ).toMatch(/stop-word model: on \(English\), also in a quiet moment: on/);
  });
});
