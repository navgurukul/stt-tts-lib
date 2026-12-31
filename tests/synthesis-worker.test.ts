import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sessions = vi.hoisted(() => ({ opened: 0 }));

vi.mock("@realtimex/piper-tts-web", () => {
  class TtsSession {
    static _instance: TtsSession | null = null;
    static WASM_LOCATIONS = { onnxWasm: "https://ort.test/", piperData: "", piperWasm: "" };
    waitReady = Promise.resolve();
    constructor() {
      sessions.opened++;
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
    PATH_MAP: { amy: "en/amy.onnx" },
  };
});

vi.mock("../src/consumer/shared-audio-player", () => ({
  useSharedAudioPlayer: () => ({ configure: () => undefined }),
}));

import { resetSpeechRuntime } from "../src/consumer/runtime";
import {
  initializeTextToSpeech,
  prefetchTextToSpeechAssets,
} from "../src/consumer/text-to-speech";
import { logger, setSpeechLogLevel } from "../src/internal/logger";
import { TTSLogic } from "../src/tts/piper-synthesizer";
import {
  SynthesisWorkerClient,
  sharedSynthesisWorker,
} from "../src/tts/synthesis-worker-client";
import {
  createSynthesisWorkerHost,
  type VoiceInWorker,
} from "../src/tts/synthesis-worker-host";
import type {
  SynthesisWorkerReply,
  SynthesisWorkerRequest,
  WorkerVoiceConfig,
} from "../src/tts/synthesis-worker-protocol";
import { decodePcmWav, encodePcmWav } from "../src/tts/wav";

const REGISTRY = Symbol.for("speech-to-speech.singletons.v1");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A worker that only records what it is sent; the test answers by hand. */
class SilentWorker {
  sent: SynthesisWorkerRequest[] = [];
  terminated = false;
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  postMessage(message: SynthesisWorkerRequest) {
    // Copied as a browser copies a message: a function in one would throw here too.
    this.sent.push(structuredClone(message));
  }
  terminate() {
    this.terminated = true;
  }
  answer(reply: SynthesisWorkerReply) {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data: structuredClone(reply) });
    }
  }
  /** Answers the first message, as the library's worker does when its script runs. */
  sayHello(isolated?: boolean) {
    this.answer({ id: this.sent[0].id, ok: true, isolated });
  }
  fail(message: string) {
    for (const listener of this.listeners.get("error") ?? []) listener({ message });
  }
}

/** 100 samples for every character of the text, so answers can be told apart by length. */
const soundFor = (text: string) => encodePcmWav([new Float32Array(100 * text.length).fill(0.25)], 16000);

type StandIn = VoiceInWorker & { config: WorkerVoiceConfig; said: string[]; disposed: boolean };

/** A worker that runs the library's own worker side, with a stand-in for the voice. */
class HostedWorker extends SilentWorker {
  voices: StandIn[] = [];
  failInit: Error | null = null;
  private handle = createSynthesisWorkerHost({
    createVoice: (config, onProgress) => {
      const voice: StandIn = {
        config,
        said: [],
        disposed: false,
        initialize: async () => {
          onProgress(50, 200);
          if (this.failInit) throw this.failInit;
        },
        synthesizeToBlob: async (text) => {
          voice.said.push(text);
          return soundFor(text);
        },
        dispose: async () => {
          voice.disposed = true;
        },
      };
      this.voices.push(voice);
      return voice;
    },
    post: (reply) => queueMicrotask(() => this.answer(reply)),
  });
  override postMessage(message: SynthesisWorkerRequest) {
    super.postMessage(message);
    void this.handle(structuredClone(message));
  }
}

/** A client whose worker has started. */
const startedClient = async (worker: SilentWorker) => {
  const client = new SynthesisWorkerClient(asWorker(worker));
  worker.sayHello();
  await tick();
  return client;
};

const asWorker = (worker: SilentWorker) => worker as unknown as Worker;

beforeEach(() => {
  setSpeechLogLevel("silent");
  sessions.opened = 0;
  // Each test starts with a page that has no speech worker yet.
  const registry = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[REGISTRY];
  registry?.delete("tts-synthesis-worker");
});

