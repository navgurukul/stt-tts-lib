/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * Piper TTS Synthesizer using @realtimex/piper-tts-web
 * This library handles text-to-phoneme conversion properly using espeak-ng
 *
 * Note: @realtimex/piper-tts-web handles ONNX Runtime configuration internally,
 * so NO separate ort-setup.js is needed!
 */

import { globalSingleton } from "../internal/global-singleton.js";
import { getSpeechLogLevel, logger } from "../internal/logger.js";
import { TtsSession, HF_BASE, PATH_MAP, WASM_BASE } from "@realtimex/piper-tts-web";
import { AudioPlayer, sharedAudioPlayer, type QueuedAudioKind } from "./audio-player";
import { ensureWasmCached, type WasmPaths } from "./wasm-cache.js";
import {
  ensureVoiceStored,
  looksLikeDamagedVoice,
  removeStoredVoice,
  type VoiceFiles,
} from "./voice-store.js";
import { decodePcmWav } from "./wav.js";
import { openNavgurukulSession, type NavgurukulSession } from "./navgurukul-session.js";
import { DEFAULT_VOICE_ID, navgurukulVoice } from "./navgurukul-voices.js";
import { sharedSynthesisWorker, type WorkerVoice } from "./synthesis-worker-client.js";

/** Voices downloaded again on this page because the stored copy would not load. */
const redownloadedVoices = new Set<string>();

export interface PiperSynthesizerConfig {
  /**
   * Voice ID: `"hi_IN-navgurukul-medium"` (the default: Hindi and English,
   * Indian accent) or any voice of the Piper package, such as
   * `"en_US-hfc_female-medium"`.
   */
  voiceId?: string;
  /** Sample rate (default: 22050) */
  sampleRate?: number;
  /** Use shared audio player singleton (default: true) */
  useSharedAudioPlayer?: boolean;
  warmUp?: boolean;
  /**
   * Custom paths for WASM files.  When provided the library will use these
   * URLs directly instead of the CDN, which is useful for self-hosting
   * (e.g. from a `public/piper-wasm/` folder).
   *
   * If omitted the library automatically caches the CDN assets via the
   * Cache API so they are only downloaded once.
   */
  wasmPaths?: WasmPaths;
  /**
   * Disable the automatic Cache API caching of WASM assets.
   * Defaults to `true` (caching enabled).
   */
  enableWasmCache?: boolean;
  /**
   * Called while the voice model is downloaded for the first time (it is
   * stored in the browser afterwards, so later loads do not call this).
   * Use it to show a progress bar: voice models are tens of megabytes.
   */
  onDownloadProgress?: (progress: VoiceDownloadProgress) => void;
  /**
   * Make the voice in a worker, so the page stays free while a sentence is
   * made. Off unless given. Give a function that makes a worker from the
   * package's `speech-to-speech/tts-worker` entry, for example in Vite:
   *
   *     import SpeechWorker from "speech-to-speech/tts-worker?worker";
   *     new TTSLogic({ synthesisWorker: () => new SpeechWorker() });
   *
   * The page has one such worker, made by the first function given; every
   * voice loaded with this option shares it. With it, no voice model is
   * loaded on the page. If the worker cannot start, `initialize()` fails:
   * the library does not fall back to the page's own thread by itself.
   */
  synthesisWorker?: () => Worker;
}

export interface VoiceDownloadProgress {
  /** Bytes received so far. */
  loaded: number;
  /** Total bytes, or 0 when the server did not report a size. */
  total: number;
  /** 0–100, or `null` when the total size is unknown. */
  percent: number | null;
}

export interface SynthesisResult {
  /** Audio data as WAV Blob */
  audioBlob: Blob;
  /** Audio data as Float32Array (for direct playback) */
  audio: Float32Array;
  /** Sample rate */
  sampleRate: number;
  /** Duration in seconds */
  duration: number;
}

/**
 * Where to load ONNX Runtime's WASM binary from when the app did not say.
 *
 * The binary has to be the same version as the onnxruntime-web JavaScript the
 * app installed, so the CDN URL is built from that version rather than fixed.
 */
