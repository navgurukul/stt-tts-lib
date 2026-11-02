/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import { STTLogic } from "../stt/stt-logic.js";
import { VADController } from "../stt/vad-controller.js";
import { internalSpeechState } from "../internal/speech-state.js";
import { speechRuntime } from "./runtime.js";
import { initializeSpeechToText } from "./speech-to-text.js";
import {
  createTextToSpeechControls,
  initializeTextToSpeech,
} from "./text-to-speech.js";
import { useSharedAudioPlayer } from "./shared-audio-player.js";
import {
  assertFillerLlmConfigured,
  resolveFillerCompletion,
} from "./filler-llm.js";
import type {
  SpeechConversationTurn,
  SpeechToSpeechAgentState,
  SpeechToSpeechControls,
  SpeechToSpeechHandlers,
  SpeechToSpeechInitConfig,
  SpeechToSpeechUseOptions,
} from "./types.js";

const DEFAULT_MAX_HISTORY_TURNS = 10;
const INTERRUPT_WORDS = new Set(["stop", "wait", "no", "hey", "hold"]);

function trimHistory(
  turns: SpeechConversationTurn[],
  maxTurns: number,
): SpeechConversationTurn[] {
  const maxMessages = maxTurns * 2;
  if (turns.length <= maxMessages) return turns;
  return turns.slice(turns.length - maxMessages);
}

/**
 * Preload TTS and store STT + heuristics config for conversational mode.
 * STS always uses neural VAD; final transcripts are emitted on VAD speech end.
 */
export async function initializeSpeechToSpeech(
  config: SpeechToSpeechInitConfig,
): Promise<void> {
  speechRuntime.stsInit = config;

  const { stt, tts } = config;
  const { heuristics, vad: vadOptions, ...sttBase } = stt;

  assertFillerLlmConfigured(heuristics);

  initializeSpeechToText({
    language: sttBase.language,
    preserveTranscriptOnStart: sttBase.preserveTranscriptOnStart,
  });
  await initializeTextToSpeech(tts);

  speechRuntime.vad?.destroy();
  speechRuntime.vad = new VADController(vadOptions);
  await speechRuntime.vad.prepare();
}

/**
 * Conversational STS wiring (VAD → Web Speech → fillers → final → agent TTS).
 *
 * Filler flow (when heuristics enable short/long fillers):
 * 1. `startConversation` — VAD only; Web Speech opens on validated speech.
 * 2. VAD voice start — start/resume Web Speech; `beginUtteranceFillers()` (not during smart barge).
 * 3. While the user speaks — filler LLM + TTS enqueue audio; playback stays paused (`userSpeaking`).
 * 4. VAD voice end — stop Web Speech; UI `onSpeakingChange(false)`; queue still held until final text.
 * 5. Final transcript — `onFinalTranscript` fires; user-speaking gate opens so queued fillers play;
 *    consumer enqueues agent TTS after that in the same shared queue.
 *
 * Barge-in (`bargeHold`, `bargeTranscriptBaseline`) is separate from fillers.
 * `holdPlaybackUntilFinal` blocks smart barge between VAD end and final delivery.
 */