describe("the worker's side", () => {
  const host = () => {
    const posted: Array<{ reply: SynthesisWorkerReply; transfer?: Transferable[] }> = [];
    const voices: StandIn[] = [];
    let failInit: Error | null = null;
    let release: (() => void) | null = null;
    const handle = createSynthesisWorkerHost({
      createVoice: (config, onProgress) => {
        const voice: StandIn = {
          config,
          said: [],
          disposed: false,
          initialize: async () => {
            onProgress(1, 4);
            if (release === null) await new Promise<void>((resolve) => (release = resolve));
            if (failInit) throw failInit;
          },
          synthesizeToBlob: async (text) => {
            voice.said.push(text);
            return soundFor(text);
          },
          dispose: async () => {
            voice.disposed = true;
          },
        };
        voices.push(voice);
        return voice;
      },
      post: (reply, transfer) => posted.push({ reply, transfer }),
    });
    return {
      handle,
      posted,
      voices,
      failWith: (error: Error) => (failInit = error),
      letInitFinish: () => {
        if (release) release();
        else release = () => undefined;
      },
    };
  };

  it("answers the first message at once, with whether it is cross-origin isolated", async () => {
    const posted: SynthesisWorkerReply[] = [];
    const handle = createSynthesisWorkerHost({
      createVoice: () => {
        throw new Error("no voice is asked for");
      },
      post: (reply) => posted.push(reply),
      isolated: () => false,
    });
    await handle({ id: 7, op: "hello" });
    expect(posted).toEqual([{ id: 7, ok: true, isolated: false }]);
  });

  it("refuses a request it does not know, and changes nothing", async () => {
    const h = host();
    h.letInitFinish();
    await h.handle({ id: 1, op: "init", key: "a", config: {} });
    await h.handle({ id: 2, op: "forget", key: "a" } as unknown as SynthesisWorkerRequest);
    expect(h.posted.at(-1)!.reply).toEqual({
      id: 2,
      ok: false,
      error: 'The speech worker does not know the request "forget"',
    });
    expect(h.voices[0].disposed).toBe(false);
    await h.handle({ id: 3, op: "predict", key: "a", text: "x" });
    expect(h.posted.at(-1)!.reply).toMatchObject({ id: 3, ok: true });
  });

  it("loads a voice, reports its download and answers when it is ready", async () => {
    const h = host();
    h.letInitFinish();
    await h.handle({ id: 1, op: "init", key: "a", config: { voiceId: "amy", warmUp: true } });
    expect(h.voices[0].config).toEqual({ voiceId: "amy", warmUp: true });
    expect(h.posted.map((p) => p.reply)).toEqual([
      { progress: { key: "a", loaded: 1, total: 4 } },
      { id: 1, ok: true },
    ]);
  });

  it("answers a sentence with its WAV bytes, handed over and not copied", async () => {
    const h = host();
    h.letInitFinish();
    await h.handle({ id: 1, op: "init", key: "a", config: {} });
    await h.handle({ id: 2, op: "predict", key: "a", text: "hello" });
    const last = h.posted.at(-1)!;
    expect(last.reply).toMatchObject({ id: 2, ok: true });
    const wav = (last.reply as { wav: ArrayBuffer }).wav;
    expect(decodePcmWav(wav)!.audio).toHaveLength(500);
    expect(last.transfer).toEqual([wav]);
    expect(h.voices[0].said).toEqual(["hello"]);
  });

  it("makes a sentence asked for during loading wait for the voice", async () => {
    const h = host();
    const loading = h.handle({ id: 1, op: "init", key: "a", config: {} });
    const speaking = h.handle({ id: 2, op: "predict", key: "a", text: "hi" });
    await tick();
    expect(h.voices[0].said).toEqual([]);
    h.letInitFinish();
    await Promise.all([loading, speaking]);
    expect(h.voices[0].said).toEqual(["hi"]);
    expect(h.posted.map((p) => ("id" in p.reply ? p.reply.id : "progress"))).toEqual(["progress", 1, 2]);
  });

  it("reports a voice that fails to load, and forgets it", async () => {
    const h = host();
    h.failWith(new Error("No graph was found in the protobuf"));
    h.letInitFinish();
    await h.handle({ id: 1, op: "init", key: "a", config: {} });
    expect(h.posted.at(-1)!.reply).toEqual({
      id: 1,
      ok: false,
      error: "No graph was found in the protobuf",
    });
    await h.handle({ id: 2, op: "predict", key: "a", text: "hi" });
    expect(h.posted.at(-1)!.reply).toEqual({
      id: 2,
      ok: false,
      error: "This voice is not loaded in the speech worker",
    });
  });

  it("lets go of a voice, and of that voice only", async () => {
    const h = host();
    h.letInitFinish();
    await h.handle({ id: 1, op: "init", key: "a", config: {} });
    await h.handle({ id: 2, op: "init", key: "b", config: {} });
    await h.handle({ id: 3, op: "dispose", key: "a" });
    expect(h.voices.map((v) => v.disposed)).toEqual([true, false]);
    expect(h.posted.at(-1)!.reply).toEqual({ id: 3, ok: true });
    await h.handle({ id: 4, op: "predict", key: "b", text: "x" });
    expect(h.posted.at(-1)!.reply).toMatchObject({ id: 4, ok: true });
    await h.handle({ id: 5, op: "predict", key: "a", text: "x" });
    expect(h.posted.at(-1)!.reply).toMatchObject({ id: 5, ok: false });
  });
});

