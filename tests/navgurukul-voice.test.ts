import { beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({
  piperVoices: [] as string[],
  models: 0,
  feeds: [] as Record<string, { data: ArrayLike<number | bigint> }>[],
  failNext: null as string | null,
}));

vi.mock("@realtimex/piper-tts-web", () => {
  class TtsSession {
    static _instance: unknown = null;
    static WASM_LOCATIONS = { onnxWasm: "https://ort.test/" };
    waitReady = Promise.resolve();
    constructor(options: { voiceId: string }) {
      seen.piperVoices.push(options.voiceId);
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

vi.mock("onnxruntime-web", () => {
  class Tensor {
    constructor(
      readonly type: string,
      readonly data: ArrayLike<number | bigint>,
    ) {}
  }
  return {
    default: undefined,
    Tensor,
    env: { wasm: {}, versions: { web: "1.23.2" } },
    InferenceSession: {
      create: async () => {
        if (seen.failNext) {
          const message = seen.failNext;
          seen.failNext = null;
          throw new Error(message);
        }
        seen.models++;
        return {
          outputNames: ["output"],
          run: async (feeds: never) => {
            seen.feeds.push(feeds);
            return { output: { data: new Float32Array([0, 0.5, -2]) } };
          },
        };
      },
    },
  };
});

// Stands in for espeak-ng: each letter is its own sound, "." ends a sentence.
vi.mock("../src/tts/espeak/espeak.js", () => ({
  default: async () => ({
    FS: { mkdirTree: () => {}, writeFile: () => {} },
    ccall: (name: string, _returns: string, _types: string[], args: string[]) => {
      if (name === "bc_init") return 22050;
      if (name === "bc_set_voice") return 0;
      return args[0]
        .split(/(?<=\.)/)
        .map((s) => `(en)${s.replace(".", "").trim()}(hi)\t${s.includes(".") ? "." : ""}\t1`)
        .join("\n");
    },
  }),
}));

vi.mock("../src/tts/voice-store", async (original) => ({
  ...(await original<typeof import("../src/tts/voice-store")>()),
  ensureVoiceStored: vi.fn(async () => false),
  removeStoredVoice: vi.fn(async () => {}),
}));

import { prefetchTextToSpeechAssets } from "../src/consumer/text-to-speech";
import { setSpeechLogLevel } from "../src/internal/logger";
import { DEFAULT_VOICE_ID, navgurukulVoice } from "../src/tts/navgurukul-voices";
import { openNavgurukulSession, tidyForVoice } from "../src/tts/navgurukul-session";
import { handleChunk, SimpleQueue } from "../src/tts/piper";
import { TTSLogic } from "../src/tts/piper-synthesizer";
import { decodePcmWav } from "../src/tts/wav";

const config = {
  audio: { sample_rate: 22050 },
  espeak: { voice: "hi" },
  inference: { noise_scale: 0.5, length_scale: 1.25, noise_w: 0.75 },
  phoneme_id_map: { _: [0], "^": [1], $: [2], ".": [3], a: [4], b: [5] },
};
/** The voice's data file with no files in it: a length, then a JSON index. */
const sounds = () => {
  const index = new TextEncoder().encode('{"files":[]}');
  const bytes = new Uint8Array(4 + index.length);
  new DataView(bytes.buffer).setUint32(0, index.length, true);
  bytes.set(index, 4);
  return bytes;
};

let count = 0;
/** A voice of its own for each test: a session is kept for the whole page. */
const voice = () => ({
  modelUrl: `https://host.test/${++count}.onnx`,
  configUrl: `https://host.test/${count}.onnx.json`,
  soundsUrl: `https://host.test/${count}.sounds.bin`,
});
let fetched: string[] = [];
let answer = 200;

beforeEach(() => {
  setSpeechLogLevel("silent");
  Object.assign(seen, { piperVoices: [], models: 0, feeds: [], failNext: null });
  fetched = [];
  answer = 200;
  vi.stubGlobal("fetch", async (url: string) => {
    fetched.push(url);
    if (answer !== 200) return new Response("", { status: answer });
    if (url.endsWith(".json")) return new Response(JSON.stringify(config));
    return new Response(url.endsWith(".bin") ? sounds() : new Uint8Array(8));
  });
});

describe("the default voice", () => {
  it("is NavGurukul's, also when an app passes an empty voice id", async () => {
    expect(DEFAULT_VOICE_ID).toBe("hi_IN-navgurukul-medium");
    for (const voiceId of [undefined, ""]) {
      const tts = new TTSLogic({ voiceId, warmUp: false, useSharedAudioPlayer: false });
      await tts.initialize();
      expect(tts.isReady()).toBe(true);
    }
    expect(seen.piperVoices).toEqual([]);
    expect(fetched).toContain(navgurukulVoice(DEFAULT_VOICE_ID)!.modelUrl);
    // Not the Piper package's own files.
    expect(fetched.some((url) => url.includes("wasm.test"))).toBe(false);
  });

  it("leaves a named Piper voice to the Piper package", async () => {
    const tts = new TTSLogic({
      voiceId: "amy",
      warmUp: false,
      useSharedAudioPlayer: false,
      wasmPaths: { onnxWasm: "/ort/", piperData: "/p.data", piperWasm: "/p.wasm" },
    });
    await tts.initialize();
    expect(seen.piperVoices).toEqual(["amy"]);
    expect(seen.models).toBe(0);
  });

  it("does not take an object's own names for voices", () => {
    expect(navgurukulVoice("constructor")).toBeNull();
    expect(navgurukulVoice("amy")).toBeNull();
  });
});

describe("a NavGurukul voice", () => {
  it("gives the model start, sounds with gaps, and end; without language marks and unknown sounds", async () => {
    const session = await openNavgurukulSession(voice(), "/ort/");
    expect(session.symbolIds("abz.")).toEqual([[1, 0, 4, 0, 5, 0, 3, 0, 2]]);
  });

  it("ends a sentence at the Hindi full stop", async () => {
    const session = await openNavgurukulSession(voice(), "/ort/");
    expect(session.symbolIds("a। b॥")).toHaveLength(2);
    expect(session.symbolIds("a।")).toEqual(session.symbolIds("a."));
  });

  it.each([
    ["आप कैसे हैं।", "आप कैसे हैं."],
    ["Wait... what?", "Wait, what?"],
    ["And then…", "And then."],
    ["“Hello” (he said)", "Hello he said."],
    ["it’s one, two,", "it's one, two."],
    ["  Ready ?", "Ready ?"],
    ["", ""],
  ])("tidies %j the way its training text was", (text, tidy) => {
    expect(tidyForVoice(text)).toBe(tidy);
  });

  it("speaks all sentences into one WAV, with the voice's own settings", async () => {
    const session = await openNavgurukulSession(voice(), "/ort/");
    const wav = decodePcmWav(await (await session.predict("a. b.")).arrayBuffer())!;
    expect(wav.sampleRate).toBe(22050);
    expect(wav.audio).toHaveLength(6);
    expect(wav.audio[1]).toBeCloseTo(0.5, 3);
    expect(wav.audio[2]).toBeCloseTo(-1, 3); // too loud: cut, not wrapped round
    expect(Array.from(seen.feeds[0].scales.data)).toEqual([0.5, 1.25, 0.75]);
  });

  it("gives a moment of silence for text with nothing to say", async () => {
    const session = await openNavgurukulSession(voice(), "/ort/");
    const wav = decodePcmWav(await (await session.predict(".")).arrayBuffer())!;
    expect(seen.feeds).toHaveLength(0);
    expect(wav.audio.length).toBeGreaterThan(0);
  });

  it("is loaded once for the page", async () => {
    const v = voice();
    const [a, b] = await Promise.all([openNavgurukulSession(v, "/ort/"), openNavgurukulSession(v, "/ort/")]);
    expect(a).toBe(b);
    expect(seen.models).toBe(1);
  });

  it("says what failed when a download fails, and can be tried again", async () => {
    const v = voice();
    answer = 503;
    await expect(openNavgurukulSession(v, "/ort/")).rejects.toThrow(/Could not download .*503/);
    answer = 200;
    await expect(openNavgurukulSession(v, "/ort/")).resolves.toBeDefined();
  });

  it("downloads a damaged voice again", async () => {
    seen.failNext = "No graph was found in the protobuf";
    await openNavgurukulSession(voice(), "/ort/");
    expect(fetched.filter((url) => url.endsWith(".onnx"))).toHaveLength(2);
  });

  describe("its pronunciation data in the browser's cache", () => {
    let kept: Map<string, Response>;
    beforeEach(() => {
      kept = new Map();
      vi.stubGlobal("caches", {
        open: async () => ({
          match: async (url: string) => kept.get(url)?.clone(),
          put: async (url: string, response: Response) => void kept.set(url, response),
        }),
      });
      return () => vi.stubGlobal("caches", undefined);
    });
    const downloads = () => fetched.filter((url) => url.endsWith(".bin")).length;

    it("is kept after the first start and used at the next", async () => {
      const v = voice();
      await openNavgurukulSession(v, "/ort/");
      expect(new Uint8Array(await kept.get(v.soundsUrl)!.clone().arrayBuffer())).toEqual(sounds());
      // The next visit: another model address, so that the page's session is not reused.
      await openNavgurukulSession({ ...v, modelUrl: voice().modelUrl }, "/ort/");
      expect(downloads()).toBe(1);
    });

    it("is downloaded again, and replaced, when the kept copy is damaged", async () => {
      const v = voice();
      kept.set(v.soundsUrl, new Response("<html>Please sign in</html>"));
      await openNavgurukulSession(v, "/ort/");
      expect(downloads()).toBe(1);
      expect(new Uint8Array(await kept.get(v.soundsUrl)!.arrayBuffer())).toEqual(sounds());
    });

    it("is not kept when what the server sent does not work", async () => {
      const v = voice();
      const normal = fetch;
      vi.stubGlobal("fetch", async (url: string) =>
        url.endsWith(".bin") ? new Response("<html>Please sign in</html>") : normal(url),
      );
      await expect(openNavgurukulSession(v, "/ort/")).rejects.toThrow();
      expect(kept.size).toBe(0);
      vi.stubGlobal("fetch", normal);
      await expect(openNavgurukulSession(v, "/ort/")).resolves.toBeDefined();
    });
  });
});

describe("voiceFiles: an app's own addresses", () => {
  const start = (voiceFiles: ReturnType<typeof voice>, voiceId?: string) =>
    new TTSLogic({ voiceId, voiceFiles, warmUp: false, useSharedAudioPlayer: false }).initialize();
  const all = (v: ReturnType<typeof voice>) => [v.modelUrl, v.configUrl, v.soundsUrl].sort();

  it("are the only ones the voice is fetched from", async () => {
    const v = voice();
    await start(v);
    expect([...fetched].sort()).toEqual(all(v));
  });

  it.each(["modelUrl", "configUrl", "soundsUrl"] as const)(
    "start another session when only %s changes",
    async (name) => {
      const v = voice();
      await start(v);
      await start({ ...v });
      expect(seen.models).toBe(1);
      const changed = { ...v, [name]: voice()[name] };
      await start(changed);
      expect(seen.models).toBe(2);
      expect(fetched).toContain(changed[name]);
    },
  );

  it("are read from the page's own address when they are relative", async () => {
    const n = ++count;
    await start({ modelUrl: `/v/${n}.onnx`, configUrl: `/v/${n}.onnx.json`, soundsUrl: `/v/${n}.sounds.bin` });
    expect(fetched).toContain(new URL(`/v/${n}.onnx`, document.baseURI).href);
  });

  it("are used by the pre-fetch, with or without a voice id, and the start after it fetches nothing", async () => {
    for (const voiceId of [undefined, DEFAULT_VOICE_ID]) {
      const v = voice();
      fetched = [];
      await prefetchTextToSpeechAssets({ voiceId, voiceFiles: v });
      expect([...fetched].sort()).toEqual(all(v));
      await start(v);
      expect(fetched).toHaveLength(3);
    }
  });

  it("must be all three", async () => {
    await expect(start({ ...voice(), soundsUrl: "" })).rejects.toThrow(/voiceFiles\.soundsUrl is missing/);
    expect(fetched).toEqual([]);
  });

  it("leave a Piper voice as it is", async () => {
    const v = voice();
    await new TTSLogic({
      voiceId: "amy",
      voiceFiles: v,
      warmUp: false,
      useSharedAudioPlayer: false,
      wasmPaths: { onnxWasm: "/ort/", piperData: "/p.data", piperWasm: "/p.wasm" },
    }).initialize();
    expect(seen.piperVoices).toEqual(["amy"]);
    expect(fetched).toEqual([]);
  });
});

describe("text that arrives in pieces", () => {
  it("is spoken at each Hindi full stop, not only at the end", () => {
    const queue = new SimpleQueue<string>();
    const put = vi.spyOn(queue, "put");
    const state = { buffer: "" };
    handleChunk(state, "नमस्ते। आप कैसे", queue);
    handleChunk(state, " हैं॥ मैं", queue);
    expect(put.mock.calls.map(([sentence]) => sentence)).toEqual(["नमस्ते।", "आप कैसे हैं॥"]);
    expect(state.buffer).toBe(" मैं");
  });
});
