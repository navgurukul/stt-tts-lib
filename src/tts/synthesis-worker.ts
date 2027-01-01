/**
 * The speech worker's script: `speech-to-speech/tts-worker`.
 *
 * An app makes a worker from this file and hands it to the library with the
 * `synthesisWorker` option. The voice is then loaded and speech is made
 * here, with the same code as on the page, and the page stays free.
 *
 * Imported anywhere else (a page, Node) it does nothing.
 */

import { setSpeechLogLevel } from "../internal/logger.js";
import { TTSLogic } from "./piper-synthesizer.js";
import { createSynthesisWorkerHost } from "./synthesis-worker-host.js";
import type {
  SynthesisWorkerReply,
  SynthesisWorkerRequest,
} from "./synthesis-worker-protocol.js";

type WorkerScope = {
  postMessage: (message: SynthesisWorkerReply, transfer?: Transferable[]) => void;
  addEventListener: (
    type: "message",
    listener: (event: { data: SynthesisWorkerRequest }) => void,
  ) => void;
};

const scope = globalThis as unknown as WorkerScope & {
  WorkerGlobalScope?: unknown;
  window?: unknown;
};

if (typeof scope.WorkerGlobalScope !== "undefined" && typeof scope.window === "undefined") {
  const handle = createSynthesisWorkerHost({
    createVoice: (config, onProgress) => {
      if (config.logLevel) setSpeechLogLevel(config.logLevel);
      return new TTSLogic({
        voiceId: config.voiceId,
        wasmPaths: config.wasmPaths,
        enableWasmCache: config.enableWasmCache,
        warmUp: config.warmUp,
        useSharedAudioPlayer: false,
        onDownloadProgress: ({ loaded, total }) => onProgress(loaded, total),
      });
    },
    post: (reply, transfer) => scope.postMessage(reply, transfer),
    isolated: () => (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated,
  });
  scope.addEventListener("message", (event) => void handle(event.data));
}

export {};
