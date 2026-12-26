import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ortMock = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock("onnxruntime-web/wasm", () => ({
  InferenceSession: { create: ortMock.create },
  Tensor: class {
    constructor(
      public type: string,
      public data: Float32Array,
      public dims: number[],
    ) {}
  },
  env: { wasm: {} },
}));

import reference from "./fixtures/smart-turn-reference.json";
import {
  DEFAULT_SMART_TURN_MODEL_URL,
  SMART_TURN_WINDOW_SAMPLES,
  SmartTurnModel,
  whisperLogMel,
} from "../src/stt/smart-turn";

const FRAMES = 800;

/** The signal the Python reference values were computed from. */
function synth(samples: number): Float32Array {
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const t = i / 16000;
    out[i] =
      0.3 * Math.sin(2 * Math.PI * 220 * t) +
      0.2 * Math.sin(2 * Math.PI * (700 + 300 * t) * t) +
      0.1 * Math.sin(2 * Math.PI * 3100 * t) * Math.sin(2 * Math.PI * 3 * t);
  }
  return out;
}

function stats(values: Float32Array) {
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { mean: sum / values.length, min, max };
}

describe("whisperLogMel", () => {
  it.each(["short", "long"] as const)(
    "matches the Python Whisper features (%s audio)",
    (name) => {
      const expected = reference.cases[name];
      const features = whisperLogMel(synth(expected.samples));
      expect(features).not.toBeNull();
      expect(features!.length).toBe(80 * FRAMES);

      for (const [mel, frame, value] of expected.points) {
        expect(features![mel * FRAMES + frame]).toBeCloseTo(value, 3);
      }
      const { mean, min, max } = stats(features!);
      expect(mean).toBeCloseTo(expected.mean, 4);
      expect(min).toBeCloseTo(expected.min, 3);
      expect(max).toBeCloseTo(expected.max, 3);
    },
  );

  it("pads short audio with silence at the front", () => {
    const audio = synth(24000);
    const padded = new Float32Array(SMART_TURN_WINDOW_SAMPLES);
    padded.set(audio, SMART_TURN_WINDOW_SAMPLES - audio.length);
    expect(whisperLogMel(audio)).toEqual(whisperLogMel(padded));
  });

  it("keeps the end of audio longer than 8 seconds", () => {
    const tail = synth(SMART_TURN_WINDOW_SAMPLES);
    const long = new Float32Array(SMART_TURN_WINDOW_SAMPLES + 20000);
    long.fill(0.7, 0, 20000);
    long.set(tail, 20000);
    expect(whisperLogMel(long)).toEqual(whisperLogMel(tail));
  });

  it("gives finite features for pure silence", () => {
    const features = whisperLogMel(new Float32Array(16000));
    expect(features).not.toBeNull();
    expect(features!.every((v) => Number.isFinite(v))).toBe(true);
  });

  it("returns null when there is nothing usable", () => {
    expect(whisperLogMel(new Float32Array(0))).toBeNull();
    const broken = synth(16000);
    broken[100] = Number.NaN;
    expect(whisperLogMel(broken)).toBeNull();
  });
});

/** In-memory stand-in for the browser Cache API. */
function installFakeCaches() {
  const store = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (url: string) => store.get(url)?.clone()),
    put: vi.fn(async (url: string, response: Response) => {
      store.set(url, response);
    }),
  };
  vi.stubGlobal("caches", { open: vi.fn(async () => cache) });
  return { store, cache };
}

const modelBytes = () => new Uint8Array(1_200_000).fill(7);

function fakeSession(answer: () => unknown) {
  return {
    inputNames: ["input_features"],
    outputNames: ["logits"],
    run: vi.fn(async (_feeds: Record<string, { dims: number[]; data: Float32Array }>) => ({
      logits: { data: [answer()] },
    })),
    release: vi.fn(async () => {}),
  };
}