describe("the page's side", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.head.querySelectorAll("base").forEach((base) => base.remove());
    delete (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
  });

  it("asks nothing of the worker until it has answered the first message", async () => {
    const worker = new SilentWorker();
    const client = new SynthesisWorkerClient(asWorker(worker));
    const opening = client.open({ voiceId: "amy" });
    await tick();
    expect(worker.sent).toEqual([{ id: 1, op: "hello" }]);
    worker.sayHello();
    await tick();
    expect(worker.sent[1]).toMatchObject({ op: "init", config: { voiceId: "amy" } });
    worker.answer({ id: worker.sent[1].id, ok: true });
    await expect(opening).resolves.toBeDefined();
  });

  it("pairs each answer with its request, whatever the order", async () => {
    const worker = new SilentWorker();
    const client = await startedClient(worker);
    const opening = client.open({ voiceId: "amy" });
    await tick();
    worker.answer({ id: worker.sent[1].id, ok: true });
    const voice = await opening;
    const first = voice.predict("one");
    const second = voice.predict("two");
    const [a, b] = worker.sent.slice(2);
    expect([a, b].map((r) => (r as { text: string }).text)).toEqual(["one", "two"]);
    worker.answer({ id: b.id, ok: true, wav: new ArrayBuffer(2) });
    worker.answer({ id: a.id, ok: true, wav: new ArrayBuffer(1) });
    expect((await first).byteLength).toBe(1);
    expect((await second).byteLength).toBe(2);
  });

  it("passes the download's progress on while the voice loads, and not after", async () => {
    const worker = new SilentWorker();
    const client = await startedClient(worker);
    const seen: number[][] = [];
    const opening = client.open({ voiceId: "amy" }, (loaded, total) => seen.push([loaded, total]));
    await tick();
    const { id, key } = worker.sent[1] as Extract<SynthesisWorkerRequest, { op: "init" }>;
    worker.answer({ progress: { key, loaded: 10, total: 40 } });
    worker.answer({ progress: { key: "somebody-else", loaded: 1, total: 2 } });
    worker.answer({ id, ok: true });
    await opening;
    worker.answer({ progress: { key, loaded: 40, total: 40 } });
    expect(seen).toEqual([[10, 40]]);
  });

  it("fails a request with the worker's own words", async () => {
    const worker = new SilentWorker();
    const client = await startedClient(worker);
    const opening = client.open({ voiceId: "nobody" });
    await tick();
    worker.answer({ id: worker.sent[1].id, ok: false, error: "Voice ID 'nobody' not found" });
    await expect(opening).rejects.toThrow("Voice ID 'nobody' not found");
  });

  it("names the headers when the script does not load on a cross-origin isolated page", async () => {
    const failed = (message: string) => {
      const worker = new SilentWorker();
      const opening = new SynthesisWorkerClient(asWorker(worker)).open({ voiceId: "amy" });
      worker.fail(message);
      return opening.then(
        () => "opened",
        (error: Error) => error.message,
      );
    };
    expect(await failed("")).not.toContain("COEP");
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated = true;
    expect(await failed("")).toContain("the same COOP and COEP headers");
    // The browser gave a reason: that one, and no guess.
    expect(await failed("Unexpected token")).toBe(
      "The speech worker did not start: Unexpected token",
    );
  });

  it("fails everything, now and later, when the worker's script does not start", async () => {
    const worker = new SilentWorker();
    const onDead = vi.fn();
    const client = new SynthesisWorkerClient(asWorker(worker), { onDead });
    const opening = client.open({ voiceId: "amy" });
    worker.fail("Failed to fetch dynamically imported module");
    await expect(opening).rejects.toThrow(
      "The speech worker did not start: Failed to fetch dynamically imported module",
    );
    expect(client.dead).toBe(true);
    expect(worker.terminated).toBe(true);
    expect(onDead).toHaveBeenCalledTimes(1);
    await expect(client.open({ voiceId: "amy" })).rejects.toThrow("did not start");
    // Only the first message was ever sent.
    expect(worker.sent).toHaveLength(1);
  });

  it("gives up on a worker that never answers: it is not the library's script", async () => {
    vi.useFakeTimers();
    const worker = new SilentWorker();
    const client = new SynthesisWorkerClient(asWorker(worker), { startTimeoutMs: 30_000 });
    const opening = client.open({ voiceId: "amy" });
    opening.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(client.dead).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(opening).rejects.toThrow(
      'The speech worker did not answer within 30 s. Is it made from "speech-to-speech/tts-worker"?',
    );
    expect(worker.terminated).toBe(true);
  });

  it("does not give up on a worker that answered in time", async () => {
    vi.useFakeTimers();
    const worker = new SilentWorker();
    const client = new SynthesisWorkerClient(asWorker(worker), { startTimeoutMs: 1000 });
    worker.sayHello();
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.dead).toBe(false);
    expect(worker.terminated).toBe(false);
  });

  it("only logs an error in a worker that has started: speech goes on", async () => {
    const worker = new SilentWorker();
    const client = await startedClient(worker);
    const opening = client.open({ voiceId: "amy" });
    await tick();
    worker.answer({ id: worker.sent[1].id, ok: true });
    const voice = await opening;
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const waiting = voice.predict("one");
    worker.fail("Uncaught Error: a stray line on stderr");
    expect(logged).toHaveBeenCalledWith(
      "[TTS] An error in the speech worker:",
      "Uncaught Error: a stray line on stderr",
    );
    expect(client.dead).toBe(false);
    expect(worker.terminated).toBe(false);
    worker.answer({ id: worker.sent[2].id, ok: true, wav: new ArrayBuffer(3) });
    expect((await waiting).byteLength).toBe(3);
  });

  it("warns when the page is cross-origin isolated and the worker is not", async () => {
    const warned = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated = true;
    const isolatedWorker = new SilentWorker();
    new SynthesisWorkerClient(asWorker(isolatedWorker));
    isolatedWorker.sayHello(true);
    await tick();
    expect(warned).not.toHaveBeenCalled();
    const plainWorker = new SilentWorker();
    new SynthesisWorkerClient(asWorker(plainWorker));
    plainWorker.sayHello(false);
    await tick();
    expect(warned).toHaveBeenCalledTimes(1);
    expect(String(warned.mock.calls[0][0])).toContain("not cross-origin isolated");
  });

  it("sends the worker whole addresses: its base is its own script, not the page", async () => {
    const worker = new SilentWorker();
    const client = await startedClient(worker);
    void client.open({
      voiceId: "amy",
      wasmPaths: { onnxWasm: "/ort/", piperData: "piper/piper.data", piperWasm: "https://cdn.test/piper.wasm" },
    });
    await tick();
    const sent = worker.sent[1] as Extract<SynthesisWorkerRequest, { op: "init" }>;
    expect(sent.config.wasmPaths).toEqual({
      onnxWasm: `${window.location.origin}/ort/`,
      piperData: new URL("piper/piper.data", window.location.href).href,
      piperWasm: "https://cdn.test/piper.wasm",
    });
  });

  it("reads a relative address as the page does, <base> tag included", async () => {
    const base = document.createElement("base");
    base.href = "https://assets.test/static/";
    document.head.appendChild(base);
    const worker = new SilentWorker();
    const client = await startedClient(worker);
    void client.open({
      voiceId: "amy",
      wasmPaths: { piperData: "piper/piper.data", piperWasm: "piper/piper.wasm" },
    });
    await tick();
    const sent = worker.sent[1] as Extract<SynthesisWorkerRequest, { op: "init" }>;
    expect(sent.config.wasmPaths).toEqual({
      piperData: "https://assets.test/static/piper/piper.data",
      piperWasm: "https://assets.test/static/piper/piper.wasm",
    });
  });

  it("keeps one worker for the page, and makes a new one after one failed to start", () => {
    const made: SilentWorker[] = [];
    const make = () => {
      made.push(new SilentWorker());
      return asWorker(made.at(-1)!);
    };
    const first = sharedSynthesisWorker(make);
    expect(sharedSynthesisWorker(make)).toBe(first);
    expect(sharedSynthesisWorker(() => asWorker(new SilentWorker()))).toBe(first);
    expect(made).toHaveLength(1);
    made[0].fail("gone");
    const second = sharedSynthesisWorker(make);
    expect(second).not.toBe(first);
    expect(made).toHaveLength(2);
  });
});

