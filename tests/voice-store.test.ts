import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSpeechLogLevel } from "../src/internal/logger";
import {
  ensureVoiceStored,
  looksLikeDamagedVoice,
  removeStoredVoice,
  storedVoiceState,
} from "../src/tts/voice-store";

const files = {
  modelUrl: "https://example.test/voices/en/amy.onnx",
  configUrl: "https://example.test/voices/en/amy.onnx.json",
};
const MODEL = new Uint8Array(1024 * 1024 + 500).fill(8);
const CONFIG = JSON.stringify({ audio: { sample_rate: 22050 } });

type Stored = { size: number; text: () => Promise<string> };
const asFile = (bytes: Uint8Array | string): Stored => {
  const text = typeof bytes === "string" ? bytes : "";
  return { size: typeof bytes === "string" ? new TextEncoder().encode(bytes).length : bytes.length, text: async () => text };
};

/**
 * The browser's private file system, as far as the store uses it. As in a
 * browser, a file that is being written stays empty until the writer closes.
 */
function installFakeStorage(
  options: { failWrites?: boolean; readOnly?: boolean; locks?: { request: (name: string, work: () => unknown) => unknown } } = {},
) {
  const store = new Map<string, Stored>();
  const dir = {
    getFileHandle: async (name: string, opts?: { create?: boolean }) => {
      if (!store.has(name)) {
        if (!opts?.create) throw new DOMException("not found", "NotFoundError");
        store.set(name, asFile(new Uint8Array(0)));
      }
      if (options.readOnly) return { getFile: async () => store.get(name)! };
      return {
        getFile: async () => store.get(name)!,
        createWritable: async () => {
          let pending: Stored | null = null;
          return {
            write: async (blob: Blob) => {
              if (options.failWrites) throw new DOMException("no space", "QuotaExceededError");
              const text = await blob.text();
              pending = { size: blob.size, text: async () => text };
            },
            close: async () => {
              if (pending) store.set(name, pending);
            },
            abort: async () => {},
          };
        },
      };
    },
    removeEntry: async (name: string) => {
      if (!store.delete(name)) throw new DOMException("not found", "NotFoundError");
    },
  };
  let hasFolder = false;
  vi.stubGlobal("navigator", {
    locks: options.locks,
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async (_name: string, opts?: { create?: boolean }) => {
          if (!hasFolder && !opts?.create) throw new DOMException("not found", "NotFoundError");
          hasFolder = true;
          return dir;
        },
      }),
    },
  });
  return {
    store,
    put: (name: string, bytes: Uint8Array | string) => {
      hasFolder = true;
      store.set(name, asFile(bytes));
    },
  };
}

function installFakeServer(
  answers: Partial<Record<"model" | "config", { status?: number; body?: Uint8Array | string; length?: number }>> = {},
) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      const which = url.endsWith(".json") ? "config" : "model";
      const answer = answers[which] ?? {};
      const body = answer.body ?? (which === "config" ? CONFIG : MODEL);
      const size = typeof body === "string" ? new TextEncoder().encode(body).length : body.length;
      return new Response(body, {
        status: answer.status ?? 200,
        headers: { "Content-Length": String(answer.length ?? size) },
      });
    }),
  );
  return calls;
}

beforeEach(() => setSpeechLogLevel("silent"));
afterEach(() => vi.unstubAllGlobals());

describe("storedVoiceState", () => {
  it("is missing in a fresh browser", async () => {
    installFakeStorage();
    expect(await storedVoiceState(files)).toBe("missing");
  });

  it("is complete with a model and a config", async () => {
    const storage = installFakeStorage();
    storage.put("amy.onnx", MODEL);
    storage.put("amy.onnx.json", CONFIG);
    expect(await storedVoiceState(files)).toBe("complete");
  });

  it("is damaged with an empty model, which is what an interrupted download leaves", async () => {
    const storage = installFakeStorage();
    storage.put("amy.onnx", new Uint8Array(0));
    storage.put("amy.onnx.json", CONFIG);
    expect(await storedVoiceState(files)).toBe("damaged");
  });

  it("is damaged with a model too small to be one, a missing half, or a config that is not JSON", async () => {
    let storage = installFakeStorage();
    storage.put("amy.onnx", "<html>rate limited</html>");
    storage.put("amy.onnx.json", CONFIG);
    expect(await storedVoiceState(files)).toBe("damaged");

    storage = installFakeStorage();
    storage.put("amy.onnx.json", CONFIG);
    expect(await storedVoiceState(files)).toBe("damaged");

    storage = installFakeStorage();
    storage.put("amy.onnx", MODEL);
    storage.put("amy.onnx.json", "<html>");
    expect(await storedVoiceState(files)).toBe("damaged");
  });

  it("says so when the browser has no private file system", async () => {
    vi.stubGlobal("navigator", {});
    expect(await storedVoiceState(files)).toBe("no-storage");
  });
});

