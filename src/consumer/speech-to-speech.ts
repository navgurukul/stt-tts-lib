/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import { STTLogic } from "../stt/stt-logic.js";
import {
  VADController,
  describeVadFailure,
  type VadFailure,
} from "../stt/vad-controller.js";
import { internalSpeechState } from "../internal/speech-state.js";
import { speechRuntime } from "./runtime.js";
import { trackSynthesis } from "./synthesis-state.js";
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
  SpeechToSpeechVadConfig,
} from "./types.js";

const DEFAULT_MAX_HISTORY_TURNS = 10;
/**
 * Single words that interrupt the assistant on their own. English, and the
 * Hindi equivalents in Devanagari and as the recogniser spells them in
 * Latin letters.
 */
const INTERRUPT_WORDS = [
  "stop",
  "wait",
  "no",
  "hey",
  "hold",
  "pause",
  "रुको",
  "रुकिए",
  "रुक",
  "बस",
  "नहीं",
  "ruko",
  "rukiye",
  "ruk",
  "bas",
  "nahi",
  "nahin",
];

/**
 * How much speech the VAD must hear before it reports that the user is
 * speaking, in a conversation. The VAD's own default of 400 ms never
 * reports a lone "no", "stop" or "wait" (200 to 350 ms of speech), so such
 * a word could neither interrupt the assistant nor start a turn.
 */
const CONVERSATION_MIN_SPEECH_MS = 250;

/** The app's VAD options, with the conversation default filled in. */
export function conversationVadOptions(
  vad: SpeechToSpeechVadConfig | undefined,
): SpeechToSpeechVadConfig {
  return {
    ...vad,
    minSpeechMs: vad?.minSpeechMs ?? CONVERSATION_MIN_SPEECH_MS,
  };
}

/**
 * The words of a transcript, lower-cased, without punctuation. Letters,
 * combining marks and digits of every script are kept: Devanagari words
 * are words too.
 */
