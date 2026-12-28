import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ensureWasmCached = vi.hoisted(() => vi.fn(async () => ({ piperData: "", piperWasm: "" })));
vi.mock("../src/tts/wasm-cache", () => ({ ensureWasmCached }));
vi.mock("../src/tts/piper-synthesizer", () => ({
  TTSLogic: class {
    async initialize() {}
    async dispose() {}
  },
}));

import { initializeTextToSpeech, prefetchTextToSpeechAssets } from "../src/consumer/text-to-speech";

const fetchMock = vi.fn(async (_url: string) => new Response("bytes"));

beforeEach(() => {
  ensureWasmCached.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

it("pre-fetches the default phonemizer when the app serves only ONNX Runtime", async () => {
  await prefetchTextToSpeechAssets({ wasmPaths: { onnxWasm: "/ort/" } });
  expect(ensureWasmCached).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("pre-fetches the app's own phonemizer files, and not the default ones", async () => {
  await prefetchTextToSpeechAssets({ wasmPaths: { piperData: "/p.data", piperWasm: "/p.wasm" } });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/p.data", "/p.wasm"]);
  expect(ensureWasmCached).not.toHaveBeenCalled();
});

// NavGurukul's voice, the default, uses none of the Piper package's files.
const onlyOnnx = { wasmPaths: { onnxWasm: "/ort/" } };

it("starts the default voice without the phonemizer when the app serves only ONNX Runtime", async () => {
  await initializeTextToSpeech(onlyOnnx);
  expect(ensureWasmCached).not.toHaveBeenCalled();
});

it("starts a Piper voice with the default phonemizer when the app serves only ONNX Runtime", async () => {
  await initializeTextToSpeech({ ...onlyOnnx, voiceId: "en_US-hfc_female-medium" });
  expect(ensureWasmCached).toHaveBeenCalledTimes(1);
});