export function createSpeechToSpeechControls(
  handlers: SpeechToSpeechHandlers = {},
  options: SpeechToSpeechUseOptions = {},
): SpeechToSpeechControls {
  const stsConfig = speechRuntime.stsInit;
  if (!stsConfig) {
    throw new Error(
      "Speech-to-speech is not configured. Call initializeSpeechToSpeech() first.",
    );
  }

  const player = options.player ?? useSharedAudioPlayer();
  const tts = createTextToSpeechControls({ player });
  const heuristics = stsConfig.stt.heuristics;
  const bargeIn = stsConfig.bargeIn !== false;
  const smartBargeIn = bargeIn && stsConfig.smartBargeIn !== false;
  const maxHistoryTurns =
    heuristics?.maxHistoryTurns ?? DEFAULT_MAX_HISTORY_TURNS;

  let agentState: SpeechToSpeechAgentState = "idle";
  let suppressFinalTranscript = false;
  let conversationActive = false;
  /** Playback is paused while we decide whether this sound is a real interrupt. */
  let bargeHold = false;
  /** Full transcript when smart barge-in started — only count new words as interrupt. */
  let bargeTranscriptBaseline = "";
  /** Queue length right after pausing agent audio; older clips are dropped on confirmed barge. */
  let bargeAgentQueueLength = 0;
  /** VAD ended but final not yet emitted — keep filler queue paused; suppress playback barge. */
  let holdPlaybackUntilFinal = false;
  /** Consumer paused Web Speech; VAD stays open. */
  let micPaused = false;
  let resumeWebSpeech = false;
  const sdkHistory: SpeechConversationTurn[] = [];

  let micVad: VADController | null = speechRuntime.vad;
  const vadUnsubs: Array<() => void> = [];

  const setAgentState = (state: SpeechToSpeechAgentState) => {
    agentState = state;
    handlers.onAgentStateChange?.(state);
  };

  const log = (message: string, level?: "info" | "error" | "warning") =>
    handlers.onLog?.(message, level);

  const getConversationHistory = (): SpeechConversationTurn[] => {
    const external = handlers.getConversationHistory?.();
    if (external) {
      return trimHistory(external, maxHistoryTurns);
    }
    return [...sdkHistory];
  };

  const appendSdkTurn = (turn: SpeechConversationTurn) => {
    if (handlers.getConversationHistory) return;
    sdkHistory.push(turn);
    const trimmed = trimHistory(sdkHistory, maxHistoryTurns);
    sdkHistory.length = 0;
    sdkHistory.push(...trimmed);
  };

  if (speechRuntime.stt) {
    speechRuntime.stt.destroy();
  }

  let stt: STTLogic;

  const transcriptSinceBarge = (): string => {
    const full = stt.getFullTranscript().trim();
    if (!bargeTranscriptBaseline) return full;
    if (full.startsWith(bargeTranscriptBaseline)) {
      return full.slice(bargeTranscriptBaseline.length).trim();
    }
    return full;
  };

  const deliverFinalTranscript = (transcript: string) => {
    const trimmed = transcript.trim();
    holdPlaybackUntilFinal = false;

    if (!trimmed) {
      internalSpeechState.setSpeaking(false);
      return;
    }

    stt.cancelPendingFillers();
    handlers.onFinalTranscript?.(trimmed);
    appendSdkTurn({ role: "user", content: trimmed });
    stt.clearTranscript();
    internalSpeechState.setSpeaking(false);
  };

  const fillersEnabled =
    heuristics?.shortFillerWords === true ||
    heuristics?.longFillerWords === true;

  if (fillersEnabled) {
    assertFillerLlmConfigured(heuristics);
  }

  const completeFiller = resolveFillerCompletion(heuristics);
  const fillerEndpoint =
    heuristics?.apiEndpoint?.trim() || heuristics?.llmEndpoint?.trim();

  const sttInstance = new STTLogic(
    (message, level) => log(message, level),
    (transcript) => {
      if (suppressFinalTranscript) return;
      deliverFinalTranscript(transcript);
    },
    {
      continueOnSilence: true,
      language: stsConfig.stt.language,
      preserveTranscriptOnStart: stsConfig.stt.preserveTranscriptOnStart,
      onInterimTranscript: handlers.onInterimTranscript,
      enableShortFiller: heuristics?.shortFillerWords ?? false,
      enableLongFiller: heuristics?.longFillerWords ?? false,
      shortFillerDelayMs: heuristics?.shortFillerDelayMs,
      longFillerDelayMs: heuristics?.longFillerDelayMs,
      completeFiller,
      llmApiUrl: completeFiller ? undefined : fillerEndpoint,
      llmApiKey: completeFiller ? undefined : heuristics?.apiKey,
      llmModel: heuristics?.model,
      llmTimeoutMs: heuristics?.fillerRequestTimeoutMs,
      languageHint: heuristics?.languageHint,
      shortFillerPrompt: heuristics?.shortFillerSystemPrompt,
      longFillerPrompt: heuristics?.longFillerSystemPrompt,
      llmSecretKey: heuristics?.secretKey,
      getConversationHistory,
      maxHistoryTurns,
      utteranceTimerMode: "explicit",
      manageInternalSpeechState: false,
      onFillerGenerated: (type, text) => {
        handlers.onFillerGenerated?.(type, text);
      },
      synthesize:
        fillersEnabled && speechRuntime.tts
          ? async (text) => {
              const result = await speechRuntime.tts!.synthesize(text);
              return { audio: result.audio, sampleRate: result.sampleRate };
            }
          : undefined,
    },
  );
  stt = sttInstance;

  speechRuntime.stt = stt;

  player.setPlayingChangeCallback((playing) => {
    if (!conversationActive) return;
    if (playing) {
      setAgentState("speaking");
    } else if (agentState === "speaking") {
      setAgentState("listening");
    }
  });

  const shouldAcceptVadSpeechStart = (): boolean => {
    if (!conversationActive) return false;
    if (player.isPlaying() && !bargeIn) return false;
    return true;
  };

  const isRealInterrupt = (transcript: string): boolean => {
    const words = transcript
      .trim()
      .split(/\s+/)
      .map((word) => word.toLowerCase().replace(/[^a-z']/g, ""))
      .filter(Boolean);
    if (words.length >= 2) return true;
    return words.length === 1 && INTERRUPT_WORDS.has(words[0]);
  };

  const resumeAfterFalseBarge = () => {
    suppressFinalTranscript = true;
    if (stt.isListeningActive()) stt.stop();
    suppressFinalTranscript = false;
    stt.clearTranscript();
    handlers.onInterimTranscript?.("");
    bargeHold = false;
    bargeTranscriptBaseline = "";
    bargeAgentQueueLength = 0;
    internalSpeechState.setSpeaking(false);
    handlers.onSpeakingChange?.(false);
    log("[Barge-in] Not enough speech — resuming audio", "info");
  };

  const confirmBarge = () => {
    bargeHold = false;
    bargeTranscriptBaseline = "";
    player.discardQueuedBefore(bargeAgentQueueLength);
    bargeAgentQueueLength = 0;
    handlers.onBargeIn?.();
    log(
      "[Barge-in] Interrupt confirmed — agent audio removed, filler queue kept",
      "info",
    );
    suppressFinalTranscript = false;
    internalSpeechState.setSpeaking(false);
    handlers.onSpeakingChange?.(false);
    if (stt.isListeningActive()) stt.stop();
  };

  const beginUserUtterance = () => {
    if (!stt.isListeningActive()) {
      stt.start({ fillers: false });
    }
    stt.getFillerManager()?.beginUtteranceFillers();
  };

  const onMicVadVoiceStart = () => {
    const playbackActive = player.isPlaying() || player.getQueueSize() > 0;
    if (micPaused && !playbackActive) return;
    if (!shouldAcceptVadSpeechStart()) return;
    if (micPaused && playbackActive) {
      micPaused = false;
      resumeWebSpeech = false;
      handlers.onMicrophonePauseChange?.(false);
      log(
        "[Mic] Speech over playback — paused audio and opening Web Speech",
        "info",
      );
    }

    const duringPlayback =
      bargeIn && player.isPlaying() && !holdPlaybackUntilFinal;
    const pausePlayback = duringPlayback && smartBargeIn;
    if (pausePlayback) {
      player.pauseKeepingPosition();
      bargeHold = true;
      bargeTranscriptBaseline = stt.getFullTranscript().trim();
      bargeAgentQueueLength = player.getQueueSize();
      log("[Barge-in] Paused audio — listening for a real interrupt", "info");
    } else if (duringPlayback) {
      player.stopAndClear();
      bargeAgentQueueLength = 0;
      handlers.onBargeIn?.();
      log("[Barge-in] Stopped audio", "info");
    }

    internalSpeechState.setSpeaking(true);
    handlers.onSpeakingChange?.(true);
    setAgentState("listening");
    holdPlaybackUntilFinal = false;

    if (!stt.isListeningActive()) {
      log(
        pausePlayback
          ? "[Barge-in] Starting Web Speech"
          : "[VAD] Valid speech — starting Web Speech",
        "info",
      );
    }
    beginUserUtterance();
  };

  const onMicVadVoiceStop = () => {
    if (micPaused) return;
    if (bargeHold) {
      const heard = transcriptSinceBarge();
      if (isRealInterrupt(heard)) confirmBarge();
      else resumeAfterFalseBarge();
      return;
    }

    holdPlaybackUntilFinal = true;
    handlers.onSpeakingChange?.(false);
    if (!conversationActive || !stt.isListeningActive()) return;

    log("[VAD] Speech ended — stopping Web Speech", "info");
    suppressFinalTranscript = false;
    stt.stop();
  };

  try {
    if (!micVad) {
      micVad = new VADController(stsConfig.stt.vad);
      speechRuntime.vad = micVad;
    }
    vadUnsubs.push(
      micVad.onVoiceStart(onMicVadVoiceStart),
      micVad.onVoiceStop(onMicVadVoiceStop),
      micVad.onVoiceMisfire(() => {
        if (micPaused) return;
        if (bargeHold) {
          log("[Barge-in] Misfire — resuming audio", "info");
          resumeAfterFalseBarge();
          return;
        }
        log("[VAD] Misfire (utterance too short) — resetting STT", "warning");
        holdPlaybackUntilFinal = false;
        internalSpeechState.setSpeaking(false);
        handlers.onSpeakingChange?.(false);
        stt.cancelPendingFillers();
        if (stt.isListeningActive()) {
          suppressFinalTranscript = true;
          stt.stop();
          suppressFinalTranscript = false;
          stt.clearTranscript();
        }
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "VAD init failed";
    log(message, "error");
    micVad = null;
  }

  const teardownVad = () => {
    vadUnsubs.forEach((u) => u());
    vadUnsubs.length = 0;
    micVad?.destroy();
    micVad = null;
  };

  return {
    startConversation: async () => {
      if (!micVad) {
        throw new Error(
          "Speech-to-speech VAD is not available. Call initializeSpeechToSpeech() first.",
        );
      }
      conversationActive = true;
      setAgentState("listening");
      try {
        log("[VAD] Requesting microphone…", "info");
        await micVad.start();
        log(
          "[VAD] Mic active — speak clearly; Web Speech opens after validated speech",
          "info",
        );
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "VAD start failed";
        log(message, "error");
        conversationActive = false;
        setAgentState("idle");
        throw error;
      }
    },
    pauseMicrophone: () => {
      if (!conversationActive || micPaused) return false;
      micPaused = true;
      resumeWebSpeech = stt.isListeningActive();
      bargeHold = false;
      bargeAgentQueueLength = 0;
      if (stt.isListeningActive()) {
        stt.pauseMicrophone();
      }
      handlers.onMicrophonePauseChange?.(true);
      log(
        "[Mic] Paused — Web Speech stopped, VAD still listening, transcript kept",
        "info",
      );
      return true;
    },
    resumeMicrophone: async () => {
      if (!conversationActive || !micPaused) return false;
      micPaused = false;
      if (resumeWebSpeech) {
        stt.resumeMicrophone();
      }
      resumeWebSpeech = false;
      handlers.onMicrophonePauseChange?.(false);
      log(
        "[Mic] Resumed — Web Speech listening again, VAD stayed open",
        "info",
      );
      return true;
    },
    stopConversation: () => {
      conversationActive = false;
      bargeHold = false;
      bargeTranscriptBaseline = "";
      bargeAgentQueueLength = 0;
      holdPlaybackUntilFinal = false;
      micPaused = false;
      resumeWebSpeech = false;
      stt.cancelPendingFillers();
      suppressFinalTranscript = true;
      if (stt.isListeningActive()) {
        stt.stop();
      }
      suppressFinalTranscript = false;
      micVad?.stop();
      tts.stopSpeaking();
      setAgentState("idle");
    },
    clearTranscription: () => stt.clearTranscript(),
    setConversationHistory: (turns) => {
      if (handlers.getConversationHistory) return;
      sdkHistory.length = 0;
      sdkHistory.push(...trimHistory(turns, maxHistoryTurns));
      stt.getFillerManager()?.configure({ getConversationHistory });
    },
    appendConversationTurn: (turn) => {
      appendSdkTurn(turn);
      stt.getFillerManager()?.configure({ getConversationHistory });
    },
    destroy: () => {
      conversationActive = false;
      bargeHold = false;
      bargeTranscriptBaseline = "";
      bargeAgentQueueLength = 0;
      holdPlaybackUntilFinal = false;
      micPaused = false;
      resumeWebSpeech = false;
      stt.cancelPendingFillers();
      suppressFinalTranscript = true;
      if (stt.isListeningActive()) {
        stt.stop();
      }
      suppressFinalTranscript = false;
      teardownVad();
      stt.destroy();
      speechRuntime.stt = null;
      player.stopAndClear();
      setAgentState("idle");
    },
    enqueueAudioIntoPlayer: (audio: Float32Array, sampleRate?: number) =>
      player.enqueue(audio, sampleRate),
    startSpeaking: () => player.playAudiosFromQueue(),
    stopSpeaking: () => player.stop(),
    resumeSpeaking: () => player.resume(),
    clearSpeaking: () => player.stopAndClear(),
  };
}
