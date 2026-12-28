import { beforeEach, describe, expect, it, vi } from "vitest";

const events: string[] = [];
const sessions = vi.hoisted(() => ({
  failures: [] as Array<Error | null>,
  options: [] as Array<Record<string, unknown>>,
}));
const store = vi.hoisted(() => ({
  ensureVoiceStored: vi.fn(),
  removeStoredVoice: vi.fn(),
}));

vi.mock("@realtimex/piper-tts-web", () => {
  class TtsSession {
    static _instance: TtsSession | null = null;
    static WASM_LOCATIONS = { onnxWasm: "cdn/ort/", piperData: "cdn/p.data", piperWasm: "cdn/p.wasm" };
    waitReady: Promise<void>;
    constructor(options: Record<string, unknown>) {
      sessions.options.push(options);
      const failure = sessions.failures.shift() ?? null;
      this.waitReady = failure ? Promise.reject(failure) : Promise.resolve();
      this.waitReady.catch(() => {});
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
    PATH_MAP: { amy: "en/amy.onnx", bea: "en/bea.onnx", cal: "en/cal.onnx", dee: "en/dee.onnx" },
  };
});

const ensureWasmCached = vi.hoisted(() => vi.fn());
vi.mock("../src/tts/wasm-cache", async (original) => ({
  ...(await original<typeof import("../src/tts/wasm-cache")>()),
  ensureWasmCached,
}));

vi.mock("../src/tts/voice-store", async (original) => ({
  ...(await original<typeof import("../src/tts/voice-store")>()),
  ensureVoiceStored: store.ensureVoiceStored,
  removeStoredVoice: store.removeStoredVoice,
}));

import { setSpeechLogLevel } from "../src/internal/logger";
import { TTSLogic } from "../src/tts/piper-synthesizer";

const wasmPaths = { onnxWasm: "/ort/", piperData: "/piper.data", piperWasm: "/piper.wasm" };
const tts = (voiceId: string, extra: Record<string, unknown> = {}) =>
  new TTSLogic({ voiceId, wasmPaths, warmUp: false, useSharedAudioPlayer: false, ...extra });
const NO_GRAPH = new Error(
  "TTS Session initialization failed: Error: Can't create a session. ERROR_CODE: 2, ERROR_MESSAGE: No graph was found in the protobuf.",
);

beforeEach(() => {
  setSpeechLogLevel("silent");
  events.length = 0;
  sessions.failures = [];
  sessions.options = [];
  ensureWasmCached.mockReset().mockResolvedValue({ piperData: "blob:data", piperWasm: "blob:wasm" });
  store.ensureVoiceStored.mockReset().mockImplementation(async () => {
    events.push("stored");
    return true;
  });
  store.removeStoredVoice.mockReset().mockImplementation(async () => {
    events.push("removed");
  });
});

describe("TTSLogic.initialize and the stored voice", () => {
  it("opens the session only once the voice is stored", async () => {
    let finish!: (stored: boolean) => void;
    store.ensureVoiceStored.mockImplementation(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const logic = tts("amy");
    const starting = logic.initialize();
    await new Promise((r) => setTimeout(r, 20));
    // The regression: the session used to open while the model was still being saved.
    expect(sessions.options).toHaveLength(0);
    finish(true);
    await starting;
    expect(sessions.options).toHaveLength(1);
    expect(logic.isReady()).toBe(true);
    expect(store.ensureVoiceStored.mock.calls[0][0]).toEqual({
      modelUrl: "https://voices.test/en/amy.onnx",
      configUrl: "https://voices.test/en/amy.onnx.json",
    });
  });

  it("reports download progress from the store", async () => {
    const seen: unknown[] = [];
    store.ensureVoiceStored.mockImplementation(async (_files, report) => {
      report(50, 200);
      return true;
    });
    await tts("amy", { onDownloadProgress: (p: unknown) => seen.push(p) }).initialize();
    expect(seen).toEqual([{ loaded: 50, total: 200, percent: 25 }]);
    expect(sessions.options[0].progress).toBeUndefined();
  });

  it("lets the session download the voice, with progress, where the browser cannot store it", async () => {
    store.ensureVoiceStored.mockResolvedValue(false);
    const seen: unknown[] = [];
    await tts("amy", { onDownloadProgress: (p: unknown) => seen.push(p) }).initialize();
    (sessions.options[0].progress as (p: unknown) => void)({ loaded: 10, total: 40 });
    expect(seen).toEqual([{ loaded: 10, total: 40, percent: 25 }]);
  });

  it("downloads the voice again, once, when the stored copy will not load", async () => {
    sessions.failures = [NO_GRAPH];
    const logic = tts("bea");
    await logic.initialize();
    expect(events).toEqual(["stored", "removed", "stored"]);
    expect(sessions.options).toHaveLength(2);
    expect(logic.isReady()).toBe(true);
  });

  it("gives up with the error when the second copy will not load either, and does not download a third", async () => {
    sessions.failures = [NO_GRAPH, NO_GRAPH, NO_GRAPH];
    const logic = tts("cal");
    await expect(logic.initialize()).rejects.toThrow(/No graph was found/);
    expect(events).toEqual(["stored", "removed", "stored"]);
    // A later attempt on the same page: no further download of that voice.
    await expect(logic.initialize()).rejects.toThrow(/No graph was found/);
    expect(store.removeStoredVoice).toHaveBeenCalledTimes(1);
  });

  it("does not touch the stored voice for an error that is not about it", async () => {
    sessions.failures = [new Error("no available backend found")];
    await expect(tts("dee").initialize()).rejects.toThrow(/no available backend/);
    expect(store.removeStoredVoice).not.toHaveBeenCalled();
  });

  it("fails with the download's own reason", async () => {
    store.ensureVoiceStored.mockRejectedValue(new Error("Could not download the voice model: the server answered 429"));
    await expect(tts("amy").initialize()).rejects.toThrow(/server answered 429/);
    expect(sessions.options).toHaveLength(0);
  });
});

describe("TTSLogic.initialize and the app's own WASM files", () => {
  const pathsUsed = async (extra: Record<string, unknown>) => {
    await tts("amy", extra).initialize();
    return sessions.options[0].wasmPaths;
  };

  it("takes only ONNX Runtime from the app, and the phonemizer from the browser's cache", async () => {
    expect(await pathsUsed({ wasmPaths: { onnxWasm: "/ort/" } })).toEqual({
      onnxWasm: "/ort/",
      piperData: "blob:data",
      piperWasm: "blob:wasm",
    });
  });

  it("takes the phonemizer from the CDN when the cache is off", async () => {
    expect(await pathsUsed({ wasmPaths: { onnxWasm: "/ort/" }, enableWasmCache: false })).toEqual({
      onnxWasm: "/ort/",
      piperData: "cdn/p.data",
      piperWasm: "cdn/p.wasm",
    });
    expect(ensureWasmCached).not.toHaveBeenCalled();
  });

  it("uses all three of the app's files as given, and downloads no others", async () => {
    expect(await pathsUsed({})).toEqual(wasmPaths);
    expect(ensureWasmCached).not.toHaveBeenCalled();
  });
});
