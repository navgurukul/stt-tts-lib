import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSpeechLogLevel } from "../src/internal/logger";
import { assertPhonemizerLoadable, clearWasmCache, ensureWasmCached } from "../src/tts/wasm-cache";

/** In-memory stand-in for the browser Cache API. */
function installFakeCaches() {
  const store = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (url: string) => store.get(url)?.clone()),
    put: vi.fn(async (url: string, response: Response) => {
      store.set(url, response);
    }),
    delete: vi.fn(async (url: string) => store.delete(url)),
  };
  vi.stubGlobal("caches", {
    open: vi.fn(async () => cache),
    delete: vi.fn(async () => {
      store.clear();
      return true;
    }),
  });
  return { store, cache };
}

let blobCounter = 0;

beforeEach(() => {
  setSpeechLogLevel("silent");
  blobCounter = 0;
  URL.createObjectURL = vi.fn(() => `blob:fake-${++blobCounter}`);
  URL.revokeObjectURL = vi.fn();
});

afterEach(async () => {
  await clearWasmCache();
  vi.unstubAllGlobals();
  setSpeechLogLevel("warn");
});

describe("ensureWasmCached", () => {
  it("downloads once and reuses the result", async () => {
    installFakeCaches();
    const fetchMock = vi.fn(async () => new Response("bytes"));
    vi.stubGlobal("fetch", fetchMock);

    const first = await ensureWasmCached("https://cdn.test/piper");
    const second = await ensureWasmCached("https://cdn.test/piper");

    expect(first.piperData).toMatch(/^blob:/);
    expect(first.piperWasm).toMatch(/^blob:/);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2); // .data and .wasm
  });

  it("keeps separate results for separate base URLs", async () => {
    installFakeCaches();
    const fetchMock = vi.fn(async () => new Response("bytes"));
    vi.stubGlobal("fetch", fetchMock);

    const cdn = await ensureWasmCached("https://cdn.test/piper");
    const selfHosted = await ensureWasmCached("https://my.app/assets/piper");

    expect(selfHosted).not.toEqual(cdn);
    expect(fetchMock).toHaveBeenCalledWith("https://my.app/assets/piper.data");
    expect(fetchMock).toHaveBeenCalledWith("https://my.app/assets/piper.wasm");
  });

  it("falls back to direct URLs on failure and retries next time", async () => {
    installFakeCaches();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async () => new Response("bytes"));
    vi.stubGlobal("fetch", fetchMock);

    const failed = await ensureWasmCached("https://cdn.test/piper");
    expect(failed).toEqual({
      piperData: "https://cdn.test/piper.data",
      piperWasm: "https://cdn.test/piper.wasm",
    });

    const recovered = await ensureWasmCached("https://cdn.test/piper");
    expect(recovered.piperData).toMatch(/^blob:/);
    expect(recovered.piperWasm).toMatch(/^blob:/);
  });

  it("gives every concurrent caller the fallback when the download fails", async () => {
    installFakeCaches();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    const results = await Promise.all([
      ensureWasmCached("https://cdn.test/piper"),
      ensureWasmCached("https://cdn.test/piper"),
      ensureWasmCached("https://cdn.test/piper"),
    ]);

    for (const result of results) {
      expect(result).toEqual({
        piperData: "https://cdn.test/piper.data",
        piperWasm: "https://cdn.test/piper.wasm",
      });
    }
  });

  it("uses direct URLs when the Cache API is missing", async () => {
    vi.stubGlobal("caches", undefined);
    const result = await ensureWasmCached("https://cdn.test/piper");
    expect(result).toEqual({
      piperData: "https://cdn.test/piper.data",
      piperWasm: "https://cdn.test/piper.wasm",
    });
  });
});

describe("the default phonemizer files", () => {
  const base =
    "https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize";
  const paths = { piperData: `${base}.data`, piperWasm: `${base}.wasm` };
  const sha256 = expect.stringMatching(/^sha256-[A-Za-z0-9+/]{43}=$/);

  it("are downloaded with the hash of the published file", async () => {
    installFakeCaches();
    const fetchMock = vi.fn(async () => new Response("bytes"));
    vi.stubGlobal("fetch", fetchMock);
    await ensureWasmCached();
    expect(fetchMock).toHaveBeenCalledWith(paths.piperData, { integrity: sha256 });
    expect(fetchMock).toHaveBeenCalledWith(paths.piperWasm, { integrity: sha256 });
  });

  it("are not taken from a stored copy with other contents", async () => {
    const { store } = installFakeCaches();
    store.set(paths.piperData, new Response("something else"));
    store.set(paths.piperWasm, new Response("something else"));
    const fetchMock = vi.fn(async () => new Response("fresh"));
    vi.stubGlobal("fetch", fetchMock);
    await ensureWasmCached();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await store.get(paths.piperData)!.clone().text()).toBe("fresh");
  });

  it("are not handed to Piper unchecked when the check failed", async () => {
    installFakeCaches();
    // What a browser does when the contents do not match the hash.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.integrity) throw new TypeError("Failed to fetch");
        return new Response("something else");
      }),
    );
    const resolved = await ensureWasmCached();
    await expect(assertPhonemizerLoadable(resolved)).rejects.toThrow(/not the published file/);
  });

  it("at an app's own address are used as they are", async () => {
    const { store } = installFakeCaches();
    store.set("https://my.app/piper.data", new Response("own build"));
    store.set("https://my.app/piper.wasm", new Response("own build"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await ensureWasmCached("https://my.app/piper");
    expect(result.piperData).toMatch(/^blob:/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