describe("ensureVoiceStored", () => {
  it("downloads a missing voice and is done only once both files are saved", async () => {
    const storage = installFakeStorage();
    const calls = installFakeServer();
    const progress: Array<[number, number]> = [];

    expect(await ensureVoiceStored(files, (loaded, total) => progress.push([loaded, total]))).toBe(true);

    // The regression: the package's own download returned with the model still empty.
    expect(storage.store.get("amy.onnx")!.size).toBe(MODEL.length);
    expect(storage.store.get("amy.onnx.json")!.size).toBe(CONFIG.length);
    expect(await storedVoiceState(files)).toBe("complete");
    expect(calls).toHaveLength(2);
    expect(progress.at(-1)).toEqual([MODEL.length, MODEL.length]);
  });

  it("downloads nothing when the voice is already stored", async () => {
    const storage = installFakeStorage();
    storage.put("amy.onnx", MODEL);
    storage.put("amy.onnx.json", CONFIG);
    const calls = installFakeServer();
    expect(await ensureVoiceStored(files)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("replaces a damaged voice", async () => {
    const storage = installFakeStorage();
    storage.put("amy.onnx", new Uint8Array(0));
    storage.put("amy.onnx.json", CONFIG);
    installFakeServer();
    expect(await ensureVoiceStored(files)).toBe(true);
    expect(storage.store.get("amy.onnx")!.size).toBe(MODEL.length);
  });

  it("fails, and stores nothing, when the server refuses the model", async () => {
    const storage = installFakeStorage();
    installFakeServer({ model: { status: 429, body: "<html>rate limited</html>" } });
    await expect(ensureVoiceStored(files)).rejects.toThrow(/voice model.*429/);
    expect(storage.store.size).toBe(0);
  });

  it("fails, and stores nothing, when the server sends a page in place of the model", async () => {
    const storage = installFakeStorage();
    installFakeServer({ model: { body: "<html>sign in</html>" } });
    await expect(ensureVoiceStored(files)).rejects.toThrow(/too small to be a model/);
    expect(storage.store.size).toBe(0);
  });

  it("fails when the model arrives cut short", async () => {
    installFakeStorage();
    installFakeServer({ model: { length: MODEL.length * 2 } });
    await expect(ensureVoiceStored(files)).rejects.toThrow(/got \d+ of \d+ bytes/);
  });

  it("fails when the config is not JSON", async () => {
    const storage = installFakeStorage();
    installFakeServer({ config: { body: "<html>" } });
    await expect(ensureVoiceStored(files)).rejects.toThrow(/not JSON/);
    expect(storage.store.size).toBe(0);
  });

  it("can be tried again after a failure", async () => {
    installFakeStorage();
    installFakeServer({ model: { status: 500 } });
    await expect(ensureVoiceStored(files)).rejects.toThrow();
    installFakeServer();
    expect(await ensureVoiceStored(files)).toBe(true);
  });

  it("downloads nothing, and says the voice is not stored, without a private file system", async () => {
    vi.stubGlobal("navigator", {});
    const calls = installFakeServer();
    expect(await ensureVoiceStored(files)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("leaves nothing half-written when the browser will not store the voice", async () => {
    const storage = installFakeStorage({ failWrites: true });
    installFakeServer();
    expect(await ensureVoiceStored(files)).toBe(false);
    expect(storage.store.size).toBe(0);
  });

  it("downloads nothing here when the browser cannot write files, and clears what was left damaged", async () => {
    const storage = installFakeStorage({ readOnly: true });
    storage.put("amy.onnx", new Uint8Array(0));
    const calls = installFakeServer();
    expect(await ensureVoiceStored(files)).toBe(false);
    expect(calls).toEqual([]);
    expect(storage.store.size).toBe(0);
  });

  it("waits its turn behind another tab, and downloads nothing if that tab stored the voice", async () => {
    const names: string[] = [];
    let storage!: ReturnType<typeof installFakeStorage>;
    storage = installFakeStorage({
      locks: {
        request: async (name, work) => {
          names.push(name);
          // The other tab finishes while this one waits for the lock.
          storage.put("amy.onnx", MODEL);
          storage.put("amy.onnx.json", CONFIG);
          return work();
        },
      },
    });
    const calls = installFakeServer();
    expect(await ensureVoiceStored(files)).toBe(true);
    expect(names).toEqual([`speech-to-speech:voice:${files.modelUrl}`]);
    expect(calls).toEqual([]);
  });

  it("downloads once for callers that ask at the same time, and reports progress to each", async () => {
    installFakeStorage();
    const calls = installFakeServer();
    const first = vi.fn();
    const second = vi.fn();
    const results = await Promise.all([ensureVoiceStored(files, first), ensureVoiceStored(files, second)]);
    expect(results).toEqual([true, true]);
    expect(calls).toHaveLength(2);
    expect(first).toHaveBeenCalled();
    expect(second).toHaveBeenCalled();
  });
});

describe("removeStoredVoice", () => {
  it("removes both files and does not mind if they are not there", async () => {
    const storage = installFakeStorage();
    storage.put("amy.onnx", MODEL);
    await removeStoredVoice(files);
    expect(storage.store.size).toBe(0);
    await removeStoredVoice(files);
  });
});

describe("looksLikeDamagedVoice", () => {
  it("recognises the errors a bad model or config gives", () => {
    expect(looksLikeDamagedVoice(new Error("Can't create a session. ERROR_CODE: 2, ERROR_MESSAGE: No graph was found in the protobuf."))).toBe(true);
    expect(looksLikeDamagedVoice(new Error("Failed to load model because protobuf parsing failed."))).toBe(true);
    expect(looksLikeDamagedVoice(new SyntaxError("Unexpected end of JSON input"))).toBe(true);
    expect(looksLikeDamagedVoice(new Error("no available backend found"))).toBe(false);
    expect(looksLikeDamagedVoice(new Error("Failed to fetch https://x/amy.onnx.json after 3 attempts"))).toBe(false);
  });
});

describe("files at an app's own addresses", () => {
  const own = {
    modelUrl: "https://school.test/voice/amy.onnx",
    configUrl: "https://school.test/voice/amy.onnx.json",
    byAddress: true,
  };

  it("are downloaded even when a file of the same name is stored, and both are kept", async () => {
    const storage = installFakeStorage();
    storage.put("amy.onnx", MODEL);
    storage.put("amy.onnx.json", CONFIG);
    const calls = installFakeServer();
    expect(await ensureVoiceStored(own)).toBe(true);
    expect(calls).toEqual([own.configUrl, own.modelUrl]);
    expect(await storedVoiceState(own)).toBe("complete");
    expect(await storedVoiceState(files)).toBe("complete");
    expect(storage.store.size).toBe(4);
  });

  it("are not downloaded again at the same addresses", async () => {
    installFakeStorage();
    const calls = installFakeServer();
    await ensureVoiceStored(own);
    await ensureVoiceStored({ ...own });
    expect(calls).toHaveLength(2);
  });

  it("are another voice when only the config's address, or only a query, differs", async () => {
    installFakeStorage();
    installFakeServer();
    await ensureVoiceStored(own);
    expect(await storedVoiceState({ ...own, configUrl: "https://school.test/v2/amy.onnx.json" })).toBe("missing");
    expect(await storedVoiceState({ ...own, modelUrl: `${own.modelUrl}?v=2` })).toBe("missing");
  });

  it("share one download only with the same pair", async () => {
    installFakeStorage();
    const calls = installFakeServer();
    const other = { ...own, configUrl: "https://school.test/v2/amy.onnx.json" };
    await Promise.all([ensureVoiceStored(own), ensureVoiceStored(own), ensureVoiceStored(other)]);
    expect(calls.filter((url) => url === own.configUrl)).toHaveLength(1);
    expect(calls).toContain(other.configUrl);
  });

  it("are removed without touching the other copy", async () => {
    const storage = installFakeStorage();
    storage.put("amy.onnx", MODEL);
    storage.put("amy.onnx.json", CONFIG);
    installFakeServer();
    await ensureVoiceStored(own);
    await removeStoredVoice(own);
    expect([...storage.store.keys()]).toEqual(["amy.onnx", "amy.onnx.json"]);
  });
});
