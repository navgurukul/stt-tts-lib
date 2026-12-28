import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ensureWasmCached = vi.hoisted(() => vi.fn(async () => ({ piperData: "", piperWasm: "" })));
vi.mock("../src/tts/wasm-cache", () => ({ ensureWasmCached }));
vi.mock("../src/tts/piper-synthesizer", () => ({ TTSLogic: class {} }));

import { prefetchTextToSpeechAssets } from "../src/consumer/text-to-speech";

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
