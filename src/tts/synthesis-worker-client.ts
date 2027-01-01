/**
 * The page's side of the speech worker: sends requests, pairs each answer
 * with its request, and fails every waiting request if the worker dies.
 */

import { globalSingleton } from "../internal/global-singleton.js";
import { logger } from "../internal/logger.js";
import type {
  SynthesisWorkerReply,
  SynthesisWorkerRequest,
  WorkerVoiceConfig,
} from "./synthesis-worker-protocol.js";

/** One voice loaded in the worker. */
export interface WorkerVoice {
  /** One sentence as a WAV file's bytes. */
  predict(text: string): Promise<ArrayBuffer>;
  /** Lets go of the voice in the worker. The worker itself stays. */
  dispose(): Promise<void>;
}

type Answer = { wav?: ArrayBuffer; isolated?: boolean };

type Waiting = {
  resolve: (reply: Answer) => void;
  reject: (error: Error) => void;
};

type RequestBody = SynthesisWorkerRequest extends infer R
  ? R extends { id: number }
    ? Omit<R, "id">
    : never
  : never;

/** How long a new worker has to answer the first message. */
const START_TIMEOUT_MS = 30_000;

/**
 * A worker's base address is its script, not the page. An address such as
 * `/ort/` or `piper/piper.wasm` is made absolute on the page, so it means
 * the same thing in the worker.
 */
function absolute(url: string): string {
  try {
    const page = globalThis as {
      document?: { baseURI?: string };
      location?: { href?: string };
    };
    // As the page itself reads a relative address: a <base> tag counts.
    const base = page.document?.baseURI || page.location?.href;
    return base ? new URL(url, base).href : url;
  } catch {
    return url;
  }
}

export class SynthesisWorkerClient {
  private nextId = 1;
  private nextKey = 1;
  private readonly waiting = new Map<number, Waiting>();
  private readonly progress = new Map<string, (loaded: number, total: number) => void>();
  private failure: Error | null = null;
  /** The worker has answered the first message: its script runs. */
  private up = false;
  private readonly onDead?: () => void;
  /** Settles when the worker has answered the first message, or failed to. */
  private readonly started: Promise<void>;

  constructor(
    private readonly worker: Worker,
    options: { onDead?: () => void; startTimeoutMs?: number } = {},
  ) {
    this.onDead = options.onDead;
    worker.addEventListener("message", (event: MessageEvent) =>
      this.receive(event.data as SynthesisWorkerReply),
    );
    // Before the first answer an error means the worker never came up: fail
    // everything, so initialize() ends. After it, an uncaught error in the
    // worker is logged and no more, as the same error on the page would be
    // (the Piper package's loader can throw inside a callback and carry on).
    worker.addEventListener("error", (event: ErrorEvent) => {
      const what = event.message || "its script could not be loaded, or it threw";
      if (this.up) {
        logger.error("[TTS] An error in the speech worker:", what);
        return;
      }
      // Chrome says nothing about why. Missing headers look like a missing file.
      const isolated = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
      const hint =
        !event.message && isolated
          ? ". This page is cross-origin isolated: the worker's file needs the same COOP and COEP headers"
          : "";
      this.die(new Error(`The speech worker did not start: ${what}${hint}`));
    });
    worker.addEventListener("messageerror", () => {
      const what = "it sent a message that could not be read";
      if (this.up) logger.error(`[TTS] The speech worker: ${what}`);
      else this.die(new Error(`The speech worker did not start: ${what}`));
    });

    // A script that loads but is not the library's worker never answers, and
    // no event says so. Without this, initialize() would wait for ever.
    const startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
    const timer = setTimeout(
      () =>
        this.die(
          new Error(
            `The speech worker did not answer within ${Math.round(startTimeoutMs / 1000)} s. ` +
              'Is it made from "speech-to-speech/tts-worker"?',
          ),
        ),
      startTimeoutMs,
    );
    this.started = this.ask({ op: "hello" }).then(
      ({ isolated }) => {
        clearTimeout(timer);
        this.up = true;
        const page = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
        if (page === true && isolated === false) {
          logger.warn(
            "[TTS] The speech worker is not cross-origin isolated though the page is: " +
              "the voice will run on one thread and speech will come later. " +
              "Serve the worker's file with the same COOP and COEP headers as the page.",
          );
        }
      },
      (error) => {
        clearTimeout(timer);
        throw error;
      },
    );
    // Reported to whoever opens a voice, not as an unhandled rejection.
    this.started.catch(() => undefined);
  }

  /** True once the worker has failed to start. Every request then fails at once. */
  get dead(): boolean {
    return this.failure !== null;
  }

  /** Loads a voice in the worker. Resolves when it is ready to speak. */
  async open(
    config: WorkerVoiceConfig,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<WorkerVoice> {
    await this.started;
    const key = `voice-${this.nextKey++}`;
    if (onProgress) this.progress.set(key, onProgress);
    const wasmPaths = config.wasmPaths
      ? {
          ...config.wasmPaths,
          ...(config.wasmPaths.onnxWasm
            ? { onnxWasm: absolute(config.wasmPaths.onnxWasm) }
            : {}),
          piperData: absolute(config.wasmPaths.piperData),
          piperWasm: absolute(config.wasmPaths.piperWasm),
        }
      : undefined;
    try {
      await this.ask({ op: "init", key, config: { ...config, wasmPaths } });
    } finally {
      // Progress is reported only while the voice loads.
      this.progress.delete(key);
    }
    return {
      predict: async (text) => {
        const { wav } = await this.ask({ op: "predict", key, text });
        if (!wav) throw new Error("The speech worker answered without sound");
        return wav;
      },
      dispose: async () => {
        // Nothing the caller could do about it: a worker that is gone has
        // nothing left to let go of, and a live one keeps a small object.
        await this.ask({ op: "dispose", key }).catch((error) =>
          logger.debug("[TTS] The speech worker did not let go of a voice:", error),
        );
      },
    };
  }

  private ask(request: RequestBody): Promise<Answer> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ ...request, id });
      } catch (error) {
        this.waiting.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private receive(reply: SynthesisWorkerReply): void {
    if (!reply || typeof reply !== "object") return;
    if ("progress" in reply) {
      const { key, loaded, total } = reply.progress;
      this.progress.get(key)?.(loaded, total);
      return;
    }
    const waiting = this.waiting.get(reply.id);
    if (!waiting) return;
    this.waiting.delete(reply.id);
    if (reply.ok === true) waiting.resolve({ wav: reply.wav, isolated: reply.isolated });
    else waiting.reject(new Error(reply.error));
  }

  private die(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    this.progress.clear();
    for (const { reject } of waiting) reject(error);
    try {
      this.worker.terminate();
    } catch {
      // Already gone.
    }
    this.onDead?.();
  }
}

const shared = () =>
  globalSingleton("tts-synthesis-worker", () => ({
    client: null as SynthesisWorkerClient | null,
  }));

/**
 * The page's one speech worker, made by the first function given. Every
 * voice the page loads with the option shares it, so no model is loaded
 * twice. A worker that failed to start is forgotten: the next call makes a new one.
 */
export function sharedSynthesisWorker(createWorker: () => Worker): SynthesisWorkerClient {
  const holder = shared();
  if (!holder.client) {
    const client: SynthesisWorkerClient = new SynthesisWorkerClient(createWorker(), {
      onDead: () => {
        if (holder.client === client) holder.client = null;
      },
    });
    holder.client = client;
  }
  return holder.client;
}
