/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import type { STTLogic } from "../stt/stt-logic.js";
import type { VADController } from "../stt/vad-controller.js";
import type { TTSLogic } from "../tts/piper-synthesizer.js";
import { globalSingleton } from "../internal/global-singleton.js";
import { resetSynthesisState } from "./synthesis-state.js";
import type {
  SpeechToSpeechInitConfig,
  SpeechToTextInitConfig,
  TextToSpeechInitConfig,
} from "./types.js";

export interface SpeechRuntime {
  sttInit: SpeechToTextInitConfig | null;
  ttsInit: TextToSpeechInitConfig | null;
  stsInit: SpeechToSpeechInitConfig | null;
  stt: STTLogic | null;
  tts: TTSLogic | null;
  ttsReady: boolean;
  vad: VADController | null;
  /**
   * Counts confirmed interruptions, and stops asked for by the app.
   * `speak` and `speakSentences` note it when they start and queue nothing
   * once it has moved on: a reply that was still being synthesised when
   * the user interrupted, or when speech was stopped, is out of date.
   */
  bargeEpoch: number;
}

export const speechRuntime: SpeechRuntime = globalSingleton<SpeechRuntime>(
  "runtime",
  () => ({
    sttInit: null,
    ttsInit: null,
    stsInit: null,
    stt: null,
    tts: null,
    ttsReady: false,
    vad: null,
    bargeEpoch: 0,
  }),
);

/**
 * Speech was stopped: whatever `speak` or `speakSentences` is still
 * synthesising must not reach the queue afterwards. Clearing the queue is
 * not enough, because the sentence being made is not in it yet.
 */
export function cancelPendingSpeech(): void {
  speechRuntime.bargeEpoch += 1;
}

export function resetSpeechRuntime(): void {
  if (speechRuntime.stt) {
    try {
      speechRuntime.stt.destroy();
    } catch {
      /* ignore */
    }
  }
  speechRuntime.stt = null;
  // A voice in the speech worker stays there until it is let go of.
  if (speechRuntime.ttsInit?.synthesisWorker) {
    void speechRuntime.tts?.dispose().catch(() => undefined);
  }
  speechRuntime.tts = null;
  speechRuntime.ttsReady = false;
  speechRuntime.vad?.destroy();
  speechRuntime.vad = null;
  speechRuntime.sttInit = null;
  speechRuntime.ttsInit = null;
  speechRuntime.stsInit = null;
  resetSynthesisState();
}
