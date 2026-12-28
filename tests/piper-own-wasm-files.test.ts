// In a file of its own because it replaces ensureWasmCached for the whole file,
// and the tests in piper-initialize.test.ts need the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {
    static _instance: unknown = null;
    static WASM_LOCATIONS = { onnxWasm: "cdn/ort/", piperData: "cdn/p.data", piperWasm: "cdn/p.wasm" };
    waitReady = Promise.resolve();
    constructor(options: Record<string, unknown>) {
      opened.push(options);
    }
    async predict() {
      return new Blob([]);
    }
  },
  HF_BASE: "https://voices.test",
  WASM_BASE: "https://wasm.test/piper",
  PATH_MAP: { amy: "en/amy.onnx" },
}));

const ensureWasmCached = vi.hoisted(() => vi.fn());
vi.mock("../src/tts/wasm-cache", async (original) => ({
  ...(await original<typeof import("../src/tts/wasm-cache")>()),
  ensureWasmCached,
}));

vi.mock("../src/tts/voice-store", async (original) => ({
  ...(await original<typeof import("../src/tts/voice-store")>()),
  ensureVoiceStored: async () => true,
}));

import { setSpeechLogLevel } from "../src/internal/logger";
import { TTSLogic } from "../src/tts/piper-synthesizer";

beforeEach(() => {
  setSpeechLogLevel("silent");
  opened.length = 0;
  ensureWasmCached.mockReset().mockResolvedValue({ piperData: "blob:data", piperWasm: "blob:wasm" });
  // No test here may reach the network.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("file")));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TTSLogic.initialize and the app's own WASM files", () => {
  const pathsUsed = async (options: Record<string, unknown>) => {
    await new TTSLogic({ voiceId: "amy", warmUp: false, useSharedAudioPlayer: false, ...options }).initialize();
    return opened[0].wasmPaths;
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
    const wasmPaths = { onnxWasm: "/ort/", piperData: "/piper.data", piperWasm: "/piper.wasm" };
    expect(await pathsUsed({ wasmPaths })).toEqual(wasmPaths);
    expect(ensureWasmCached).not.toHaveBeenCalled();
  });
});