async function matchingOnnxWasmBase(): Promise<string> {
  try {
    const module = (await import("onnxruntime-web")) as unknown as {
      default?: { env?: { versions?: { web?: string } } };
      env?: { versions?: { web?: string } };
    };
    const version = (module.default ?? module).env?.versions?.web;
    if (version && /^\d+\.\d+\.\d+$/.test(version)) {
      return `https://cdn.jsdelivr.net/npm/onnxruntime-web@${version}/dist/`;
    }
  } catch (error) {
    logger.warn("[TTS] Could not read the onnxruntime-web version:", error);
  }
  return TtsSession.WASM_LOCATIONS.onnxWasm;
}

/**
 * Piper TTS Synthesizer
 * Uses @realtimex/piper-tts-web for proper text-to-speech conversion
 */
export class TTSLogic {
  private config: PiperSynthesizerConfig;
  private ready = false;
  private voiceLoaded = false;
  private audioPlayer?: AudioPlayer;
  private useSharedPlayer: boolean;
  private warmUp: boolean = true;
  private ttsSession: TtsSession | NavgurukulSession | null = null;
  /** The voice in the speech worker, when `synthesisWorker` is given. */
  private workerVoice: WorkerVoice | null = null;
  /** Goes up at every dispose(): a voice that was loading then is not kept. */
  private disposals = 0;

  constructor(config: PiperSynthesizerConfig = {}) {
    this.config = {
      sampleRate: 22050,
      useSharedAudioPlayer: true,
      warmUp: true,
      enableWasmCache: true,
      ...config,
      // After the spread: an app may pass `voiceId: undefined`.
      voiceId: config.voiceId || DEFAULT_VOICE_ID,
    };
    this.useSharedPlayer = this.config.useSharedAudioPlayer !== false;
  }

  /**
   * Set a custom AudioPlayer (disables shared player for this instance)
   */
  setAudioPlayer(player: AudioPlayer): void {
    this.audioPlayer = player;
    this.useSharedPlayer = false;
  }

  /**
   * Add audio to the queue (uses shared player by default, or custom if set)
   */
  addInternalAudioToQueue(
    audio: Float32Array,
    sampleRate?: number,
    kind?: QueuedAudioKind,
  ): void {
    if (this.audioPlayer) {
      // Use custom player if explicitly set
      this.audioPlayer.addAudioIntoQueue(audio, sampleRate, kind);
    } else if (this.useSharedPlayer) {
      // Use shared singleton player
      sharedAudioPlayer.addAudioIntoQueue(audio, sampleRate, kind);
    }
  }

  async warmup(text = "warmup"): Promise<{ synthesized: boolean }> {
    if (!this.voiceLoaded) {
      throw new Error("Voice not loaded. Call initialize() first.");
    }
    try {
      // Not through synthesize(): warmup runs before ready=true.
      if (this.workerVoice) {
        await this.workerVoice.predict(text);
      } else if (this.ttsSession) {
        await this.ttsSession.predict(text);
      } else {
        throw new Error("TtsSession not created yet");
      }
      logger.info("✓ Piper synthesizer warmed up");
      return { synthesized: true };
    } catch (error) {
      throw new Error(`Failed to warm up Piper synthesizer: ${error}`);
    }
  }

