import { describe, expect, it, vi } from "vitest";
import {
  createVoskStopWordModel,
  loneStopWord,
  STOP_WORD_MODEL_WORDS,
} from "../src/stt/stop-word-model";

type Listener = (message: unknown) => void;

/** `vosk-browser` as far as the library uses it. */
function fakeVosk() {
  const made = {
    imports: 0,
    urls: [] as string[],
    terminated: 0,
    recognizers: [] as FakeRecognizer[],
  };
  class FakeRecognizer {
    listeners = new Map<string, Listener>();
    audio: Float32Array | null = null;
    finalAsked = false;
    removed = false;
    words = false;
    constructor(
      public sampleRate: number,
      public grammar?: string,
    ) {
      made.recognizers.push(this);
    }
    on(event: string, listener: Listener) {
      this.listeners.set(event, listener);
    }
    setWords(words: boolean) {
      this.words = words;
    }
    acceptWaveformFloat(audio: Float32Array) {
      this.audio = audio;
    }
    retrieveFinalResult() {
      this.finalAsked = true;
    }
    remove() {
      this.removed = true;
    }
    partial() {
      this.listeners.get("partialresult")?.({ result: { partial: "" } });
    }
    result(...words: string[]) {
      this.listeners.get("result")?.({
        result: { result: words.map((word) => ({ word })), text: words.join(" ") },
      });
    }
    error(error: string) {
      this.listeners.get("error")?.({ error });
    }
  }
  let release: (() => void) | null = null;
  const module = {
    createModel: vi.fn(async (url: string) => {
      made.urls.push(url);
      if (holdLoad.on) await new Promise<void>((resolve) => (release = resolve));
      return {
        KaldiRecognizer: FakeRecognizer,
        terminate: () => {
          made.terminated += 1;
        },
      };
    }),
  };
  const holdLoad = { on: false };
  const importVosk = vi.fn(async () => {
    made.imports += 1;
    return module;
  });
  return {
    made,
    module,
    importVosk,
    holdLoad,
    releaseLoad: () => release?.(),
    last: () => made.recognizers[made.recognizers.length - 1],
  };
}

describe("a sound that is only a stop word", () => {
  it.each([
    [["stop"], "stop"],
    [["wait"], "wait"],
    [["no", "no"], "no no"],
    [["stop", "stop", "stop"], "stop stop stop"],
  ])("%j is one", (words, expected) => {
    expect(loneStopWord(words)).toBe(expected);
  });

  it.each([
    [[]],
    [["top"]],
    [["stop", "it"]],
    [["no", "[unk]"]],
    [["[unk]"]],
    [["stop", "stop", "stop", "stop"]],
  ])("%j is not", (words) => {
    expect(loneStopWord(words)).toBeNull();
  });

  it("knows the three words that were measured", () => {
    expect([...STOP_WORD_MODEL_WORDS]).toEqual(["stop", "wait", "no"]);
  });
});

describe("the built-in stop-word model", () => {
  it("fetches nothing until it is loaded", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });

    expect(vosk.made.imports).toBe(0);
    await model.load();

    expect(vosk.made.imports).toBe(1);
    expect(vosk.made.urls).toEqual(["/m.tar.gz"]);
  });

  it("loads once, however often it is asked", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });

    await Promise.all([model.load(), model.load()]);
    await model.load();

    expect(vosk.module.createModel).toHaveBeenCalledTimes(1);
  });

  it("takes the package however the bundler hands it over", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({
      modelUrl: "/m.tar.gz",
      importVosk: async () => ({ default: vosk.module }),
    });

    await model.load();

    expect(vosk.made.urls).toEqual(["/m.tar.gz"]);
  });

  it("says so when the package is not what it expects", async () => {
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: async () => ({}) });

    await expect(model.load()).rejects.toThrow(/createModel/);
  });

  it("refuses a check before it is loaded", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });

    await expect(model.check(new Float32Array(160))).rejects.toThrow(/not loaded/);
  });

  it("gives the sound to a recogniser that may only answer from the word list", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });
    await model.load();
    const audio = new Float32Array([0.1, -0.2, 0.3]);

    const checking = model.check(audio);
    const recognizer = vosk.last();
    recognizer.partial();
    recognizer.result("stop");

    expect(await checking).toEqual(["stop"]);
    expect(recognizer.sampleRate).toBe(16000);
    expect(recognizer.audio).toBe(audio);
    expect(recognizer.finalAsked).toBe(true);
    expect(recognizer.removed).toBe(true);
    const list = JSON.parse(recognizer.grammar!) as string[];
    expect(list.slice(0, 3)).toEqual(["stop", "wait", "no"]);
    expect(list).toContain("[unk]");
    expect(list).toContain("yes");
    expect(new Set(list).size).toBe(list.length);
  });

  it("waits for the final answer, not the first message", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });
    await model.load();
    let answer: string[] | null = null;

    const checking = model.check(new Float32Array(160)).then((words) => (answer = words));
    const recognizer = vosk.last();
    // The worker found the end of an utterance inside the sound: its
    // answer to the sound is a result too, and the final one follows.
    recognizer.result("no");
    await Promise.resolve();
    expect(answer).toBeNull();
    recognizer.result("stop");
    await checking;

    expect(answer).toEqual(["no", "stop"]);
  });

  it("keeps the word for 'none of these', so that the sound is not taken for a stop word", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });
    await model.load();

    const checking = model.check(new Float32Array(160));
    vosk.last().partial();
    vosk.last().result("stop", "[unk]");

    const words = await checking;
    expect(words).toEqual(["stop", "[unk]"]);
    expect(loneStopWord(words)).toBeNull();
  });

  it("uses a new recogniser for each sound", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });
    await model.load();

    for (const word of ["stop", "wait"]) {
      const checking = model.check(new Float32Array(160));
      vosk.last().partial();
      vosk.last().result(word);
      expect(await checking).toEqual([word]);
    }

    expect(vosk.made.recognizers).toHaveLength(2);
    expect(vosk.made.recognizers.every((r) => r.removed)).toBe(true);
  });

  it("gives up a check that gets no answer", async () => {
    vi.useFakeTimers();
    try {
      const vosk = fakeVosk();
      const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });
      await model.load();

      const checking = model.check(new Float32Array(160));
      const failed = expect(checking).rejects.toThrow(/No answer/);
      await vi.advanceTimersByTimeAsync(3000);
      await failed;

      expect(vosk.last().removed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes on an error from the model", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });
    await model.load();

    const checking = model.check(new Float32Array(160));
    vosk.last().error("recogniser gone");

    await expect(checking).rejects.toThrow("recogniser gone");
    expect(vosk.last().removed).toBe(true);
  });

  it("ends the model when destroyed, and can then do nothing", async () => {
    const vosk = fakeVosk();
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });
    await model.load();

    model.destroy();

    expect(vosk.made.terminated).toBe(1);
    await expect(model.check(new Float32Array(160))).rejects.toThrow(/not loaded/);
    await expect(createVoskStopWordModel({ modelUrl: "/x", importVosk: vosk.importVosk }).load()).resolves.toBeUndefined();
  });

  it("ends a model that finishes loading after it was destroyed", async () => {
    const vosk = fakeVosk();
    vosk.holdLoad.on = true;
    const model = createVoskStopWordModel({ modelUrl: "/m.tar.gz", importVosk: vosk.importVosk });

    const loading = model.load();
    const failed = expect(loading).rejects.toThrow(/destroyed/);
    await Promise.resolve();
    await Promise.resolve();
    model.destroy();
    vosk.releaseLoad();
    await failed;

    expect(vosk.made.terminated).toBe(1);
  });
});
