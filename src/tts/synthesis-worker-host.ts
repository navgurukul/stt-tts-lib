/**
 * The worker's side: loads voices and makes speech when the page asks.
 * Kept apart from the worker's script so it can be tested without a worker.
 */

import type {
  SynthesisWorkerReply,
  SynthesisWorkerRequest,
  WorkerVoiceConfig,
} from "./synthesis-worker-protocol.js";

/** The part of `TTSLogic` the worker uses. */
export interface VoiceInWorker {
  initialize(): Promise<void>;
  synthesizeToBlob(text: string): Promise<Blob>;
  dispose(): Promise<void>;
}

export interface SynthesisWorkerHostDeps {
  createVoice: (
    config: WorkerVoiceConfig,
    onProgress: (loaded: number, total: number) => void,
  ) => VoiceInWorker;
  post: (reply: SynthesisWorkerReply, transfer?: Transferable[]) => void;
  /** The worker's own `crossOriginIsolated`: without it the voice runs on one thread. */
  isolated?: () => boolean | undefined;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Returns the function that answers one request from the page. It never throws. */
export function createSynthesisWorkerHost(
  deps: SynthesisWorkerHostDeps,
): (request: SynthesisWorkerRequest) => Promise<void> {
  const voices = new Map<string, { voice: VoiceInWorker; ready: Promise<void> }>();

  return async (request) => {
    const { id } = request;
    try {
      if (request.op === "hello") {
        deps.post({ id, ok: true, isolated: deps.isolated?.() });
        return;
      }
      const { key } = request;

      if (request.op === "init") {
        const voice = deps.createVoice(request.config, (loaded, total) =>
          deps.post({ progress: { key, loaded, total } }),
        );
        const ready = voice.initialize();
        // A request for speech that arrives before the voice is loaded waits
        // for this; the failure is reported once, by the `init` answer below.
        ready.catch(() => undefined);
        voices.set(key, { voice, ready });
        try {
          await ready;
        } catch (error) {
          if (voices.get(key)?.voice === voice) voices.delete(key);
          throw error;
        }
        deps.post({ id, ok: true });
        return;
      }

      if (request.op === "predict") {
        const entry = voices.get(key);
        if (!entry) {
          throw new Error("This voice is not loaded in the speech worker");
        }
        await entry.ready;
        const wav = await (await entry.voice.synthesizeToBlob(request.text)).arrayBuffer();
        // Handed over, not copied: a sentence is some hundreds of kilobytes.
        deps.post({ id, ok: true, wav }, [wav]);
        return;
      }

      if (request.op === "dispose") {
        const entry = voices.get(key);
        voices.delete(key);
        await entry?.voice.dispose();
        deps.post({ id, ok: true });
        return;
      }

      // A page and a worker of different versions: say so, change nothing.
      throw new Error(
        `The speech worker does not know the request "${(request as { op?: unknown }).op}"`,
      );
    } catch (error) {
      deps.post({ id, ok: false, error: messageOf(error) });
    }
  };
}