  /**
   * Initialize the synthesizer by loading the voice model
   */
  async initialize(): Promise<void> {
    if (this.ready) return;

    const disposalsAtStart = this.disposals;
    const inWorker = Boolean(this.config.synthesisWorker);
    try {
      const voiceId = this.config.voiceId!;
      logger.info("📍 Loading Piper voice:", voiceId);

      const report = (loaded: number, total: number) => {
        const percent = total > 0 ? Math.round((loaded * 100) / total) : null;
        if (percent !== null) {
          logger.info(`⬇️ Downloading: ${percent}%`);
        }
        try {
          this.config.onDownloadProgress?.({ loaded, total, percent });
        } catch (error) {
          logger.warn("[TTS] onDownloadProgress handler threw:", error);
        }
      };

      if (this.config.synthesisWorker) {
        // The worker loads the voice and warms it up, with this same class.
        // Nothing of it is loaded on the page.
        const workerVoice = await sharedSynthesisWorker(this.config.synthesisWorker).open(
          {
            voiceId,
            wasmPaths: this.config.wasmPaths,
            enableWasmCache: this.config.enableWasmCache,
            warmUp: this.config.warmUp,
            logLevel: getSpeechLogLevel(),
          },
          report,
        );
        if (this.disposals !== disposalsAtStart) {
          // dispose() ran while the voice was loading: do not come back to life.
          await workerVoice.dispose();
          throw new Error("it was disposed of while its voice was loading");
        }
        this.workerVoice = workerVoice;
        this.voiceLoaded = true;
        this.ready = true;
        logger.info("✓ Piper synthesizer initialized in the speech worker");
        return;
      }

      // --- Step 1: resolve WASM paths (custom, cached, or CDN) ----------
      let wasmPaths: { onnxWasm: string; piperData: string; piperWasm: string };
      const onnxWasm =
        this.config.wasmPaths?.onnxWasm ?? (await matchingOnnxWasmBase());

      const own = navgurukulVoice(voiceId);
      if (own) {
        // NavGurukul's voices bring their own pronunciation data, so the
        // Piper package's 9 MB of it is not needed.
        this.ttsSession = await openNavgurukulSession(own, onnxWasm, report);
        await this.finishInitialize();
        return;
      }

      if (this.config.wasmPaths) {
        // Consumer provided explicit paths (e.g. self-hosted from public/)
        logger.info("📦 Using custom WASM paths");
        wasmPaths = {
          onnxWasm,
          piperData: this.config.wasmPaths.piperData,
          piperWasm: this.config.wasmPaths.piperWasm,
        };
      } else if (this.config.enableWasmCache !== false) {
        // Use Cache API to persist CDN blobs as Blob URLs
        logger.info("📦 Caching WASM assets via Cache API...");
        const cached = await ensureWasmCached(WASM_BASE);
        wasmPaths = {
          onnxWasm,
          piperData: cached.piperData,
          piperWasm: cached.piperWasm,
        };
      } else {
        // Fall back to default CDN URLs (original behaviour)
        wasmPaths = { ...TtsSession.WASM_LOCATIONS, onnxWasm };
      }

      // --- Step 2: download / cache the voice model --------------------
      // Not the Piper package's own download(): it returns before the files
      // are saved, and a session opened straight after it reads an empty
      // model ("No graph was found in the protobuf" on a first start).
      const path = (PATH_MAP as Record<string, string | undefined>)[voiceId];
      const files: VoiceFiles | null = path
        ? { modelUrl: `${HF_BASE}/${path}`, configUrl: `${HF_BASE}/${path}.json` }
        : null;
      // false: this browser cannot store the voice, so the session fetches it.
      const stored = files ? await ensureVoiceStored(files, report) : false;
      if (stored) logger.info("✓ Voice is stored in this browser");

      // --- Step 3: create TtsSession with resolved WASM paths ----------
      // "local" makes Piper load ONNX Runtime's WASM from `wasmPaths.onnxWasm`.
      // Its default ("cdn") ignores that path and always fetches one fixed
      // runtime version, which fails with "No graph was found in the
      // protobuf" as soon as the installed onnxruntime-web is a different one.
      const openSession = async () => {
        // Piper keeps one session for the whole page. A second one is the
        // first with only its voice id overwritten: the first voice's model
        // stays loaded and goes on speaking. Let go of a session that holds
        // another voice, so that this one loads its own.
        const current = TtsSession._instance as { voiceId?: string } | null;
        if (current && current.voiceId !== voiceId) {
          TtsSession._instance = null;
        }
        this.ttsSession = new TtsSession({
          voiceId: voiceId as any,
          wasmPaths,
          fallbackStrategy: "local",
          progress: stored
            ? undefined
            : (progress) => report(progress?.loaded ?? 0, progress?.total ?? 0),
          logger: (msg) => logger.info(`[piper] ${msg}`),
        });
        await this.ttsSession.waitReady;
      };
      try {
        await openSession();
      } catch (error) {
        if (!files || !stored || !looksLikeDamagedVoice(error)) throw error;
        // The stored files passed the checks but the runtime could not read
        // them. Fetch them again, once per page for a voice: the same error
        // also comes from a runtime that does not match, and downloading the
        // voice again on every attempt would not cure that.
        if (redownloadedVoices.has(voiceId)) throw error;
        redownloadedVoices.add(voiceId);
        logger.warn("[TTS] The stored voice could not be loaded. Downloading it again:", error);
        if (TtsSession._instance === this.ttsSession) TtsSession._instance = null;
        this.ttsSession = null;
        await removeStoredVoice(files);
        await ensureVoiceStored(files, report);
        await openSession();
      }

      await this.finishInitialize();
    } catch (error) {
      // Piper keeps one session for the whole page. Drop a failed one so the
      // next initialize() starts fresh instead of reusing the failure.
      if (this.ttsSession && (TtsSession._instance as unknown) === this.ttsSession) {
        TtsSession._instance = null;
      }
      // A worker voice that loaded after a dispose() is not this object's
      // any more: a later initialize() may already have its own.
      if (!inWorker || this.disposals === disposalsAtStart) {
        this.ttsSession = null;
        this.workerVoice = null;
        this.voiceLoaded = false;
      }
      const prefix = "Failed to initialize Piper synthesizer: ";
      const reason = String(error);
      // The worker runs this same class, so its error already starts this way.
      const said = `Error: ${prefix}`;
      throw new Error(prefix + (reason.startsWith(said) ? reason.slice(said.length) : reason));
    }
  }

