/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import { logger } from "../internal/logger.js";
import { TTSLogic } from "../tts/piper-synthesizer.js";
import { DEFAULT_VOICE_ID, navgurukulVoice } from "../tts/navgurukul-voices.js";
import { ensureWasmCached } from "../tts/wasm-cache.js";
import { cancelPendingSpeech, speechRuntime } from "./runtime.js";
import { trackSynthesis } from "./synthesis-state.js";
import { useSharedAudioPlayer } from "./shared-audio-player.js";
import type {
  SharedAudioPlayer,
  TextToSpeechControls,
  TextToSpeechInitConfig,
} from "./types.js";

function splitIntoSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?;।॥])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Download voice model and WASM assets. Call early (e.g. on app load) before `useTextToSpeech`.
 */
export async function initializeTextToSpeech(
  config: TextToSpeechInitConfig,
): Promise<void> {
  // A voice in the speech worker stays there until it is let go of. One
  // made on the page needs nothing: it goes when nothing refers to it.
  const previous = speechRuntime.ttsInit?.synthesisWorker ? speechRuntime.tts : null;
  speechRuntime.ttsInit = config;

  const player = useSharedAudioPlayer();
  const playerConfig: {
    autoPlay: boolean;
    sampleRate?: number;
    volume?: number;
  } = {
    autoPlay: config.autoPlay ?? true,
  };
  if (config.sampleRate !== undefined) {
    playerConfig.sampleRate = config.sampleRate;
  }
  if (config.volume !== undefined) {
    playerConfig.volume = config.volume;
  }
  player.configure(playerConfig);

  // Self-hosted `wasmPaths` are passed to Piper as they are, so there is
  // nothing to pre-cache for them. The CDN files go through the Cache API.
  // With `synthesisWorker` the worker fetches and keeps what it needs itself.
  if (
    config.enableWasmCache !== false &&
    !config.wasmPaths &&
    !config.synthesisWorker &&
    !navgurukulVoice(config.voiceId || DEFAULT_VOICE_ID)
  ) {
    await ensureWasmCached();
  }

  if (speechRuntime.tts) {
    speechRuntime.tts = null;
  }
  void previous?.dispose().catch(() => undefined);

  speechRuntime.tts = new TTSLogic({
    voiceId: config.voiceId,
    wasmPaths: config.wasmPaths,
    enableWasmCache: config.enableWasmCache,
    onDownloadProgress: config.onDownloadProgress,
    synthesisWorker: config.synthesisWorker,
    sampleRate: config.sampleRate,
    useSharedAudioPlayer: true,
    warmUp: true,
  });

  await speechRuntime.tts.initialize();
  speechRuntime.ttsReady = true;
}

export async function prefetchTextToSpeechAssets(
  config: Pick<
    TextToSpeechInitConfig,
    "wasmPaths" | "enableWasmCache" | "synthesisWorker"
  > & {
    voiceId?: string;
  } = {},
): Promise<void> {
  if (config.voiceId && navgurukulVoice(config.voiceId)) {
    // Uses none of the Piper package's WASM files.
  } else if (config.wasmPaths) {
    // Piper loads self-hosted files straight from these URLs, so warm the
    // browser's HTTP cache rather than holding unused blob copies in memory.
    const urls = [config.wasmPaths.piperData, config.wasmPaths.piperWasm];
    await Promise.all(
      urls.map((url) =>
        fetch(url)
          .then((res) => res.arrayBuffer())
          .catch(() => undefined),
      ),
    );
  } else if (config.enableWasmCache !== false) {
    await ensureWasmCached();
  }

  if (config.voiceId && config.synthesisWorker) {
    // Loaded and warmed up where the speech will be made, with the same
    // files the app will use; nothing of the voice is loaded on the page.
    const tts = new TTSLogic({
      voiceId: config.voiceId,
      wasmPaths: config.wasmPaths,
      enableWasmCache: config.enableWasmCache,
      synthesisWorker: config.synthesisWorker,
      warmUp: true,
      useSharedAudioPlayer: false,
    });
    try {
      await tts.initialize();
      await tts.dispose();
    } catch (error) {
      // As without the worker: a failed prefetch is logged, not thrown.
      logger.error(
        `[speech-to-speech] TTS prefetch in the speech worker failed for "${config.voiceId}":`,
        error,
      );
    }
  } else if (config.voiceId) {
    const { prefetchTTSModel } = await import("../tts/piper-synthesizer.js");
    await prefetchTTSModel(config.voiceId);
  }
}

export function createTextToSpeechControls(options?: {
  player?: SharedAudioPlayer;
}): TextToSpeechControls {
  const player = options?.player ?? useSharedAudioPlayer();

  const requireTts = (): TTSLogic => {
    if (!speechRuntime.tts || !speechRuntime.ttsReady) {
      throw new Error(
        "Text-to-speech is not ready. Call initializeTextToSpeech() first.",
      );
    }
    return speechRuntime.tts;
  };

  return {
    isReady: () => speechRuntime.ttsReady,
    speak: async (text: string) => {
      const tts = requireTts();
      const epoch = speechRuntime.bargeEpoch;
      const result = await trackSynthesis(() => tts.synthesize(text));
      // The user interrupted, or speech was stopped, while this was being
      // synthesised.
      if (speechRuntime.bargeEpoch !== epoch) return;
      player.enqueue(result.audio, result.sampleRate);
    },
    speakSentences: async (text: string, signal?: AbortSignal) => {
      const tts = requireTts();
      const sentences = splitIntoSentences(text);
      const chunks = sentences.length > 0 ? sentences : [text.trim()];
      // An interruption, or a stop, ends this reply even if the app passed
      // no signal, or does not abort it in onBargeIn.
      const epoch = speechRuntime.bargeEpoch;
      const interrupted = () =>
        signal?.aborted || speechRuntime.bargeEpoch !== epoch;
      for (const sentence of chunks) {
        if (interrupted()) return;
        if (!sentence) continue;
        const result = await trackSynthesis(() => tts.synthesize(sentence));
        if (interrupted()) return;
        player.enqueue(result.audio, result.sampleRate);
      }
    },
    stopSpeaking: () => {
      cancelPendingSpeech();
      player.stopAndClear();
    },
  };
}

export function useTextToSpeech(options?: {
  player?: SharedAudioPlayer;
}): TextToSpeechControls {
  return createTextToSpeechControls(options);
}
