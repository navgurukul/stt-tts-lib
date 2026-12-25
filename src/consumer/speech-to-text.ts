/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import { STTLogic } from "../stt/stt-logic.js";
import { speechRuntime } from "./runtime.js";
import type {
  SpeechToTextControls,
  SpeechToTextHandlers,
  SpeechToTextInitConfig,
} from "./types.js";

const defaultSttInit: SpeechToTextInitConfig = {
  continueOnSilence: true,
  silenceThresholdMs: 1500,
  language: "en-US",
};

/**
 * Store STT configuration. Call before `useSpeechToText` (or before starting STS).
 * Lightweight — no microphone access until `startTranscription()`.
 */
export function initializeSpeechToText(
  config: SpeechToTextInitConfig = {},
): void {
  speechRuntime.sttInit = { ...defaultSttInit, ...config };
}

function buildSttInstance(handlers: SpeechToTextHandlers): STTLogic {
  const init = { ...defaultSttInit, ...speechRuntime.sttInit };

  const stt = new STTLogic(
    (message, level) => handlers.onLog?.(message, level),
    (transcript) => handlers.onFinalTranscript?.(transcript),
    {
      continueOnSilence: init.continueOnSilence,
      silenceThresholdMs: init.silenceThresholdMs,
      preserveTranscriptOnStart: init.preserveTranscriptOnStart,
      language: init.language,
      transcriptDedupe: init.transcriptDedupe,
      cumulativeFinals: init.cumulativeFinals,
      onDeviceRecognition: init.onDeviceRecognition,
      onDeviceQuality: init.onDeviceQuality,
      onDevicePackWaitMs: init.onDevicePackWaitMs,
      microphone: init.microphone,
      microphoneConstraints: init.microphoneConstraints,
      onError: (error) => handlers.onError?.(error),
      onRecognitionSetup: (setup) => handlers.onRecognitionSetup?.(setup),
      onListeningReady: (info) => handlers.onListeningReady?.(info),
      onListeningInterrupted: () => handlers.onListeningInterrupted?.(),
      onInterimTranscript: handlers.onInterimTranscript,
      enableShortFiller: false,
      enableLongFiller: false,
    },
  );

  if (handlers.onWordsUpdate) {
    stt.setWordsUpdateCallback(handlers.onWordsUpdate);
  }

  if (handlers.onSpeakingChange) {
    stt.setVadCallbacks(
      () => handlers.onSpeakingChange?.(true),
      () => handlers.onSpeakingChange?.(false),
    );
  }

  return stt;
}

/**
 * Imperative STT controls (used by React hook and vanilla apps).
 */
export function createSpeechToTextControls(
  handlers: SpeechToTextHandlers = {},
): SpeechToTextControls {
  if (!speechRuntime.sttInit) {
    speechRuntime.sttInit = { ...defaultSttInit };
  }

  if (speechRuntime.stt) {
    speechRuntime.stt.destroy();
  }

  speechRuntime.stt = buildSttInstance(handlers);
  const stt = speechRuntime.stt;

  return {
    startTranscription: () => stt.start(),
    stopTranscription: () => {
      stt.stop();
      return stt.getFullTranscript();
    },
    pauseMicrophone: () => stt.pauseMicrophone(),
    resumeMicrophone: () => stt.resumeMicrophone(),
    clearTranscription: () => stt.clearTranscript(),
    destroyTranscription: () => {
      stt.destroy();
      // A later consumer may have put its own recogniser here.
      if (speechRuntime.stt === stt) speechRuntime.stt = null;
    },
    getTranscript: () => stt.getFullTranscript(),
    isListening: () => stt.isListeningActive(),
  };
}

/**
 * @deprecated Prefer `createSpeechToTextControls` or the React hook from `speech-to-speech`.
 */
export function useSpeechToText(
  handlers: SpeechToTextHandlers = {},
): SpeechToTextControls {
  return createSpeechToTextControls(handlers);
}
