// @vitest-environment node
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The model is not what is tested here: any bytes start.
vi.mock("onnxruntime-web", () => ({
  default: undefined,
  env: { wasm: {} },
  InferenceSession: { create: async () => ({}) },
}));

import { setSpeechLogLevel } from "../src/internal/logger";
import { downloadFile, QUIET_LIMIT_MS } from "../src/tts/download";
import { openNavgurukulSession } from "../src/tts/navgurukul-session";
import { ensureVoiceStored } from "../src/tts/voice-store";

/**
 * A real server and the real fetch, so that cancelling is the real thing.
 * Only the limit's own clock is replaced: `quiet()` lets 30 seconds pass.
 */
let server: Server;
let base: string;
let answer: (path: string, response: ServerResponse) => void;
let asked: string[];
let cancelled: string[];
/** The 30-second clocks that are running. */
let limits: { timer: unknown; work: () => void }[] = [];

beforeEach(async () => {
  setSpeechLogLevel("silent");
  asked = [];
  cancelled = [];
  server = createServer((request, response) => {
    const path = request.url!;
    asked.push(path);
    response.on("close", () => {
      if (!response.writableFinished) cancelled.push(path);
    });
    answer(path, response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  limits = [];
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", (work: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== QUIET_LIMIT_MS) return real(work, ms, ...(rest as []));
    const timer = real(() => {}, 0);
    limits.push({ timer, work });
    return timer;
  });
  const realClear = globalThis.clearTimeout;
  vi.stubGlobal("clearTimeout", (timer?: ReturnType<typeof setTimeout>) => {
    limits = limits.filter((limit) => limit.timer !== timer);
    realClear(timer);
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

/** 30 seconds pass with nothing new from the server, for every download that is waiting. */
const quiet = () => {
  const due = limits;
  limits = [];
  for (const { work } of due) work();
};
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true));

describe("downloadFile", () => {
  it("fails, and cancels the request, when the server never answers", async () => {
    answer = () => {};
    const download = downloadFile(`${base}/a`, "voice model");
    const failed = expect(download).rejects.toThrow(
      "Could not download the voice model: the server sent nothing for 30 seconds",
    );
    await until(() => asked.length === 1);
    quiet();
    await failed;
    await until(() => cancelled.includes("/a"));
  });

  it("fails, and cancels the request, when the server stops halfway", async () => {
    answer = (_path, response) => {
      response.writeHead(200, { "Content-Length": "10" });
      response.write("half.");
    };
    const onProgress = vi.fn();
    const failed = expect(downloadFile(`${base}/a`, "voice model", { onProgress })).rejects.toThrow(
      /sent nothing for 30 seconds/,
    );
    await until(() => onProgress.mock.calls.length === 1);
    quiet();
    await failed;
    await until(() => cancelled.includes("/a"));
  });

  it("starts the 30 seconds again at every piece, so a slow download is not cut off", async () => {
    let response!: ServerResponse;
    answer = (_path, r) => {
      response = r;
      r.writeHead(200);
      r.write("0");
    };
    const onProgress = vi.fn();
    const download = downloadFile(`${base}/a`, "voice model", { onProgress });
    const timers = new Set<unknown>();
    for (let piece = 1; piece <= 5; piece++) {
      await until(() => onProgress.mock.calls.length === piece);
      expect(limits).toHaveLength(1);
      timers.add(limits[0].timer);
      if (piece < 5) response.write(String(piece));
    }
    expect(timers.size).toBe(5);
    response.end();
    expect(await (await download).text()).toBe("01234");
  });

  it("leaves no clock running after it is done, or after it failed", async () => {
    answer = (path, response) => response.writeHead(path === "/bad" ? 404 : 200).end("x");
    await downloadFile(`${base}/a`, "voice model");
    expect(limits).toEqual([]);
    await expect(downloadFile(`${base}/bad`, "voice model")).rejects.toThrow(/answered 404/);
    expect(limits).toEqual([]);
  });
});

describe("a voice from a server that goes quiet", () => {
  const files = (name: string) => ({ modelUrl: `${base}/${name}.onnx`, configUrl: `${base}/${name}.onnx.json` });

  /** The browser's private file system and its locks between tabs, as far as the store uses them. */
  function installBrowser() {
    const store = new Map<string, Blob>();
    let last: Promise<unknown> = Promise.resolve();
    const dir = {
      getFileHandle: async (name: string, options?: { create?: boolean }) => {
        if (!store.has(name) && !options?.create) throw new Error("not found");
        if (!store.has(name)) store.set(name, new Blob([]));
        return {
          getFile: async () => store.get(name)!,
          createWritable: async () => ({
            write: async (blob: Blob) => void store.set(name, blob),
            close: async () => {},
            abort: async () => {},
          }),
        };
      },
      removeEntry: async (name: string) => void store.delete(name),
    };
    vi.stubGlobal("navigator", {
      storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) },
      locks: {
        request: (_name: string, work: () => Promise<unknown>) => {
          const turn = last.then(work);
          last = turn.catch(() => undefined);
          return turn;
        },
      },
    });
    return { store, lockFree: () => last };
  }

  const works = (path: string, response: ServerResponse) =>
    void response.writeHead(200).end(path.endsWith(".json") ? "{}" : Buffer.alloc(1024 * 1024 + 1));

  it.each([
    ["never answers for the config", ".json", false],
    ["never answers for the model", ".onnx", false],
    ["stops halfway through the model", ".onnx", true],
  ])("%s: fails, frees the lock between tabs, and a second try works", async (_case, stuck, halfway) => {
    const browser = installBrowser();
    answer = (path, response) => {
      if (!path.endsWith(stuck)) return works(path, response);
      if (halfway) response.writeHead(200, { "Content-Length": "2000000" }).write("half");
    };
    const voice = files("amy");
    const failed = expect(ensureVoiceStored(voice)).rejects.toThrow(/sent nothing for 30 seconds/);
    await until(() => asked.some((path) => path.endsWith(stuck)));
    quiet();
    await failed;
    await browser.lockFree();
    expect([...browser.store.keys()].filter((name) => name.startsWith("amy"))).toEqual([]);

    answer = works;
    expect(await ensureVoiceStored(voice)).toBe(true);
  });

  it("NavGurukul's voice: a quiet server for the pronunciation data fails the start too", async () => {
    vi.stubGlobal("navigator", {});
    answer = (path, response) => {
      if (!path.endsWith(".bin")) works(path, response);
    };
    const voice = { ...files("own"), soundsUrl: `${base}/own.bin` };
    const failed = expect(openNavgurukulSession(voice, "/ort/")).rejects.toThrow(
      /pronunciation data: the server sent nothing for 30 seconds/,
    );
    // The model and its config have arrived; only the pronunciation data is still waited for.
    await until(() => asked.length === 3 && limits.length === 1);
    quiet();
    await failed;
  });
});