describe("TTSLogic with synthesisWorker", () => {
  const logic = (worker: SilentWorker, extra: Record<string, unknown> = {}) =>
    new TTSLogic({
      voiceId: "amy",
      useSharedAudioPlayer: false,
      synthesisWorker: () => asWorker(worker),
      ...extra,
    });

  it("loads nothing on the page and speaks with the worker's sound", async () => {
    const worker = new HostedWorker();
    const tts = logic(worker);
    await tts.initialize();
    expect(tts.isReady()).toBe(true);
    // No session of the Piper package on the page: the model is in the worker.
    expect(sessions.opened).toBe(0);
    const result = await tts.synthesize("  hello  ");
    expect(result.sampleRate).toBe(16000);
    expect(result.audio).toHaveLength(500);
    expect(result.audio[0]).toBeCloseTo(0.25, 3);
    expect(result.audioBlob.size).toBe(44 + 500 * 2);
    expect((await tts.synthesizeToBlob("hi")).size).toBe(44 + 200 * 2);
    expect(worker.voices[0].said).toEqual(["hello", "hi"]);
  });

  it("gives the worker the voice's settings and the page's log level", async () => {
    const worker = new HostedWorker();
    const wasmPaths = { onnxWasm: "https://x.test/ort/", piperData: "https://x.test/p.data", piperWasm: "https://x.test/p.wasm" };
    await logic(worker, { wasmPaths, enableWasmCache: false, warmUp: false }).initialize();
    expect(worker.voices[0].config).toEqual({
      voiceId: "amy",
      wasmPaths,
      enableWasmCache: false,
      warmUp: false,
      logLevel: "silent",
    });
  });

  it("reports the download that happens in the worker", async () => {
    const worker = new HostedWorker();
    const seen: unknown[] = [];
    await logic(worker, { onDownloadProgress: (p: unknown) => seen.push(p) }).initialize();
    expect(seen).toEqual([{ loaded: 50, total: 200, percent: 25 }]);
  });

  it("shares the page's one worker between two voices", async () => {
    const worker = new HostedWorker();
    const factory = vi.fn(() => asWorker(worker));
    const main = new TTSLogic({ voiceId: "amy", useSharedAudioPlayer: false, synthesisWorker: factory });
    const fillers = new TTSLogic({ voiceId: "amy", useSharedAudioPlayer: false, synthesisWorker: factory });
    await main.initialize();
    await fillers.initialize();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(worker.voices).toHaveLength(2);
    await fillers.dispose();
    expect(worker.voices.map((v) => v.disposed)).toEqual([false, true]);
    expect(fillers.isReady()).toBe(false);
    // The other voice still speaks.
    expect((await main.synthesize("ok")).audio).toHaveLength(200);
  });

  it("fails initialize() when the voice cannot be loaded in the worker, and can be tried again", async () => {
    const worker = new HostedWorker();
    worker.failInit = new Error("the server answered 404");
    const tts = logic(worker);
    await expect(tts.initialize()).rejects.toThrow(
      "Failed to initialize Piper synthesizer: Error: the server answered 404",
    );
    expect(tts.isReady()).toBe(false);
    await expect(tts.synthesize("hi")).rejects.toThrow("not initialized");
    worker.failInit = null;
    await tts.initialize();
    expect((await tts.synthesize("hi")).audio).toHaveLength(200);
  });

  it("gives the same error as the page: its first words are not said twice", async () => {
    // The voice in the worker is a TTSLogic too, so its error already has them.
    const worker = new HostedWorker();
    worker.failInit = new Error(
      "Failed to initialize Piper synthesizer: Error: the server answered 404",
    );
    const error = await logic(worker).initialize().catch((e: Error) => e);
    expect((error as Error).message).toBe(
      "Failed to initialize Piper synthesizer: Error: the server answered 404",
    );
  });

  it("fails initialize() when the worker's script does not load", async () => {
    const worker = new SilentWorker();
    const starting = logic(worker).initialize();
    await tick();
    worker.fail("");
    await expect(starting).rejects.toThrow(
      "The speech worker did not start: its script could not be loaded, or it threw",
    );
    expect(sessions.opened).toBe(0);
  });

  it("fails initialize() when the app's function throws", async () => {
    const tts = new TTSLogic({
      voiceId: "amy",
      useSharedAudioPlayer: false,
      synthesisWorker: () => {
        throw new Error("Worker is not defined");
      },
    });
    await expect(tts.initialize()).rejects.toThrow("Worker is not defined");
  });

  it("stays disposed when dispose() comes while its voice is loading, and lets the voice go", async () => {
    const worker = new HostedWorker();
    const tts = logic(worker);
    const starting = tts.initialize();
    await tts.dispose();
    await expect(starting).rejects.toThrow("it was disposed of while its voice was loading");
    expect(tts.isReady()).toBe(false);
    expect(worker.voices.map((v) => v.disposed)).toEqual([true]);
    // It can be started again, and the late end of the first start does not undo that.
    await tts.initialize();
    expect((await tts.synthesize("ok")).audio).toHaveLength(200);
    expect(worker.voices.map((v) => v.disposed)).toEqual([true, false]);
  });

  it("without the option makes no worker and opens the session on the page as before", async () => {
    const tts = new TTSLogic({
      voiceId: "amy",
      useSharedAudioPlayer: false,
      warmUp: false,
      enableWasmCache: false,
      wasmPaths: { onnxWasm: "/ort/", piperData: "/p.data", piperWasm: "/p.wasm" },
    });
    await tts.initialize();
    expect(sessions.opened).toBe(1);
    const registry = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[REGISTRY];
    expect(registry?.has("tts-synthesis-worker") ?? false).toBe(false);
  });
});

