import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTinyasrStopWordModel,
  loneStopWord,
  STOP_WORD_MODEL_WORDS,
  STOP_WORD_MODEL_WORDS_HI,
  wordsOfText,
  type StopWordModelWorker,
} from "../src/stt/stop-word-model";
import { TINYASR_WORKER_SOURCE } from "../src/stt/tinyasr-worker-source";

const ADDRESSES = {
  modelUrl: "https://files.test/en.tzf.gz",
  engineUrl: "https://files.test/tinyasr.wasm",
  vadModelUrl: "https://files.test/silero_vad_v5.onnx",
};

describe("a sound that is only a stop word", () => {
  it.each([
    [["stop"], "stop"],
    [["wait"], "wait"],
    [["no", "no"], "no no"],
    [["stop", "stop", "stop"], "stop stop stop"],
    [["रुको"], "रुको"],
    [["बस", "बस"], "बस बस"],
  ])("%j is one", (words, expected) => {
    expect(loneStopWord(words)).toBe(expected);
  });

  it.each([
    [[]],
    [["top"]],
    [["stop", "it"]],
    [["no", "problem"]],
    [["रुको", "मत"]],
    [["हाँ"]],
    [["stop", "stop", "stop", "stop"]],
  ])("%j is not", (words) => {
    expect(loneStopWord(words)).toBeNull();
  });

  it("knows the three English words that were measured, and the Hindi ones", () => {
    expect([...STOP_WORD_MODEL_WORDS]).toEqual(["stop", "wait", "no"]);
    expect(STOP_WORD_MODEL_WORDS_HI).toContain("रुको");
  });
});

describe("the words of what the model wrote", () => {
  it.each([
    ["Stop!", ["stop"]],
    ["No, no.", ["no", "no"]],
    ["Wait...", ["wait"]],
    ["रुको।", ["रुको"]],
    ["Don't stop.", ["don't", "stop"]],
    ["", []],
    ["...", []],
  ])("%j gives %j", (text, words) => {
    expect(wordsOfText(text)).toEqual(words);
  });

  it("finds every Hindi stop word whole, with its vowel signs", () => {
    for (const word of STOP_WORD_MODEL_WORDS_HI) {
      expect(loneStopWord(wordsOfText(`${word}।`))).toBe(word.normalize("NFC"));
    }
  });
});

/** The worker as the library sees it: what it was sent, and answers on demand. */
function fakeWorker() {
  const sent: Array<Record<string, unknown>> = [];
  const worker: StopWordModelWorker & { terminated: number } = {
    terminated: 0,
    onmessage: null,
    onerror: null,
    postMessage: (message) => void sent.push(message as Record<string, unknown>),
    terminate: () => {
      worker.terminated += 1;
    },
  };
  const createWorker = vi.fn(() => worker);
  return {
    worker,
    sent,
    createWorker,
    answer: (data: unknown) => worker.onmessage?.({ data }),
  };
}

async function loaded() {
  const fake = fakeWorker();
  const model = createTinyasrStopWordModel({ ...ADDRESSES, createWorker: fake.createWorker });
  const loading = model.load();
  fake.answer({ type: "ready" });
  await loading;
  return { ...fake, model };
}

