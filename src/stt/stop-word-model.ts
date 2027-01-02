/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import { TINYASR_WORKER_SOURCE } from "./tinyasr-worker-source.js";

/**
 * A small speech model that says which words are in a short sound. An
 * experiment, off unless the app turns it on (`stopWordModel`).
 *
 * Why this exists. Chrome's recogniser seldom writes one short word said
 * over the assistant's voice, so a lone "stop" does not stop a reply. This
 * model runs in the page (WebAssembly, in a worker of its own) and is given
 * one short sound at a time. It writes down whatever it hears; a sound that
 * is a stop word and nothing else is what matters here.
 *
 * The model is TinyASR's (github.com/dkaraush/tinyasr, Apache 2.0), one
 * file for a language or a few. Nothing is fetched until `load()` is
 * called: then the engine (about 1 MB) and the model (32 to 35 MB) come
 * from the addresses the app gives, and the browser keeps both, so later
 * visits do not download them again. The engine also wants the voice
 * detector's model, which the page has already.
 *
 * It decides nothing. What is done about a word is for whoever asks.
 */

/** A check that has no answer after this long is given up. */
const CHECK_TIMEOUT_MS = 3000;

/** The language the model writes. Its file must know it. */
export type StopWordModelLanguage = "en" | "hi";

/**
 * The stop words that count, in English. These three were measured; the
 * conversation's other stop words (`hey`, `hold`, `pause`) were not.
 */
export const STOP_WORD_MODEL_WORDS: readonly string[] = ["stop", "wait", "no"];

/**
 * The stop words that count, in Hindi: the conversation's own, with the
 * spellings the model uses, and the English three as it writes them in
 * Hindi letters. Scored on computer voices only.
 */
export const STOP_WORD_MODEL_WORDS_HI: readonly string[] = [
  "रुको", "रूको", "रुकिए", "रुकिये", "रूकिए", "रुक", "बस", "नहीं", "नही",
  "स्टॉप", "वेट", "नो",
];

/**
 * Words the engine is told to expect, for Hindi. Without them it wrote a
 * computer voice's "रुको" as other words in 3 of 6 clips, with them in none.
 */
const HINDI_HINT = "रुको रुकिए बस नहीं स्टॉप वेट नो";

/** What a stop-word model has to be able to do. A test or an app may bring its own. */
export interface StopWordModel {
  /** Fetch and start the model. Rejects when it cannot be loaded. */
  load(): Promise<void>;
  /**
   * The words in this sound, in order, in small letters and without
   * punctuation; none for a sound with no word in it. 16 kHz samples from
   * -1 to 1. One call at a time.
   */
  check(audio: Float32Array): Promise<string[]>;
  /** Free the model. It cannot be used afterwards. */
  destroy(): void;
}

/** The parts of a `Worker` used here. */
export interface StopWordModelWorker {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

export interface TinyasrStopWordModelOptions {
  /** Where the model file is: one of TinyASR's `.tzf.gz` files. */
  modelUrl: string;
  /** Where TinyASR's WebAssembly engine is, without threads: `tinyasr-relaxed.wasm` or `tinyasr.wasm`. */
  engineUrl: string;
  /** Where the voice detector's model is: `silero_vad_v5.onnx`, which the library serves for itself. */
  vadModelUrl: string;
  /** @default "en" */
  language?: StopWordModelLanguage;
  /** Stand-in for the worker: for tests. */
  createWorker?: () => StopWordModelWorker;
}

/**
 * A sound that is nothing but stop words ("stop", "no no"): the words,
 * joined. Anything else, also a stop word with another word next to it,
 * is null.
 */
export function loneStopWord(words: readonly string[], maxRepeats = 3): string | null {
  if (words.length < 1 || words.length > maxRepeats) return null;
  const isStopWord = (word: string) =>
    STOP_WORD_MODEL_WORDS.includes(word) || STOP_WORD_MODEL_WORDS_HI.includes(word);
  return words.every(isStopWord) ? words.join(" ") : null;
}

/** "No, wait..." as the words no and wait. Vowel signs belong to their letters. */
export function wordsOfText(text: string): string[] {
  return (
    text
      .normalize("NFC")
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu) ?? []
  );
}