  private async finishInitialize(): Promise<void> {
    this.voiceLoaded = true;

    if (this.config.warmUp) {
      const { synthesized } = await this.warmup();
      if (!synthesized) {
        throw new Error(
          "Failed to warm up Piper synthesizer. Please check the voice model and try again."
        );
      }
    }
    this.ready = true;
    logger.info("✓ Piper synthesizer initialized");
  }

  /**
   * Check if the synthesizer is ready
   */
  isReady(): boolean {
    return this.ready;
  }

  /**
   * Synthesize speech from text
   * @param text - Text to convert to speech
   * @returns Audio data as WAV Blob and Float32Array
   */
  async synthesize(text: string): Promise<SynthesisResult> {
    if (!this.ready) {
      throw new Error("Synthesizer not initialized. Call initialize() first.");
    }

    const trimmed = text?.trim();
    if (!trimmed) {
      throw new Error("No text provided for synthesis");
    }

    try {
      // Use TtsSession directly — WASM paths were already resolved during
      // initialize() so Emscripten reads from blob: URLs / local paths
      // instead of re-downloading from the CDN.
      const wavBlob: Blob = await this.predict(trimmed);

      // Convert Blob to Float32Array for direct playback. Piper returns
      // plain PCM WAV, so read it directly; only fall back to the browser's
      // decoder (which needs an AudioContext) for anything unexpected.
      const arrayBuffer = await wavBlob.arrayBuffer();
      const decoded =
        decodePcmWav(arrayBuffer) ??
        (await this.decodeWithAudioContext(arrayBuffer));

      return {
        audioBlob: wavBlob,
        audio: decoded.audio,
        sampleRate: decoded.sampleRate,
        duration: decoded.duration,
      };
    } catch (error) {
      throw new Error(`Synthesis failed: ${error}`);
    }
  }

  /** One sentence as a WAV file, from the worker or from the page's own session. */
  private async predict(text: string): Promise<Blob> {
    if (this.workerVoice) {
      return new Blob([await this.workerVoice.predict(text)], { type: "audio/x-wav" });
    }
    return this.ttsSession!.predict(text);
  }

  private async decodeWithAudioContext(
    arrayBuffer: ArrayBuffer,
  ): Promise<{ audio: Float32Array; sampleRate: number; duration: number }> {
    const audioContext = new (window.AudioContext ||
      (window as any).webkitAudioContext)();
    try {
      const decodedBuffer = await audioContext.decodeAudioData(arrayBuffer);
      return {
        audio: decodedBuffer.getChannelData(0),
        sampleRate: decodedBuffer.sampleRate,
        duration: decodedBuffer.duration,
      };
    } finally {
      void audioContext.close();
    }
  }

  /**
   * Synthesize and return WAV Blob only (faster, no decoding)
   */
  async synthesizeToBlob(text: string): Promise<Blob> {
    if (!this.ready) {
      throw new Error("Synthesizer not initialized. Call initialize() first.");
    }

    const trimmed = text?.trim();
    if (!trimmed) {
      throw new Error("No text provided for synthesis");
    }

    return this.predict(trimmed);
  }

  /**
   * Synthesize text and add to queue (uses shared player by default)
   */
  async synthesizeAndAddToQueue(
    text: string,
    kind?: QueuedAudioKind,
  ): Promise<void> {
    if (!this.audioPlayer && !this.useSharedPlayer) {
      throw new Error("No AudioPlayer set and shared player is disabled");
    }
    const result = await this.synthesize(text);
    this.addInternalAudioToQueue(result.audio, result.sampleRate, kind);
  }

  /**
   * Stop current synthesis (not directly supported, but we can track state)
   */
  stop(): void {
    // Piper doesn't have a stop method, but we track state
    logger.info("Stop requested");
  }