describe("the app-facing functions with synthesisWorker", () => {
  afterEach(() => resetSpeechRuntime());

  it("lets go of the worker's old voice when text to speech is initialized again, and on reset", async () => {
    const worker = new HostedWorker();
    const synthesisWorker = () => asWorker(worker);
    await initializeTextToSpeech({ voiceId: "amy", enableWasmCache: false, synthesisWorker });
    expect(worker.voices[0].config).toMatchObject({ voiceId: "amy", warmUp: true });
    await initializeTextToSpeech({ voiceId: "amy", enableWasmCache: false, synthesisWorker });
    await tick();
    expect(worker.voices.map((v) => v.disposed)).toEqual([true, false]);
    expect(sessions.opened).toBe(0);
    resetSpeechRuntime();
    await tick();
    expect(worker.voices.map((v) => v.disposed)).toEqual([true, true]);
  });

  it("warms a voice up in the worker, with the app's own files, and lets it go", async () => {
    const worker = new HostedWorker();
    const wasmPaths = { onnxWasm: "https://x.test/ort/", piperData: "https://x.test/p.data", piperWasm: "https://x.test/p.wasm" };
    vi.stubGlobal("fetch", vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })));
    await prefetchTextToSpeechAssets({
      voiceId: "amy",
      wasmPaths,
      synthesisWorker: () => asWorker(worker),
    });
    vi.unstubAllGlobals();
    expect(worker.voices).toHaveLength(1);
    expect(worker.voices[0].config).toMatchObject({ voiceId: "amy", wasmPaths, warmUp: true });
    expect(worker.voices[0].disposed).toBe(true);
    expect(sessions.opened).toBe(0);
  });

  it("logs a prefetch that fails in the worker and does not throw, as on the page", async () => {
    const worker = new HostedWorker();
    worker.failInit = new Error("the server answered 404");
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    await expect(
      prefetchTextToSpeechAssets({
        voiceId: "amy",
        enableWasmCache: false,
        synthesisWorker: () => asWorker(worker),
      }),
    ).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0][0])).toContain('failed for "amy"');
  });
});