/** The library's worker, from a blob. The page's rules (CSP) must allow `worker-src blob:`. */
function startWorker(): StopWordModelWorker {
  const url = URL.createObjectURL(
    new Blob([TINYASR_WORKER_SOURCE], { type: "text/javascript" }),
  );
  try {
    return new Worker(url) as unknown as StopWordModelWorker;
  } finally {
    // The worker has its source once it is made.
    URL.revokeObjectURL(url);
  }
}

/** A worker made from a blob has no address of its own to go by. */
function fullAddress(url: string): string {
  return typeof document === "undefined" ? url : new URL(url, document.baseURI).href;
}

type WorkerMessage =
  | { type: "ready" }
  | { type: "failed"; message: string }
  | { type: "heard"; id: number; text: string }
  | { type: "error"; id: number; message: string };

/** The built-in model. Nothing is fetched before `load()`. */
export function createTinyasrStopWordModel(
  options: TinyasrStopWordModelOptions,
): StopWordModel {
  const language = options.language ?? "en";
  let worker: StopWordModelWorker | null = null;
  let loading: Promise<void> | null = null;
  let failLoading: ((error: Error) => void) | null = null;
  let ready = false;
  let destroyed = false;
  let lastId = 0;
  const waiting = new Map<
    number,
    { resolve: (words: string[]) => void; reject: (error: Error) => void }
  >();

  const failAll = (error: Error) => {
    failLoading?.(error);
    for (const check of [...waiting.values()]) check.reject(error);
  };

  const load = (): Promise<void> => {
    if (destroyed) return Promise.reject(new Error("The stop-word model was destroyed."));
    loading ??= new Promise<void>((resolve, reject) => {
      failLoading = reject;
      const made = (options.createWorker ?? startWorker)();
      worker = made;
      made.onmessage = (event) => {
        const message = event.data as WorkerMessage;
        if (message.type === "ready") {
          ready = true;
          resolve();
        } else if (message.type === "failed") {
          reject(new Error(message.message));
        } else if (message.type === "heard") {
          waiting.get(message.id)?.resolve(wordsOfText(message.text));
        } else {
          waiting.get(message.id)?.reject(new Error(message.message));
        }
      };
      made.onerror = (event) => {
        failAll(new Error(event.message || "The stop-word model's worker could not run."));
      };
      made.postMessage({
        type: "load",
        modelUrl: fullAddress(options.modelUrl),
        engineUrl: fullAddress(options.engineUrl),
        vadModelUrl: fullAddress(options.vadModelUrl),
        language,
        hint: language === "hi" ? HINDI_HINT : "",
      });
    });
    return loading;
  };

  const check = (audio: Float32Array): Promise<string[]> => {
    const current = worker;
    if (!current || !ready) return Promise.reject(new Error("The stop-word model is not loaded."));
    return new Promise<string[]>((resolve, reject) => {
      const id = ++lastId;
      const settle = () => {
        clearTimeout(timer);
        waiting.delete(id);
      };
      const timer = setTimeout(() => {
        settle();
        reject(new Error(`No answer from the stop-word model in ${CHECK_TIMEOUT_MS} ms.`));
      }, CHECK_TIMEOUT_MS);
      waiting.set(id, {
        resolve: (words) => {
          settle();
          resolve(words);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      });
      // Copied, not handed over: the sound is still the caller's.
      current.postMessage({ type: "check", id, audio });
    });
  };

  const destroy = () => {
    destroyed = true;
    ready = false;
    worker?.terminate();
    worker = null;
    failAll(new Error("The stop-word model was destroyed."));
  };

  return { load, check, destroy };
}