  /**
   * Dispose of the synthesizer and free resources
   */
  async dispose(): Promise<void> {
    this.ready = false;
    this.voiceLoaded = false;
    this.ttsSession = null;
    this.disposals++;
    const workerVoice = this.workerVoice;
    this.workerVoice = null;
    // The worker lets go of this voice; the worker itself stays for the page.
    await workerVoice?.dispose();
    // Note: TtsSession is a singleton in the upstream library so it
    // persists across instances.  We null out our reference to allow GC
    // but the global singleton will remain until the page is reloaded.
  }
}

/**
 * Create and initialize a Piper synthesizer
 */
// export async function createPiperSynthesizer(
//   config: PiperSynthesizerConfig = {}
// ): Promise<PiperSynthesizer> {
//   const synthesizer = new PiperSynthesizer(config);
//   await synthesizer.initialize();
//   return synthesizer;
// }

/**
 * @deprecated Use PiperSynthesizer.synthesize() which handles text-to-phoneme internally
 * This is kept for backwards compatibility but should not be used directly
 */
export function textToPhonemes(_text: string): number[] {
  logger.warn(
    "textToPhonemes is deprecated. Use PiperSynthesizer.synthesize(text) instead."
  );
  return [];
}

// ==========================================================================
// Text cleanup helper
// ==========================================================================

export interface CleanTextOptions {
  /** Strip HTML tags (default: true) */
  stripHtml?: boolean;
  /** Strip common Markdown syntax (default: true) */
  stripMarkdown?: boolean;
  /** Remove emoji characters (default: true) */
  removeEmojis?: boolean;
}

/**
 * Clean arbitrary text before passing it to TTS synthesis.
 * Removes HTML, Markdown formatting, and emoji characters that would
 * otherwise be spoken literally or cause unexpected output.
 *
 * All options default to `true`; pass `false` to disable individual steps.
 *
 * @example
 * const spoken = cleanTextForTTS("**Hello** <b>world</b> 🎉");
 * // → "Hello world"
 */
export function cleanTextForTTS(
  text: string,
  options: CleanTextOptions = {}
): string {
  const {
    stripHtml = true,
    stripMarkdown = true,
    removeEmojis = true,
  } = options;

  let output = text || "";

  if (stripHtml) {
    output = output.replace(/<[^>]*>/g, " ");
  }

  if (stripMarkdown) {
    // Unwrap [label](url) → label
    output = output.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    // Remove common Markdown punctuation characters
    output = output.replace(/[#*_`~>]/g, " ");
    // Collapse repeated whitespace
    output = output.replace(/\s+/g, " ");
  }

  if (removeEmojis) {
    output = output
      .replace(
        /[\p{Emoji_Presentation}\p{Extended_Pictographic}\u200d\ufe0f]/gu,
        ""
      )
      .replace(/\s+/g, " ");
  }

  return output.trim();
}

// ==========================================================================
// TTS Warmup / Prefetch helper
// ==========================================================================

const _prefetchCache = globalSingleton(
  "tts-prefetch",
  () => new Map<string, Promise<boolean>>(),
);

/**
 * Pre-warm a Piper TTS voice so the first `synthesize()` call in user code
 * has minimal latency. Safe to call multiple times — subsequent calls for
 * the same `voiceId` return the cached promise immediately.
 *
 * @param voiceId - Voice ID to warm up (e.g. `"en_US-hfc_female-medium"`)
 * @returns `true` on success, `false` if warmup failed (error is logged)
 *
 * @example
 * // Call early in your app boot, before the user interacts
 * prefetchTTSModel("en_US-hfc_female-medium");
 */
export function prefetchTTSModel(voiceId: string): Promise<boolean> {
  if (!voiceId) return Promise.resolve(false);
  if (_prefetchCache.has(voiceId)) return _prefetchCache.get(voiceId)!;

  const task = (async () => {
    try {
      const tts = new TTSLogic({ voiceId, warmUp: true, useSharedAudioPlayer: false });
      await tts.initialize();
      await tts.dispose();
      logger.info(`[speech-to-speech] TTS prefetch complete for "${voiceId}"`);
      return true;
    } catch (error) {
      logger.error(
        `[speech-to-speech] TTS prefetch failed for "${voiceId}":`,
        error
      );
      return false;
    }
  })();

  _prefetchCache.set(voiceId, task);
  return task;
}
