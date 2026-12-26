import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The voices whose model a session really loaded, in order. */
const loaded = vi.hoisted(() => ({ models: [] as string[] }));

vi.mock("@realtimex/piper-tts-web", () => {
  class TtsSession {
    static _instance: TtsSession | null = null;
    voiceId!: string;
    waitReady!: Promise<void>;
    constructor(options: { voiceId: string }) {
      // As the real package does: a second session on the same page is the
      // first one with only its voice id overwritten. No model is loaded.
      if (TtsSession._instance) {
        TtsSession._instance.voiceId = options.voiceId ?? TtsSession._instance.voiceId;
        return TtsSession._instance;
      }
      this.voiceId = options.voiceId;
      loaded.models.push(options.voiceId);
      this.waitReady = Promise.resolve();
      TtsSession._instance = this;
    }
    async predict() {
      return new Blob([]);
    }
  }
  return {
    TtsSession,
    HF_BASE: "https://voices.test",
    WASM_BASE: "https://wasm.test/piper",
    PATH_MAP: { amy: "en/amy.onnx", bea: "en/bea.onnx" },
  };
});

vi.mock("../src/tts/voice-store", async (original) => ({
  ...(await original<typeof import("../src/tts/voice-store")>()),
  ensureVoiceStored: vi.fn(async () => true),
  removeStoredVoice: vi.fn(async () => {}),
}));

import { TtsSession } from "@realtimex/piper-tts-web";
import { setSpeechLogLevel } from "../src/internal/logger";
import { TTSLogic } from "../src/tts/piper-synthesizer";

const wasmPaths = { onnxWasm: "/ort/", piperData: "/piper.data", piperWasm: "/piper.wasm" };
const tts = (voiceId: string) =>
  new TTSLogic({ voiceId, wasmPaths, warmUp: false, useSharedAudioPlayer: false });

beforeEach(() => {
  setSpeechLogLevel("silent");
  loaded.models = [];
  (TtsSession as unknown as { _instance: unknown })._instance = null;
  vi.stubGlobal("fetch", vi.fn(async () => new Response("file")));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TTSLogic.initialize with another voice than the page already has", () => {
  it("loads the new voice's model", async () => {
    await tts("amy").initialize();
    await tts("bea").initialize();

    // Before the fix only "amy" was ever loaded: the second voice spoke
    // with the first one's model.
    expect(loaded.models).toEqual(["amy", "bea"]);
  });

  it("does not load the same voice twice", async () => {
    await tts("amy").initialize();
    await tts("amy").initialize();

    expect(loaded.models).toEqual(["amy"]);
  });

  it("can go back to the first voice", async () => {
    await tts("amy").initialize();
    await tts("bea").initialize();
    await tts("amy").initialize();

    expect(loaded.models).toEqual(["amy", "bea", "amy"]);
  });
});