describe("SmartTurnModel", () => {
  beforeEach(() => {
    ortMock.create.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("downloads the pinned model, opens it and answers", async () => {
    installFakeCaches();
    const fetchMock = vi.fn(async () => new Response(modelBytes()));
    vi.stubGlobal("fetch", fetchMock);
    const session = fakeSession(() => 0.91);
    ortMock.create.mockResolvedValue(session);

    const model = new SmartTurnModel();
    expect(model.isReady()).toBe(false);
    expect(await model.load()).toBe(true);
    expect(model.isReady()).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(DEFAULT_SMART_TURN_MODEL_URL);
    expect(ortMock.create.mock.calls[0][0].byteLength).toBe(1_200_000);

    const result = await model.predict(synth(24000));
    expect(result?.probability).toBeCloseTo(0.91);
    expect(result?.ms).toBeGreaterThanOrEqual(0);
    const input = session.run.mock.calls[0][0].input_features;
    expect(input.dims).toEqual([1, 80, 800]);
    expect(input.data.length).toBe(80 * 800);
  });

  it("reads the model from the browser cache the second time", async () => {
    installFakeCaches();
    const fetchMock = vi.fn(async () => new Response(modelBytes()));
    vi.stubGlobal("fetch", fetchMock);
    ortMock.create.mockImplementation(async () => fakeSession(() => 0.5));

    expect(await new SmartTurnModel({ modelUrl: "/models/turn.onnx" }).load()).toBe(true);
    expect(await new SmartTurnModel({ modelUrl: "/models/turn.onnx" }).load()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/models/turn.onnx");
  });

  it("works when the Cache API is missing or blocked", async () => {
    vi.stubGlobal("caches", {
      open: vi.fn(async () => {
        throw new Error("blocked");
      }),
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(modelBytes())));
    ortMock.create.mockResolvedValue(fakeSession(() => 0.5));
    expect(await new SmartTurnModel().load()).toBe(true);
  });

  it("reports a failed download, answers null, and tries again next time", async () => {
    installFakeCaches();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response(modelBytes()));
    vi.stubGlobal("fetch", fetchMock);
    ortMock.create.mockResolvedValue(fakeSession(() => 0.8));
    const logs: string[] = [];

    const model = new SmartTurnModel({ onLog: (message) => logs.push(message) });
    expect(await model.load()).toBe(false);
    expect(model.isReady()).toBe(false);
    expect(await model.predict(synth(16000))).toBeNull();
    expect(logs.join(" ")).toContain("HTTP 404");

    expect(await model.load()).toBe(true);
    expect((await model.predict(synth(16000)))?.probability).toBeCloseTo(0.8);
  });

  it("rejects a body that is too small to be the model and does not cache it", async () => {
    const { cache } = installFakeCaches();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>blocked</html>")));
    expect(await new SmartTurnModel().load()).toBe(false);
    expect(cache.put).not.toHaveBeenCalled();
    expect(ortMock.create).not.toHaveBeenCalled();
  });

  it("answers null when the network is down", async () => {
    installFakeCaches();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    expect(await new SmartTurnModel().load()).toBe(false);
  });

  it("answers null when the model file cannot be opened", async () => {
    installFakeCaches();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(modelBytes())));
    ortMock.create.mockRejectedValue(new Error("bad model"));
    expect(await new SmartTurnModel().load()).toBe(false);
  });

  it("answers null when a check throws or returns no number", async () => {
    installFakeCaches();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(modelBytes())));
    const session = fakeSession(() => Number.NaN);
    ortMock.create.mockResolvedValue(session);
    const model = new SmartTurnModel();
    await model.load();

    expect(await model.predict(synth(16000))).toBeNull();
    session.run.mockRejectedValueOnce(new Error("out of memory"));
    expect(await model.predict(synth(16000))).toBeNull();
    expect(await model.predict(new Float32Array(0))).toBeNull();
  });

  it("keeps the answer between 0 and 1", async () => {
    installFakeCaches();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(modelBytes())));
    ortMock.create.mockResolvedValue(fakeSession(() => 1.0000001));
    const model = new SmartTurnModel();
    await model.load();
    expect((await model.predict(synth(16000)))?.probability).toBe(1);
  });

  it("releases the model when disposed, even if it was still loading", async () => {
    installFakeCaches();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(modelBytes())));
    const session = fakeSession(() => 0.5);
    ortMock.create.mockResolvedValue(session);

    const loaded = new SmartTurnModel();
    await loaded.load();
    loaded.dispose();
    expect(session.release).toHaveBeenCalledTimes(1);
    expect(await loaded.predict(synth(16000))).toBeNull();

    const loading = new SmartTurnModel();
    const pending = loading.load();
    loading.dispose();
    expect(await pending).toBe(false);
    expect(loading.isReady()).toBe(false);
    expect(session.release).toHaveBeenCalledTimes(2);
  });
});