describe("the built-in stop-word model", () => {
  it("starts nothing until it is loaded, and then once", async () => {
    const fake = fakeWorker();
    const model = createTinyasrStopWordModel({ ...ADDRESSES, createWorker: fake.createWorker });
    expect(fake.createWorker).not.toHaveBeenCalled();

    const both = [model.load(), model.load()];
    fake.answer({ type: "ready" });
    await Promise.all(both);

    expect(fake.createWorker).toHaveBeenCalledTimes(1);
    expect(fake.sent).toEqual([{ type: "load", ...ADDRESSES, language: "en", hint: "" }]);
  });

  it("tells the engine which words to expect in Hindi", () => {
    const fake = fakeWorker();
    void createTinyasrStopWordModel({ ...ADDRESSES, language: "hi", createWorker: fake.createWorker }).load();

    expect(fake.sent[0].language).toBe("hi");
    expect(fake.sent[0].hint).toContain("रुको");
  });

  it("says why it could not be loaded", async () => {
    const fake = fakeWorker();
    const loading = createTinyasrStopWordModel({ ...ADDRESSES, createWorker: fake.createWorker }).load();
    fake.answer({ type: "failed", message: "en.tzf.gz answered 404" });

    await expect(loading).rejects.toThrow("answered 404");
  });

  it("fails to load when the page does not let the worker run", async () => {
    const fake = fakeWorker();
    const loading = createTinyasrStopWordModel({ ...ADDRESSES, createWorker: fake.createWorker }).load();
    fake.worker.onerror?.({});

    await expect(loading).rejects.toThrow(/could not run/);
  });

  it("refuses a check before it is loaded", async () => {
    const fake = fakeWorker();
    const model = createTinyasrStopWordModel({ ...ADDRESSES, createWorker: fake.createWorker });
    await expect(model.check(new Float32Array(160))).rejects.toThrow(/not loaded/);

    void model.load();
    await expect(model.check(new Float32Array(160))).rejects.toThrow(/not loaded/);
  });

  it("gives the sound to the worker and the words back", async () => {
    const { model, sent, answer } = await loaded();
    const audio = new Float32Array([0.1, -0.2, 0.3]);

    const checking = model.check(audio);
    const { id } = sent[1] as { id: number };
    expect(sent[1]).toEqual({ type: "check", id, audio });
    answer({ type: "heard", id, text: "Stop!" });

    expect(await checking).toEqual(["stop"]);
  });

  it("gives up a check that gets no answer, and takes no late answer for the next one", async () => {
    vi.useFakeTimers();
    try {
      const { model, sent, answer } = await loaded();
      const first = expect(model.check(new Float32Array(160))).rejects.toThrow(/No answer/);
      await vi.advanceTimersByTimeAsync(3000);
      await first;

      const second = model.check(new Float32Array(160));
      answer({ type: "heard", id: (sent[1] as { id: number }).id, text: "stop" });
      answer({ type: "heard", id: (sent[2] as { id: number }).id, text: "yes" });
      expect(await second).toEqual(["yes"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes on an error from the engine, and goes on", async () => {
    const { model, sent, answer } = await loaded();
    const first = model.check(new Float32Array(160));
    answer({ type: "error", id: (sent[1] as { id: number }).id, message: "out of memory" });
    await expect(first).rejects.toThrow("out of memory");

    const second = model.check(new Float32Array(160));
    answer({ type: "heard", id: (sent[2] as { id: number }).id, text: "no" });
    expect(await second).toEqual(["no"]);
  });

  it("ends the worker when destroyed, and can then do nothing", async () => {
    const { model, worker } = await loaded();
    const checking = expect(model.check(new Float32Array(160))).rejects.toThrow(/destroyed/);

    model.destroy();

    await checking;
    expect(worker.terminated).toBe(1);
    await expect(model.check(new Float32Array(160))).rejects.toThrow(/not loaded/);
    await expect(model.load()).rejects.toThrow(/destroyed/);
  });

  it("ends a worker that is still loading when destroyed", async () => {
    const fake = fakeWorker();
    const model = createTinyasrStopWordModel({ ...ADDRESSES, createWorker: fake.createWorker });
    const loading = expect(model.load()).rejects.toThrow(/destroyed/);

    model.destroy();

    await loading;
    expect(fake.worker.terminated).toBe(1);
  });
});

/**
 * The worker's own code, run here with a stand-in engine, server and store.
 * The engine has real memory, so that what is handed over is checked too.
 */
describe("the worker", () => {
  type Answer = { type: string; id?: number; text?: string; message?: string };
  let store: Map<string, Uint8Array>;
  let files: Record<string, Uint8Array>;
  let fetched: string[];
  let engineSaw: { model: number[]; vad: number[]; language: string; hint: string; audio: number[][]; freed: number };
  let writes: string[];
  let knowsLanguage: boolean;
  let modelWorks: boolean;

  beforeEach(() => {
    store = new Map();
    files = {
      [ADDRESSES.engineUrl]: new Uint8Array([0, 97, 115, 109]),
      [ADDRESSES.modelUrl]: new Uint8Array(gzipSync(new Uint8Array([7, 8, 9]))),
      [ADDRESSES.vadModelUrl]: new Uint8Array([5, 6]),
    };
    fetched = [];
    engineSaw = { model: [], vad: [], language: "", hint: "", audio: [], freed: 0 };
    writes = [];
    knowsLanguage = true;
    modelWorks = true;
  });
  afterEach(() => vi.restoreAllMocks());

  function fakeEngine() {
    const buffer = new ArrayBuffer(1 << 16);
    const all = new Uint8Array(buffer);
    let top = 16;
    const alloc = (size: number) => {
      const at = top;
      top += (size + 15) & ~15;
      return at;
    };
    const put = (text: string) => {
      const bytes = new TextEncoder().encode(`${text}\0`);
      const at = alloc(bytes.length);
      all.set(bytes, at);
      return at;
    };
    const text = (at: number) => new TextDecoder().decode(all.slice(at, all.indexOf(0, at)));
    let pending: string[] = [];
    return {
      memory: { buffer },
      tinyasr_alloc: alloc,
      tinyasr_dealloc: () => {},
      tinyasr_load: (model: number, modelSize: number, vad: number, vadSize: number, error: number) => {
        engineSaw.model = [...all.slice(model, model + modelSize)];
        engineSaw.vad = [...all.slice(vad, vad + vadSize)];
        if (!modelWorks) all.set(new TextEncoder().encode("bad magic\0"), error);
        return modelWorks ? 1 : 0;
      },
      tinyasr_file_new: (_models: number, language: number, _beam: number, error: number) => {
        engineSaw.language = text(language);
        if (!knowsLanguage) all.set(new TextEncoder().encode("no such language\0"), error);
        return knowsLanguage ? 2 : 0;
      },
      tinyasr_file_set_context: (_file: number, hint: number) => {
        engineSaw.hint = text(hint);
      },
      tinyasr_file_push: (_file: number, at: number, count: number) => {
        engineSaw.audio.push([...new Float32Array(buffer, at, count)]);
      },
      tinyasr_file_finish: () => {
        pending = writes.splice(0, 1).filter(Boolean);
      },
      tinyasr_file_next: () => {
        const next = pending.shift();
        return next ? put(JSON.stringify(next.split(" ").map((word) => ({ text: word, start: 0, end: 1 })))) : 0;
      },
      tinyasr_file_free: () => {
        engineSaw.freed += 1;
      },
    };
  }

  function startWorkerCode() {
    const answers: Answer[] = [];
    const self = { onmessage: null as ((event: { data: unknown }) => void) | null, postMessage: (a: Answer) => void answers.push(a) };
    runInNewContext(TINYASR_WORKER_SOURCE, {
      self,
      caches: {
        open: async () => ({
          match: async (url: string) => (store.has(url) ? new Response(store.get(url)! as BodyInit) : undefined),
          put: async (url: string, response: Response) => void store.set(url, new Uint8Array(await response.arrayBuffer())),
          delete: async (url: string) => store.delete(url),
        }),
      },
      fetch: async (url: string) => {
        fetched.push(url);
        return files[url] ? new Response(files[url] as BodyInit) : new Response("", { status: 404 });
      },
      WebAssembly: { instantiate: async () => ({ instance: { exports: fakeEngine() } }) },
      performance, Response, Blob, DecompressionStream, TextEncoder, TextDecoder, Uint8Array, Float32Array, Error, JSON,
    });
    const send = (data: unknown) => self.onmessage!({ data });
    const load = async (more: Record<string, unknown> = {}) => {
      send({ type: "load", ...ADDRESSES, language: "en", hint: "", ...more });
      await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
      return answers.shift()!;
    };
    return { answers, send, load };
  }

  it("unpacks the model, hands the files over, and is ready", async () => {
    const worker = startWorkerCode();

    expect(await worker.load()).toEqual({ type: "ready" });
    expect(engineSaw.model).toEqual([7, 8, 9]);
    expect(engineSaw.vad).toEqual([5, 6]);
    expect(engineSaw.language).toBe("en");
  });

  it("takes a model file its server has already unpacked", async () => {
    files[ADDRESSES.modelUrl] = new Uint8Array([7, 8, 9]);

    expect(await startWorkerCode().load()).toEqual({ type: "ready" });
    expect(engineSaw.model).toEqual([7, 8, 9]);
  });

  it("answers a sound with what the engine wrote", async () => {
    const worker = startWorkerCode();
    await worker.load({ language: "hi", hint: "रुको बस" });
    writes = ["No, wait."];

    worker.send({ type: "check", id: 4, audio: new Float32Array([0.5, -0.25]) });

    expect(worker.answers).toEqual([{ type: "heard", id: 4, text: "No, wait." }]);
    expect(engineSaw.audio.at(-1)).toEqual([0.5, -0.25]);
    expect(engineSaw.hint).toBe("रुको बस");
    // One for the try while loading, one for this sound.
    expect(engineSaw.freed).toBe(2);
  });

  it("keeps the engine and the model, and does not fetch them again", async () => {
    await startWorkerCode().load();
    expect([...store.keys()].sort()).toEqual([ADDRESSES.modelUrl, ADDRESSES.engineUrl].sort());
    fetched = [];

    expect(await startWorkerCode().load()).toEqual({ type: "ready" });

    expect(fetched).toEqual([ADDRESSES.vadModelUrl]);
    expect(engineSaw.model).toEqual([7, 8, 9]);
  });

  it("says which file could not be fetched, and keeps nothing", async () => {
    delete files[ADDRESSES.modelUrl];

    const answer = await startWorkerCode().load();

    expect(answer.type).toBe("failed");
    expect(answer.message).toContain("en.tzf.gz answered 404");
    expect(store.size).toBe(0);
  });

  it("does not keep a file the engine cannot use, also one kept before", async () => {
    await startWorkerCode().load();
    modelWorks = false;

    const answer = await startWorkerCode().load();

    expect(answer.type).toBe("failed");
    expect(answer.message).toContain("bad magic");
    expect(store.size).toBe(0);
  });

  it("keeps good files when something else fails: no network, or a language the model does not know", async () => {
    await startWorkerCode().load();
    expect(store.size).toBe(2);
    delete files[ADDRESSES.vadModelUrl];

    expect((await startWorkerCode().load()).message).toContain("silero_vad_v5.onnx answered 404");
    expect(store.size).toBe(2);

    files[ADDRESSES.vadModelUrl] = new Uint8Array([5, 6]);
    knowsLanguage = false;
    expect(await startWorkerCode().load({ language: "hi" })).toEqual({ type: "failed", message: "no such language" });
    expect(store.size).toBe(2);
  });
});