function spokenWords(transcript: string): string[] {
  const text = transcript.normalize("NFC").toLowerCase();
  return roughWords(text)
    .map((word) => word.replace(/[^\p{L}\p{M}\p{N}']/gu, ""))
    .filter(Boolean);
}

/**
 * Splits text into words. Chinese, Japanese and Thai are written without
 * spaces, so where the browser can find word boundaries itself it does;
 * otherwise words are what stands between spaces.
 */
function roughWords(text: string): string[] {
  const Segmenter = (
    Intl as unknown as {
      Segmenter?: new (
        locale: undefined,
        options: { granularity: "word" },
      ) => {
        segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }>;
      };
    }
  ).Segmenter;
  const runs = text.trim().split(/\s+/);
  if (!Segmenter) return runs;
  const segmenter = new Segmenter(undefined, { granularity: "word" });
  const words: string[] = [];
  for (const run of runs) {
    // Only for those scripts: elsewhere the segmenter would also split
    // "uh-huh" in two and make a murmur look like a sentence.
    if (!UNSPACED_SCRIPT.test(run)) {
      words.push(run);
      continue;
    }
    let parts = 0;
    for (const part of segmenter.segment(run)) {
      if (part.isWordLike) {
        words.push(part.segment);
        parts += 1;
      }
    }
    if (parts === 0) words.push(run);
  }
  return words;
}

const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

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
 * `stt.mode: "vad"` prepares neural VAD; `"manual"` skips VAD.
 */
export async function initializeSpeechToSpeech(
  config: SpeechToSpeechInitConfig,
): Promise<void> {
  speechRuntime.stsInit = config;

  const { stt, tts } = config;
  const { heuristics, vad: vadOptions, mode, ...sttBase } = stt;
  const sttMode = mode ?? "vad";

  assertFillerLlmConfigured(heuristics);

  initializeSpeechToText({
    language: sttBase.language,
    preserveTranscriptOnStart: sttBase.preserveTranscriptOnStart,
  });
  await initializeTextToSpeech(tts);

  speechRuntime.vad?.destroy();
  speechRuntime.vad = null;
  if (sttMode === "vad") {
    speechRuntime.vad = new VADController(conversationVadOptions(vadOptions));
    await speechRuntime.vad.prepare();
  }
}

/**
 * Conversational STS wiring (VAD → Web Speech → fillers → final → agent TTS).
 *
 * Filler flow (when heuristics enable short/long fillers):
 * 1. `startConversation` — session only; `startTranscription` starts VAD.
 * 2. VAD voice start — start/resume Web Speech; `beginUtteranceFillers()` (not during smart barge).
 * 3. While the user speaks — filler LLM + TTS enqueue audio; playback stays paused (`userSpeaking`).
 * 4. VAD voice end — stop Web Speech; UI `onSpeakingChange(false)`; queue still held until final text.
 * 5. Final transcript — `onFinalTranscript` fires; user-speaking gate opens so queued fillers play;
 *    consumer enqueues agent TTS after that in the same shared queue.
 *
 * Barge-in (`bargeHold`, `bargeTranscriptBaseline`) is separate from fillers.
 * `holdPlaybackUntilFinal` blocks smart barge between VAD end and final delivery.
 *
 * Manual mode (`stt.mode: "manual"`):
 * 1. {@link SpeechToSpeechControls.startConversation} — session only (play agent TTS first).
 * 2. {@link SpeechToSpeechControls.startTranscription} — Web Speech + fillers.
 * 3. {@link SpeechToSpeechControls.pauseTranscription} — finalize utterance → `onFinalTranscript`.
 * 4. {@link SpeechToSpeechControls.resumeTranscription} — next utterance.
 * 5. {@link SpeechToSpeechControls.stopConversation} — teardown.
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
  const manualMode = (stsConfig.stt.mode ?? "vad") === "manual";
  const bargeIn = stsConfig.bargeIn !== false;
  const smartBargeIn = bargeIn && stsConfig.smartBargeIn !== false;
  const maxHistoryTurns =
    heuristics?.maxHistoryTurns ?? DEFAULT_MAX_HISTORY_TURNS;

  let agentState: SpeechToSpeechAgentState = "idle";
  let suppressFinalTranscript = false;
  let conversationActive = false;
  /** `vad` mode: {@link startTranscription} has started the VAD mic pipeline. */
  let vadListeningActive = false;
  /** Manual mode: consumer-open utterance (between resume and pause transcription). */
  let manualTranscriptionOpen = false;
  /** Manual mode: Web Speech active only to detect barge-in during agent playback. */
  let manualBargeListen = false;
  /** Manual mode: next `stt.stop()` should emit {@link onFinalTranscript}. */
  let pendingManualFinal = false;
  /** Manual mode: utterance finalized; waiting for {@link resumeTranscription}. */
  let manualUtteranceFinalized = false;
  /**
   * Manual mode: consumer called {@link startTranscription} this session.
   * Blocks barge-in from opening Web Speech during intro/agent audio before that.
   */
  let manualTranscriptionArmed = false;
  /** Playback is paused while we decide whether this sound is a real interrupt. */
  let bargeHold = false;
  /** Full transcript when smart barge-in started — only count new words as interrupt. */
  let bargeTranscriptBaseline = "";
  /**
   * Clips queued when the interruption began (the paused reply, and any
   * filler left from the turn before). All of them go on a confirmed
   * interrupt; fillers queued after this point are for the new turn.
   */
  let bargeQueuedBefore = 0;
  /** Reply clips queued when the user began to speak (VAD mode). */
  let agentQueueAtVoiceStart = 0;
  /** `onBargeIn` has already fired for the utterance in progress. */
  let bargeInAnnounced = false;
  /** VAD ended but final not yet emitted — keep filler queue paused; suppress playback barge. */
  let holdPlaybackUntilFinal = false;
  /** Consumer paused Web Speech; VAD stays open. */
  let micPaused = false;
  let resumeWebSpeech = false;
  const sdkHistory: SpeechConversationTurn[] = [];

  let micVad: VADController | null = speechRuntime.vad;
  /** Why there is no VAD, when creating it failed. */
  let vadUnavailable: VadFailure | null = null;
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

  const handleInterimTranscript = (text: string) => {
    if (
      manualMode &&
      manualTranscriptionArmed &&
      conversationActive &&
      bargeIn &&
      player.isPlaying() &&
      !holdPlaybackUntilFinal &&
      !manualTranscriptionOpen
    ) {
      const heard = text.trim();
      if (heard && !bargeHold) {
        beginBargeDuringPlayback();
      }
    }
    handlers.onInterimTranscript?.(text);
  };

  const sttInstance = new STTLogic(
    (message, level) => log(message, level),
    (transcript) => {
      if (suppressFinalTranscript) return;
      if (manualMode && !pendingManualFinal && !bargeHold) {
        return;
      }
      pendingManualFinal = false;
      deliverFinalTranscript(transcript);
    },
    {
      continueOnSilence: true,
      language: stsConfig.stt.language,
      preserveTranscriptOnStart: stsConfig.stt.preserveTranscriptOnStart,
      transcriptDedupe: stsConfig.stt.transcriptDedupe,
      cumulativeFinals: stsConfig.stt.cumulativeFinals,
      onError: (error) => handlers.onError?.(error),
      onInterimTranscript: handleInterimTranscript,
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
              const result = await trackSynthesis(() =>
                speechRuntime.tts!.synthesize(text),
              );
              return { audio: result.audio, sampleRate: result.sampleRate };
            }
          : undefined,
    },
  );
  stt = sttInstance;

  speechRuntime.stt = stt;

  const maybeStartManualBargeListen = () => {
    if (!manualMode || !manualTranscriptionArmed || !conversationActive || !bargeIn || micPaused) {
      return;
    }
    if (manualTranscriptionOpen || holdPlaybackUntilFinal) return;
    /** User turn finalized — wait for {@link resumeTranscription}, not barge mic. */
    if (manualUtteranceFinalized) return;
    if (!player.isPlaying() || stt.isListeningActive()) return;
    manualBargeListen = true;
    stt.start({ fillers: false, preserveTranscript: true });
    log("[Manual] Listening for barge-in during playback", "info");
  };

  const maybeStopManualBargeListen = () => {
    if (!manualMode || !manualBargeListen || manualTranscriptionOpen) return;
    if (player.isPlaying() || bargeHold) return;
    if (!stt.isListeningActive()) {
      manualBargeListen = false;
      return;
    }
    suppressFinalTranscript = true;
    stt.stop();
    suppressFinalTranscript = false;
    stt.clearTranscript();
    handlers.onInterimTranscript?.("");
    manualBargeListen = false;
  };

  player.setPlayingChangeCallback((playing) => {
    if (!conversationActive) return;
    if (playing) {
      setAgentState("speaking");
      maybeStartManualBargeListen();
    } else {
      maybeStopManualBargeListen();
      if (agentState === "speaking") {
        setAgentState(manualTranscriptionOpen ? "listening" : "idle");
      }
    }
  });

  const shouldAcceptVadSpeechStart = (): boolean => {
    if (!conversationActive || !vadListeningActive) return false;
    if (player.isPlaying() && !bargeIn) return false;
    return true;
  };

  const extraInterruptWords = Array.isArray(stsConfig.interruptWords)
    ? stsConfig.interruptWords
    : [];
  const interruptWords = new Set<string>();
  for (const entry of [...INTERRUPT_WORDS, ...extraInterruptWords]) {
    if (typeof entry !== "string") continue;
    const words = spokenWords(entry);
    // One word per entry. Two or more words interrupt anyway, and "hold
    // on" must not make a lone "on" an interruption.
    if (words.length === 1) interruptWords.add(words[0]);
  }

  /** A player written against an older version may lack the newer methods. */
  const agentQueueSize = (): number =>
    typeof player.getAgentQueueSize === "function"
      ? player.getAgentQueueSize()
      : 0;
  const discardAgentAudio = (queuedBefore: number) => {
    if (typeof player.discardAgentAudio === "function") {
      player.discardAgentAudio(queuedBefore);
    } else {
      player.discardQueuedBefore(queuedBefore);
    }
  };
  /** The reply is over: tell the app, and stop anything still being synthesised. */
  const announceBargeIn = () => {
    speechRuntime.bargeEpoch += 1;
    bargeInAnnounced = true;
    handlers.onBargeIn?.();
  };

  const isRealInterrupt = (transcript: string): boolean => {
    const words = spokenWords(transcript);
    if (words.length >= 2) return true;
    return words.length === 1 && interruptWords.has(words[0]);
  };

  const resumeAfterFalseBarge = () => {
    suppressFinalTranscript = true;
    if (stt.isListeningActive()) stt.stop();
    suppressFinalTranscript = false;
    stt.clearTranscript();
    handlers.onInterimTranscript?.("");
    bargeHold = false;
    bargeTranscriptBaseline = "";
    // No filler for a turn that did not happen: none still to come, and
    // none of those already queued for it.
    stt.cancelPendingFillers();
    if (typeof player.discardFillers === "function") {
      player.discardFillers(bargeQueuedBefore);
    }
    bargeQueuedBefore = 0;
    internalSpeechState.setSpeaking(false);
    handlers.onSpeakingChange?.(false);
    log("[Barge-in] Not enough speech — resuming audio", "info");
  };

  const confirmBarge = () => {
    bargeHold = false;
    bargeTranscriptBaseline = "";
    // Everything the assistant had queued is now out of date, including
    // what was synthesised while the user was interrupting.
    discardAgentAudio(bargeQueuedBefore);
    bargeQueuedBefore = 0;
    announceBargeIn();
    log(
      "[Barge-in] Interrupt confirmed — agent audio removed, filler queue kept",
      "info",
    );
    manualBargeListen = false;
    manualTranscriptionOpen = false;
    suppressFinalTranscript = false;
    internalSpeechState.setSpeaking(false);
    handlers.onSpeakingChange?.(false);
    if (stt.isListeningActive()) {
      pendingManualFinal = true;
      stt.stop();
    }
  };

  const beginUserUtterance = () => {
    if (!stt.isListeningActive()) {
      stt.start({ fillers: false });
    }
    stt.getFillerManager()?.beginUtteranceFillers();
  };

  const beginBargeDuringPlayback = () => {
    const duringPlayback =
      bargeIn && player.isPlaying() && !holdPlaybackUntilFinal;
    const pausePlayback = duringPlayback && smartBargeIn;
    if (pausePlayback) {
      player.pauseKeepingPosition();
      bargeHold = true;
      bargeTranscriptBaseline = stt.getFullTranscript().trim();
      bargeQueuedBefore = player.getQueueSize();
      log("[Barge-in] Paused audio — listening for a real interrupt", "info");
    } else if (duringPlayback) {
      player.stopAndClear();
      announceBargeIn();
      log("[Barge-in] Stopped audio", "info");
    }
    internalSpeechState.setSpeaking(true);
    handlers.onSpeakingChange?.(true);
    setAgentState("listening");
    holdPlaybackUntilFinal = false;
    if (!stt.isListeningActive()) {
      stt.start({ fillers: false, preserveTranscript: true });
    }
  };

  const beginManualTranscription = (): boolean => {
    if (!manualMode || !conversationActive || micPaused) return false;
    if (manualTranscriptionOpen && stt.isListeningActive()) return false;

    manualBargeListen = false;
    manualUtteranceFinalized = false;
    manualTranscriptionArmed = true;
    manualTranscriptionOpen = true;
    holdPlaybackUntilFinal = false;
    internalSpeechState.setSpeaking(true);
    handlers.onSpeakingChange?.(true);
    setAgentState("listening");

    if (!stt.isListeningActive()) {
      log("[Manual] startTranscription — Web Speech listening", "info");
      stt.start({ fillers: false });
    }
    stt.getFillerManager()?.beginUtteranceFillers();
    return true;
  };

  const finalizeManualUtterance = (): boolean => {
    holdPlaybackUntilFinal = true;
    handlers.onSpeakingChange?.(false);
    manualTranscriptionOpen = false;
    manualBargeListen = false;
    manualUtteranceFinalized = true;

    if (stt.isListeningActive()) {
      log("[Manual] Pausing transcription — emitting final", "info");
      pendingManualFinal = true;
      suppressFinalTranscript = false;
      stt.stop();
    } else {
      pendingManualFinal = true;
      deliverFinalTranscript(stt.getFullTranscript());
      pendingManualFinal = false;
    }
    return true;
  };

  const pauseManualTranscription = (): boolean => {
    if (!manualMode || !conversationActive) return false;

    if (micPaused) {
      micPaused = false;
      handlers.onMicrophonePauseChange?.(false);
      const text = stt.getFullTranscript().trim();
      if (!text && !stt.isListeningActive()) return false;
      return finalizeManualUtterance();
    }

    if (bargeHold) {
      const heard = transcriptSinceBarge();
      if (isRealInterrupt(heard)) confirmBarge();
      else resumeAfterFalseBarge();
      return true;
    }

    const hasTranscript =
      manualTranscriptionOpen ||
      Boolean(stt.getFullTranscript().trim()) ||
      stt.isListeningActive();
    if (!hasTranscript) return false;

    return finalizeManualUtterance();
  };

  const resumeManualTranscription = (): boolean => {
    if (!manualMode || !conversationActive) return false;
    if (micPaused) {
      micPaused = false;
      handlers.onMicrophonePauseChange?.(false);
    }
    if (manualTranscriptionOpen) return false;
    manualUtteranceFinalized = false;
    stt.clearTranscript();
    handlers.onInterimTranscript?.("");
    log("[Manual] Resuming transcription for next utterance", "info");
    return beginManualTranscription();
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

    bargeInAnnounced = false;
    agentQueueAtVoiceStart = agentQueueSize();

    if (
      bargeIn &&
      player.isPlaying() &&
      !holdPlaybackUntilFinal
    ) {
      beginBargeDuringPlayback();
      // An instant barge has just emptied the queue.
      agentQueueAtVoiceStart = agentQueueSize();
      if (!manualMode) {
        beginUserUtterance();
      }
      return;
    }

    internalSpeechState.setSpeaking(true);
    handlers.onSpeakingChange?.(true);
    setAgentState("listening");
    holdPlaybackUntilFinal = false;

    if (!stt.isListeningActive()) {
      log("[VAD] Valid speech — starting Web Speech", "info");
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

    if (
      bargeIn &&
      conversationActive &&
      stt.isListeningActive() &&
      agentQueueSize() > agentQueueAtVoiceStart
    ) {
      // More of the assistant's reply arrived while the user was speaking:
      // the assistant was between two sentences when they began, so
      // nothing was sounding and no interrupt was started.
      const heard = stt.getFullTranscript();
      const interrupts = smartBargeIn
        ? isRealInterrupt(heard)
        : spokenWords(heard).length > 0;
      if (interrupts) {
        discardAgentAudio(0);
        if (!bargeInAnnounced) announceBargeIn();
        log(
          "[Barge-in] Spoke over a reply in progress — its remaining audio removed",
          "info",
        );
      }
      // One ordinary word said into silence is far more likely an answer
      // ("yes", "five") than a noise: it stays a turn of its own, and the
      // reply is left alone, as before.
    }

    holdPlaybackUntilFinal = true;
    handlers.onSpeakingChange?.(false);
    if (!conversationActive || !stt.isListeningActive()) return;

    log("[VAD] Speech ended — stopping Web Speech", "info");
    suppressFinalTranscript = false;
    stt.stop();
  };

  if (!manualMode) {
    try {
      if (!micVad) {
        micVad = new VADController(conversationVadOptions(stsConfig.stt.vad));
        speechRuntime.vad = micVad;
      }
      // `endOfTurn: "smart"`: let the VAD see how long the recogniser has
      // been quiet, so it does not end a turn while words are still arriving.
      micVad.setTranscriptProbe(() => stt.msSinceLastResult());
      vadUnsubs.push(
        micVad.onTurnCheck((event) => {
          if (event.type === "check") {
            const answer =
              event.probability === null
                ? "no answer"
                : `${Math.round(event.probability * 100)}% finished`;
            log(
              `[SmartTurn] ${answer} (${Math.round(event.checkMs)}ms, ${Math.round(event.audioMs)}ms of audio)`,
              "info",
            );
          } else {
            log(
              `[SmartTurn] Turn ended: ${event.reason} after ${Math.round(event.silenceMs)}ms of silence`,
              "info",
            );
          }
          handlers.onTurnCheck?.(event);
        }),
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
        micVad.onError((failure) => {
          // The microphone went away and could not be brought back. Nothing
          // would ever end the turn now, so stop listening and say so. What
          // was heard so far stays in the transcript, as for other errors.
          log(`[VAD] ${failure.message}`, "error");
          vadListeningActive = false;
          bargeHold = false;
          holdPlaybackUntilFinal = false;
          stt.cancelPendingFillers();
          if (stt.isListeningActive()) {
            suppressFinalTranscript = true;
            stt.stop();
            suppressFinalTranscript = false;
          }
          internalSpeechState.setSpeaking(false);
          handlers.onSpeakingChange?.(false);
          if (agentState === "listening") setAgentState("idle");
          handlers.onError?.(failure);
        }),
      );
    } catch (error) {
      vadUnavailable = describeVadFailure(error);
      log(vadUnavailable.message, "error");
      micVad = null;
    }
  } else {
    micVad = null;
  }

  const teardownVad = () => {
    vadUnsubs.forEach((u) => u());
    vadUnsubs.length = 0;
    micVad?.destroy();
    micVad = null;
  };

  const resetSessionFlags = () => {
    bargeHold = false;
    bargeQueuedBefore = 0;
    bargeTranscriptBaseline = "";
    holdPlaybackUntilFinal = false;
    micPaused = false;
    resumeWebSpeech = false;
    manualTranscriptionOpen = false;
    manualBargeListen = false;
    pendingManualFinal = false;
    manualUtteranceFinalized = false;
    manualTranscriptionArmed = false;
    vadListeningActive = false;
  };

  return {
    startConversation: async () => {
      conversationActive = true;
      manualTranscriptionArmed = false;
      manualBargeListen = false;
      stt.cancelPendingFillers();
      if (stt.isListeningActive()) {
        suppressFinalTranscript = true;
        stt.stop();
        suppressFinalTranscript = false;
        stt.clearTranscript();
        handlers.onInterimTranscript?.("");
      }
      setAgentState("idle");
      internalSpeechState.setSpeaking(false);
      log(
        manualMode
          ? "[Manual] Conversation session open — no mic until startTranscription()"
          : "[VAD] Conversation session open — no mic until startTranscription()",
        "info",
      );
    },
    startTranscription: async () => {
      if (!conversationActive) return false;
      if (manualMode) {
        if (manualUtteranceFinalized) {
          stt.clearTranscript();
          handlers.onInterimTranscript?.("");
          manualUtteranceFinalized = false;
        }
        return beginManualTranscription();
      }
      if (!micVad) {
        log(
          "Speech-to-speech VAD is not available. Call initializeSpeechToSpeech() first.",
          "error",
        );
        handlers.onError?.(
          vadUnavailable ?? {
            code: "vad-failed",
            message: "Voice detection is not available.",
          },
        );
        return false;
      }
      if (vadListeningActive) return false;
      const vad = micVad;
      try {
        log("[VAD] Requesting microphone…", "info");
        await vad.start();
        if (!conversationActive || micVad !== vad || !vad.isActive()) {
          // Stopped or destroyed while the browser was asking for the mic.
          if (micVad === vad && !conversationActive) vad.stop();
          log("[VAD] Start cancelled — the conversation was stopped", "info");
          return false;
        }
        vadListeningActive = true;
        setAgentState("listening");
        log(
          "[VAD] Mic active — speak clearly; Web Speech opens after validated speech",
          "info",
        );
        return true;
      } catch (error) {
        const failure = describeVadFailure(error);
        log(`[VAD] ${failure.message}`, "error");
        handlers.onError?.(failure);
        return false;
      }
    },
    pauseTranscription: () =>
      manualMode ? pauseManualTranscription() : false,
    resumeTranscription: () =>
      manualMode ? resumeManualTranscription() : false,
    stopTranscription: () =>
      manualMode ? pauseManualTranscription() : false,
    pauseMicrophone: () => {
      if (!conversationActive || micPaused) return false;
      micPaused = true;
      resumeWebSpeech =
        manualTranscriptionOpen && stt.isListeningActive();
      manualTranscriptionOpen = false;
      bargeHold = false;
      bargeQueuedBefore = 0;
      manualBargeListen = false;
      if (stt.isListeningActive()) {
        stt.pauseMicrophone();
      }
      handlers.onMicrophonePauseChange?.(true);
      log(
        manualMode
          ? "[Mic] Paused — Web Speech stopped, transcript kept (no final)"
          : "[Mic] Paused — Web Speech stopped, VAD still listening, transcript kept",
        "info",
      );
      return true;
    },
    resumeMicrophone: async () => {
      if (!conversationActive || !micPaused) return false;
      micPaused = false;
      if (resumeWebSpeech) {
        if (manualMode) {
          manualUtteranceFinalized = false;
          manualTranscriptionOpen = true;
          stt.resumeMicrophone();
          internalSpeechState.setSpeaking(true);
          handlers.onSpeakingChange?.(true);
          setAgentState("listening");
        } else {
          stt.resumeMicrophone();
        }
      }
      resumeWebSpeech = false;
      handlers.onMicrophonePauseChange?.(false);
      log(
        manualMode
          ? "[Mic] Resumed — Web Speech listening again (same utterance)"
          : "[Mic] Resumed — Web Speech listening again, VAD stayed open",
        "info",
      );
      return true;
    },
    stopConversation: () => {
      conversationActive = false;
      resetSessionFlags();
      stt.cancelPendingFillers();
      suppressFinalTranscript = true;
      if (stt.isListeningActive()) {
        stt.stop();
      }
      suppressFinalTranscript = false;
      micVad?.stop();
      tts.stopSpeaking();
      player.stopAndClear();
      internalSpeechState.setSpeaking(false);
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
      resetSessionFlags();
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
    isTranscriptionActive: () => {
      if (!conversationActive) return false;
      if (manualMode) {
        return manualTranscriptionOpen && !micPaused;
      }
      return vadListeningActive || stt.isListeningActive();
    },
  };
}
