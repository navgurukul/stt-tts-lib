/**
 * What the page and the speech worker say to each other. Everything here
 * crosses to another thread, so it is plain data only.
 */

import type { SpeechConsoleLogLevel } from "../internal/logger.js";
import type { WasmPaths } from "./wasm-cache.js";

/** What the worker needs to load a voice. */
export interface WorkerVoiceConfig {
  voiceId?: string;
  wasmPaths?: WasmPaths;
  enableWasmCache?: boolean;
  warmUp?: boolean;
  /** The page's log level, so the worker's console says as much as the page's. */
  logLevel?: SpeechConsoleLogLevel;
}

/** `key` names one voice the page loaded. `id` pairs an answer with its request. */
export type SynthesisWorkerRequest =
  /** Sent first: answered as soon as the worker's script runs. */
  | { id: number; op: "hello" }
  | { id: number; op: "init"; key: string; config: WorkerVoiceConfig }
  | { id: number; op: "predict"; key: string; text: string }
  | { id: number; op: "dispose"; key: string };

export type SynthesisWorkerReply =
  /** `isolated`, in the answer to "hello": the worker's own `crossOriginIsolated`. */
  | { id: number; ok: true; wav?: ArrayBuffer; isolated?: boolean }
  | { id: number; ok: false; error: string }
  /** The voice's first download, while `init` is still being answered. */
  | { progress: { key: string; loaded: number; total: number } };
