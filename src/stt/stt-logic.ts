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

import { logger } from "../internal/logger.js";
import {
  appendFinalSegment,
  composeTranscriptText,
  extendsText,
  type TranscriptDedupeMode,
} from "./transcript-merge.js";
import {
  getOnDeviceRecognitionStatus,
  installOnDeviceRecognition,
  supportsRecognitionAudioTrack,
  type OnDeviceRecognitionMode,
  type OnDeviceRecognitionQuality,
  type OnDeviceRecognitionStatus,
} from "./recognition-capabilities.js";
import { internalSpeechState } from "../internal/speech-state";
import { FillerManager, FillerConfig } from "../tts/filler-manager";

// Public callback/type aliases kept for backward compatibility with STTLogic API
export type WordUpdateCallback = (words: string[]) => void;
export type MicTimeUpdateCallback = (ms: number) => void;
export type RestartMetricsCallback = (
  count: number,
  lastDuration: number | null,
) => void;
export type VadCallbacks = {
  onSpeechStart?: () => void;
  onSpeechEnd?: () => void;
};

type LogCallback = (
  message: string,
  type?: "info" | "error" | "warning",
) => void;
type TranscriptCallback = (transcript: string) => void;

interface SpeechRecognitionEvent extends Event {
  results: SpeechRecognitionResultList;
  resultIndex: number;
}

interface SpeechRecognitionErrorEvent extends Event {
  error: string;
}

/**
 * Why speech recognition stopped and could not be restarted.
 *
 * `code` is the Web Speech error name (`"not-allowed"`, `"audio-capture"`,
 * `"network"`, …) or `"start-failed"` when the browser refused to start.
 */
export interface SpeechRecognitionFailure {
  code: string;
  message: string;
}

/** Errors the browser will keep returning however often we retry. */
const FATAL_RECOGNITION_ERRORS = new Set([
  "not-allowed",
  "service-not-allowed",
  "audio-capture",
  "language-not-supported",
  "bad-grammar",
]);

/** Errors that are part of normal listening and never count as failures. */
const BENIGN_RECOGNITION_ERRORS = new Set(["no-speech"]);

/** Give up after this many errors in a row from sessions that barely ran. */
const MAX_CONSECUTIVE_ERRORS = 5;
/** A session that ran at least this long counts as having worked. */
const HEALTHY_SESSION_MS = 5000;

function describeRecognitionError(code: string): string {
  switch (code) {
    case "not-allowed":
      return "Microphone permission was denied.";
    case "service-not-allowed":
      return "Speech recognition is blocked in this browser or page.";
    case "audio-capture":
      return "No working microphone was found.";
    case "language-not-supported":
      return "The selected language is not supported by speech recognition.";
    case "network":
      return "Speech recognition could not reach the network.";
    case "start-failed":
      return "Speech recognition could not be started.";
    case "on-device-unavailable":
      return "On-device speech recognition is not available for this language in this browser.";
    default:
      return `Speech recognition failed (${code}).`;
  }
}

/** Which microphone feed recognition listens to. */
export type RecognitionMicrophone = "browser" | "managed";

/** What a listening session ended up using. See `onRecognitionSetup`. */
export interface RecognitionSetup {
  /** Speech is turned into text on this device, not by a web service. */
  onDevice: boolean;
  /**
   * State of the on-device language pack when listening started, or
   * `"off"` when `onDeviceRecognition` was not asked for.
   */
  onDeviceStatus: OnDeviceRecognitionStatus | "off";
  /**
   * `"browser"`: the browser's own microphone feed. `"managed"`: a feed the
   * library opened, with echo cancellation on.
   */
  microphone: RecognitionMicrophone;
}

/** Passed to `onListeningReady`. */
export interface ListeningReadyInfo {
  /**
   * Milliseconds the browser was not listening: from `start()` or a resume,
   * or for a silent restart from the moment the previous session ended, to
   * the browser reporting that it is listening. Speech during this time is
   * not heard.
   */
  delayMs: number;
  /**
   * True when this is one of the silent restarts the library does while
   * listening carries on, false after `start()` or a resume.
   */
  restart: boolean;
  /** Speech is turned into text on this device, not by a web service. */
  onDevice: boolean;
}

/** How long `"prefer"` waits for a language pack before using the default. */
const PREFER_INSTALL_WAIT_MS = 1500;

/**
 * A managed microphone feed that has produced this many empty final results
 * and no text at all is treated as not working in this browser.
 */
const MANAGED_FEED_EMPTY_FINALS_LIMIT = 2;

const DEFAULT_MICROPHONE_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

export interface ResetSTTOptions {
  /**
   * @deprecated No longer used. Silent session rotation is now driven purely
   *             by the browser's own `end` event — the library never forces a
   *             rotation on a timer. This option is accepted for API
   *             compatibility and otherwise ignored.
   */
  sessionDurationMs?: number;
  /**
   * @deprecated No longer used. The interim → final promotion is now handled
   *             per-result via the Web Speech `isFinal` flag. Kept for API
   *             compatibility.
   */
  interimSaveIntervalMs?: number;
  preserveTranscriptOnStart?: boolean;

  // Filler word configuration
  /** Enable short filler (default: false) */
  enableShortFiller?: boolean;
  /** Enable long filler (default: false) */
  enableLongFiller?: boolean;
  /** Delay before short filler in ms (default: 5000) */
  shortFillerDelayMs?: number;
  /** Delay before long filler in ms (default: 10000) */
  longFillerDelayMs?: number;
  /** Fallback short filler if LLM fails */
  shortFillerFallback?: string;
  /** Fallback long filler if LLM fails */
  longFillerFallback?: string;
  /** Callback when filler is generated */
  onFillerGenerated?: (type: "short" | "long", text: string) => void;
  synthesize?: (
    text: string,
  ) => Promise<{ audio: Float32Array; sampleRate: number }>;

  // LLM Configuration for dynamic fillers
  completeFiller?: FillerConfig["completeFiller"];
  /** @deprecated Use `completeFiller` */
  llmApiUrl?: string;
  /** @deprecated Use `completeFiller` */
  llmApiKey?: string;
  /** LLM Model name (default: "deepseek-chat") */
  llmModel?: string;
  /** LLM request timeout in ms (default: 3000) */
  llmTimeoutMs?: number;
  /** Language hint for LLM (e.g., "English", "Hindi") */
  languageHint?: string;
  shortFillerPrompt?: string;
  longFillerPrompt?: string;
  llmSecretKey?: string;
  getConversationHistory?: () => {
    role: "user" | "assistant";
    content: string;
  }[];
  maxHistoryTurns?: number;
  utteranceTimerMode?: "speechState" | "explicit";
  /**
   * When `false`, STT will not toggle `internalSpeechState` on interim/final
   * results (STS/VAD should drive speaking state instead).
   */
  manageInternalSpeechState?: boolean;

  /**
   * Called on every recognition update (interim AND final) with the current
   * full live transcript (committed + current session finals + in-flight
   * partial). Useful for real‑time UI updates.
   *
   * This fires continuously in BOTH modes (continueOnSilence true or false)
   * and is NEVER suppressed during silent session rotations, so the UI
   * always reflects the actual text the user has spoken so far.
   */
  onInterimTranscript?: (text: string) => void;

  /**
   * Controls when the final `onTranscript` callback fires.
   *
   * - `true` (default) — "continuous / manual-stop" mode. The library keeps
   *   listening until the consumer explicitly calls `stop()`. `onTranscript`
   *   is fired exactly ONCE, on stop, with the full accumulated transcript.
   *   Internal Web Speech session rotations (the ~60s browser timeout or any
   *   forced restart) are fully silent: `onTranscript` is NOT fired and the
   *   in-memory transcript is preserved across the restart.
   *
   * - `false` — "silence-triggered" mode. The library watches for user
   *   silence; once the user has been silent for `silenceThresholdMs`, the
   *   final transcript is emitted via `onTranscript` and listening is
   *   stopped automatically.
   *
   * In BOTH modes, `onInterimTranscript` is invoked live throughout.
   */
  continueOnSilence?: boolean;

  /**
   * Silence duration (ms) after which the transcript is auto-emitted and
   * listening is stopped. Only used when `continueOnSilence` is `false`.
   * Default: 1500ms.
   */
  silenceThresholdMs?: number;

  /** BCP-47 tag for Web Speech API (default: `en-US`). */
  language?: string;

  /**
   * Where the browser turns speech into text. Default `"off"`: the browser
   * decides, which in Chrome means a web service. `"prefer"` processes on
   * the device when the browser and language allow it and otherwise behaves
   * like `"off"`. `"require"` never lets audio leave the device: if
   * on-device recognition is not possible, listening fails with
   * `on-device-unavailable`.
   *
   * The first use of a language needs a one-time language pack download,
   * which browsers only start from a click or key press, so call
   * `start()` from one.
   */
  onDeviceRecognition?: OnDeviceRecognitionMode;
  /** Passed to the browser when checking for and installing the pack. */
  onDeviceQuality?: OnDeviceRecognitionQuality;
  /**
   * With `onDeviceRecognition: "prefer"`: how long `start()` waits for the
   * language pack before this session falls back to the browser's default
   * recogniser (the download carries on, and a later `start()` uses the
   * pack). Default 1500. `0` never waits: a session is then on-device only
   * when the browser already reports the pack as available, and a browser
   * may report an installed pack as "downloadable" until it has been asked
   * for. A larger value keeps more first sessions on the device at the cost
   * of a slower first start. Ignored by `"require"`, which always waits.
   */
  onDevicePackWaitMs?: number;

  /**
   * Experimental. Which microphone feed recognition listens to. Default
   * `"browser"`: the browser opens its own feed, which the page cannot
   * configure. `"managed"`: the library opens the microphone with echo
   * cancellation, noise suppression and gain control, and gives that feed
   * to recognition. The feed is closed on `stop()` and kept while paused.
   *
   * It only takes effect together with on-device recognition
   * (`onDeviceRecognition: "prefer"` or `"require"`, and a session that is
   * actually on-device) on desktop Chrome or Edge 135+. Chrome's web
   * service returns empty text for a supplied feed (Chrome 159, Windows),
   * so in every other case the browser's own microphone is used.
   * `onRecognitionSetup` reports which one a session got.
   */
  microphone?: "browser" | "managed";
  /** Overrides the audio constraints used by `microphone: "managed"`. */
  microphoneConstraints?: MediaTrackConstraints;
  /**
   * Called with what listening is actually using (on-device or not, which
   * microphone feed): once when it is first known, then only when it changes.
   */
  onRecognitionSetup?: (setup: RecognitionSetup) => void;
  /**
   * Called each time the browser reports that it has actually started
   * listening: after `start()`, after a resume, and after each silent
   * restart. `start()` returns before this, and a browser can take a while
   * to get there (on-device recognition in Chrome has taken about three
   * seconds), so show "listening" from this callback, not from `start()`.
   * Not called if listening is stopped before the browser gets there.
   */
  onListeningReady?: (info: ListeningReadyInfo) => void;
  /**
   * Called when the browser stops listening although listening is meant to
   * carry on: its session ended and the library is opening the next one.
   * Nothing is heard until the next `onListeningReady`. Not called for
   * `stop()`, a pause or a failure, which the app already knows about.
   */
  onListeningInterrupted?: () => void;

  /**
   * How repeated text is handled when the transcript is assembled.
   * Default `"boundary"`: only text repeated across a recognition restart is
   * removed, so words said twice on purpose are kept. `"aggressive"` restores
   * the behaviour up to 1.0.10 (every repeated word or phrase is collapsed).
   */
  transcriptDedupe?: TranscriptDedupeMode;

  /**
   * For a browser that repeats everything said so far in each new final
   * result ("hello", "hello how", "hello how are"): a final that begins with
   * the whole of the previous one replaces it. Default `false`, because a
   * speaker who starts again with the same words sends the same results and
   * would lose them. Chrome 158 on Android does not need it (measured on an
   * emulator). If a browser does, the log says so once: "Final results look
   * cumulative".
   */
  cumulativeFinals?: boolean;

  /**
   * Called when recognition stops and cannot continue: the microphone was
   * denied or is missing, the language is unsupported, or the browser kept
   * failing. Listening is already stopped when this fires, `onTranscript` is
   * not called, and the text heard so far is still available from
   * `getFullTranscript()`.
   */
  onError?: (error: SpeechRecognitionFailure) => void;
}

// Alias to match previous public surface
export type STTLogicOptions = ResetSTTOptions;

/**
 * Web Speech recognition with silent session restarts.
 *
 * Exported to consumers as `STTLogic`. Not the same class as the
 * `ResetSTTLogic` exported from `speech-to-speech/stt` (a small silence /
 * utterance-length timer in `reset-stt-logic.ts`); the shared name is
 * historical.
 */
export class ResetSTTLogic {
  private recognition: any;
  private isListening: boolean = false;
  private onLog: LogCallback;
  private onTranscript: TranscriptCallback;
  private onWordsUpdate: WordUpdateCallback | null = null;
  private onMicTimeUpdate: MicTimeUpdateCallback | null = null;
  private onRestartMetrics: RestartMetricsCallback | null = null;
  private options: {
    sessionDurationMs: number;
    interimSaveIntervalMs: number;
    preserveTranscriptOnStart: boolean;
    continueOnSilence: boolean;
    silenceThresholdMs: number;
    language: string;
  };

  private micOnTime: number = 0;
  private sessionDuration: number = 30000;
  private lastTickTime: number = 0;
  private micTimeInterval: number | null = null;
  private restartCount: number = 0;
  private isRestarting: boolean = false;
  private isRecognitionRunning: boolean = false;
  private onInterimTranscriptCallback?: (text: string) => void;

  // ---------------------------------------------------------------------------
  // Transcript model (dedup-safe, restart-safe)
  //
  // committedTranscript  - text committed from prior recognition sessions,
  //                        never re-emitted or re-processed.
  // currentSessionFinals - final result segments of the ACTIVE session,
  //                        indexed by SpeechRecognitionResult order.
  // currentInterim       - the trailing in-flight partial of the ACTIVE
  //                        session (not yet final).
  // processedFinalCount  - number of SpeechRecognitionResult entries in the
  //                        current session already ingested as final. Used to
  //                        avoid double-counting the same final result that
  //                        appears on every subsequent `result` event.
  // ---------------------------------------------------------------------------
  private committedTranscript: string = "";
  private currentSessionFinals: string[] = [];
  private currentInterim: string = "";
  private processedFinalCount: number = 0;

  private heardWords: string[] = []; // kept for backward-compat (onWordsUpdate)

  // Silence detection (for continueOnSilence === false)
  private lastResultTime: number = 0;
  private silenceAutoStopScheduled: boolean = false;

  private resultHandler?: (e: Event) => void;
  private errorHandler?: (e: Event) => void;
  private endHandler?: (e?: Event) => void;
  private startHandler?: (e?: Event) => void;
  private sessionId: number = 0;
  private awaitingRestartFirstResultId: number | null = null;
  private lastWasFinal: boolean = false;
  private restartMetrics: Record<
    number,
    {
      requestedAt: number;
      stopAt?: number;
      startAttemptAt?: number;
      startedAt?: number;
      firstResultAt?: number;
    }
  > = {};
  private isAutoRestarting: boolean = false;
  private onUserSpeechStart?: () => void;
  private onUserSpeechEnd?: () => void;
  private fillerManager: FillerManager | null = null;
  private utteranceTimerMode: "speechState" | "explicit" = "speechState";
  private manageInternalSpeechState = true;
  /** Web Speech held without emitting a final transcript. */
  private micPaused = false;
  /** Win/Linux Chromium often stop emitting results mid-utterance without firing `end`. */
  private needsFreezeGuard =
    /windows|linux/i.test(navigator.userAgent);
  private transcriptDedupe: TranscriptDedupeMode = "boundary";
  private onErrorCallback?: (error: SpeechRecognitionFailure) => void;
  /** See {@link ResetSTTOptions.cumulativeFinals}. */
  private cumulativeFinals = false;
  /** Finals in a row that each began with the whole of the one before. */
  private extendingFinalsRun = 0;
  private cumulativeHintLogged = false;
  /**
   * True from the moment we stop a browser session until it reports `end`
   * (or a new one starts). Results in that window belong to text that was
   * already committed, so they are dropped instead of being counted twice.
   */
  private ignoreStaleResults = false;
  /**
   * The active session was opened by a silent restart rather than by the
   * consumer. Only such a session is checked for text that repeats the end
   * of what was already committed.
   */
  private sessionFollowsSilentRestart = false;
  private consecutiveErrors = 0;
  private browserSessionStartedAt = 0;
  /** `start()` threw during a silent restart; retry once the old session ends. */
  private restartStartFailed = false;
  /** The session opened by the restart in flight has been started. */
  private restartSessionStarted = false;
  /** That session ended before the restart finished; restart once more. */
  private restartAgain = false;
  private onDeviceMode: OnDeviceRecognitionMode = "off";
  private onDeviceQuality?: OnDeviceRecognitionQuality;
  private onDeviceStatus: OnDeviceRecognitionStatus | "off" = "off";
  private usingOnDevice = false;
  /** `"prefer"` hit an on-device failure; the default is used from then on. */
  private onDeviceFellBack = false;
  private microphoneMode: "browser" | "managed" = "browser";
  private microphoneConstraints: MediaTrackConstraints =
    DEFAULT_MICROPHONE_CONSTRAINTS;
  /** No text has come from the managed feed since this `start()`. */
  private managedFeedHeardText = false;
  private managedFeedEmptyFinals = 0;
  /** The browser returned no text for the managed feed; stop offering it. */
  private managedFeedUnusable = false;
  private managedStream: MediaStream | null = null;
  private managedTrack: MediaStreamTrack | null = null;
  private managedTrackRequest: Promise<MediaStreamTrack | null> | null = null;
  /** Bumped on release so a microphone request still in flight is dropped. */
  private microphoneEpoch = 0;
  private microphoneInUse: RecognitionMicrophone = "browser";
  private onRecognitionSetupCallback?: (setup: RecognitionSetup) => void;
  private onListeningReadyCallback?: (info: ListeningReadyInfo) => void;
  private onListeningInterruptedCallback?: () => void;
  private preferPackWaitMs = PREFER_INSTALL_WAIT_MS;
  /** The browser has reported `start` for the open session and not `end`. */
  private browserSessionLive = false;
  /** `stop()` was called on the browser session and its `end` is still due. */
  private browserSessionClosing = false;
  /** A `start()`, resume or restart is waiting for the browser's `start`. */
  private readyPending = false;
  private readyRequestedAt = 0;
  private readyIsRestart = false;
  /** The last set-up reported, so the callback only fires on a change. */
  private lastReportedSetup = "";
  /** Identifies the latest `start()`; older asynchronous set-ups give up. */
  private startGeneration = 0;
  /** Non-zero while a `start()` is still setting up before its session opens. */
  private preparingGeneration = 0;
  private lastResultTimestamp: number = 0;
  private freezeCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionStartTime: number = 0;
  private static readonly FREEZE_RESTART_STALL_MS = 2000;

  constructor(
    onLog: LogCallback,
    onTranscript: TranscriptCallback,
    options: ResetSTTOptions = {},
  ) {
    this.onLog = onLog;
    this.onTranscript = onTranscript;
    this.options = {
      sessionDurationMs: options.sessionDurationMs ?? 30000,
      interimSaveIntervalMs: options.interimSaveIntervalMs ?? 5000,
      preserveTranscriptOnStart: options.preserveTranscriptOnStart ?? false,
      continueOnSilence: options.continueOnSilence ?? true,
      silenceThresholdMs: Math.max(200, options.silenceThresholdMs ?? 1500),
      language: options.language ?? "en-US",
    };
    this.sessionDuration = this.options.sessionDurationMs;
    this.onInterimTranscriptCallback = options.onInterimTranscript;
    this.utteranceTimerMode = options.utteranceTimerMode ?? "speechState";
    this.manageInternalSpeechState = options.manageInternalSpeechState !== false;
    this.transcriptDedupe = options.transcriptDedupe ?? "boundary";
    this.cumulativeFinals = options.cumulativeFinals === true;
    this.onErrorCallback = options.onError;
    this.onDeviceMode = options.onDeviceRecognition ?? "off";
    this.onDeviceQuality = options.onDeviceQuality;
    this.microphoneMode = options.microphone ?? "browser";
    this.microphoneConstraints =
      options.microphoneConstraints ?? DEFAULT_MICROPHONE_CONSTRAINTS;
    this.onRecognitionSetupCallback = options.onRecognitionSetup;
    this.onListeningReadyCallback = options.onListeningReady;
    this.onListeningInterruptedCallback = options.onListeningInterrupted;
    const packWait = options.onDevicePackWaitMs;
    if (typeof packWait === "number" && Number.isFinite(packWait) && packWait >= 0) {
      this.preferPackWaitMs = packWait;
    }

    // Initialize filler manager if any filler is enabled
    if (options.enableShortFiller || options.enableLongFiller) {
      this.fillerManager = new FillerManager({
        enableShortFiller: options.enableShortFiller,
        enableLongFiller: options.enableLongFiller,
        shortFillerDelayMs: options.shortFillerDelayMs,
        longFillerDelayMs: options.longFillerDelayMs,
        shortFillerFallback: options.shortFillerFallback,
        longFillerFallback: options.longFillerFallback,
        completeFiller: options.completeFiller,
        llmApiUrl: options.llmApiUrl,
        llmApiKey: options.llmApiKey,
        llmModel: options.llmModel,
        llmTimeoutMs: options.llmTimeoutMs,
        languageHint: options.languageHint,
        shortFillerPrompt: options.shortFillerPrompt,
        longFillerPrompt: options.longFillerPrompt,
        llmSecretKey: options.llmSecretKey,
        getConversationHistory: options.getConversationHistory,
        maxHistoryTurns: options.maxHistoryTurns,
        onFillerGenerated: options.onFillerGenerated,
        synthesize: options.synthesize,
        utteranceTimerMode: options.utteranceTimerMode,
      });
      this.onLog(
        `[STTLogic] Filler manager initialized (short: ${
          options.enableShortFiller
        }, long: ${options.enableLongFiller}, LLM: ${
          options.completeFiller || options.llmApiUrl
            ? "configured"
            : "disabled"
        })`,
        "info",
      );
    }

    const SpeechRecognitionAPI =
      (window as any).SpeechRecognition ||
      (window as any).webkitSpeechRecognition;

    if (!SpeechRecognitionAPI) {
      this.onLog("Speech Recognition API not supported", "error");
      throw new Error("Speech Recognition API not available");
    }

    this.recognition = new SpeechRecognitionAPI();
    this.setupRecognition();
  }

  public setWordsUpdateCallback(callback: WordUpdateCallback): void {
    this.onWordsUpdate = callback;
  }

  public setMicTimeUpdateCallback(callback: MicTimeUpdateCallback): void {
    this.onMicTimeUpdate = callback;
  }

  public setRestartMetricsCallback(callback: RestartMetricsCallback): void {
    this.onRestartMetrics = callback;
  }

  public setVadCallbacks(
    onSpeechStart?: () => void,
    onSpeechEnd?: () => void,
  ): void {
    this.onUserSpeechStart = onSpeechStart || undefined;
    this.onUserSpeechEnd = onSpeechEnd || undefined;
  }

  public getSessionDurationMs(): number {
    return this.sessionDuration;
  }

  public isInAutoRestart(): boolean {
    return this.isAutoRestarting;
  }

  public isListeningActive(): boolean {
    return this.isListening;
  }

  public getFullTranscript(): string {
    return this.composeTranscript(true);
  }

  public clearTranscript(): void {
    this.committedTranscript = "";
    this.currentSessionFinals = [];
    this.currentInterim = "";
    this.processedFinalCount = 0;
    this.heardWords = [];
  }

  /**
   * Build the current full transcript from the three buckets.
   * @param includeInterim whether to include the in-flight interim partial.
   */
  private composeTranscript(includeInterim: boolean): string {
    return composeTranscriptText(
      this.committedTranscript,
      this.currentSessionFinals,
      includeInterim ? this.currentInterim : "",
      this.transcriptDedupe,
      this.sessionFollowsSilentRestart,
      this.cumulativeFinals,
    );
  }

  /**
   * Three finals in a row that each repeat the one before and add to it are
   * unlikely from a speaker and are what a browser with cumulative results
   * sends. The text is left as it came; the log says which setting to try.
   */
  private noteFinalForCumulativeHint(text: string): void {
    if (this.cumulativeFinals || this.cumulativeHintLogged) return;
    const previous = this.currentSessionFinals[this.currentSessionFinals.length - 1];
    if (previous && extendsText(previous, text, true)) {
      this.extendingFinalsRun++;
    } else {
      this.extendingFinalsRun = 0;
    }
    if (this.extendingFinalsRun >= 2) {
      this.cumulativeHintLogged = true;
      this.onLog(
        "Final results look cumulative (each repeats the one before). If the transcript shows repeated text, set cumulativeFinals: true",
        "warning",
      );
    }
  }

  /**
   * Fold the active session's finals + interim into the committed transcript
   * and reset per-session state. Intended to be called right before a silent
   * recognition rotation (either our performRestart or an implicit `end`
   * from Web Speech). Never emits onTranscript.
   */
  private commitCurrentSession(): void {
    const tail = this.composeTranscript(true);
    this.committedTranscript = tail;
    this.currentSessionFinals = [];
    this.currentInterim = "";
    this.processedFinalCount = 0;
  }

  /**
   * After a final segment, if no further `result` events arrive for a while
   * (recognition "frozen" while the consumer is still listening), rotate the
   * Web Speech session without emitting `onTranscript`.
   */
  private checkIsFrezeAndRestart(isFinal: boolean): void {
    if (!isFinal || !this.needsFreezeGuard || !this.isRecognitionRunning) {
      return;
    }
    const sessionAge = Date.now() - this.sessionStartTime;
    if (sessionAge < 20000) {
      this.sessionStartTime = Date.now();
      return;
    }
    const resultTimestamp = this.lastResultTimestamp;

    if (this.freezeCheckTimer) {
      clearTimeout(this.freezeCheckTimer);
    }

    this.freezeCheckTimer = setTimeout(() => {
      this.freezeCheckTimer = null;
      const noNewResults = this.lastResultTimestamp === resultTimestamp;

      if (
        noNewResults &&
        this.isListening &&
        !this.isRestarting &&
        this.isRecognitionRunning
      ) {
        this.recycleRecognitionSilently(
          "🧊 No Web Speech results — silent recycle (freeze guard)",
        );
      }
    }, ResetSTTLogic.FREEZE_RESTART_STALL_MS);
  }

  /** Stop the browser session and `performRestart()` without consumer `onTranscript`. */
  private clearFreezeCheckTimer(): void {
    if (this.freezeCheckTimer) {
      clearTimeout(this.freezeCheckTimer);
      this.freezeCheckTimer = null;
    }
  }

  private recycleRecognitionSilently(reason: string): void {
    if (!this.isListening || this.isRestarting) return;

    this.onLog(reason, "warning");
    logger.debug(
      `%c[STT] ${reason} (sessionId=${this.sessionId})`,
      "color:#8e44ad;font-weight:bold",
    );

    this.commitCurrentSession();
    this.stopBrowserSession();
    this.performRestart();
  }

  private setupRecognition(): void {
    this.recognition.lang = this.options.language;
    this.recognition.interimResults = true;
    this.recognition.continuous = true;
    (this.recognition as any).maxAlternatives = 1;

    this.resultHandler = (event: Event) => {
      const speechEvent = event as SpeechRecognitionEvent;
      // The session these results belong to was already stopped and its
      // text committed; counting them again would duplicate words.
      if (this.ignoreStaleResults) return;

      const results = speechEvent.results;
      const now = Date.now();
      this.lastResultTimestamp = now;
      this.consecutiveErrors = 0;

      // --- 1. Pick up newly-final results we haven't yet accounted for ----
      //   Web Speech keeps all historical results in `results` and flips each
      //   slot's `isFinal` from false -> true as it settles. Using a high-
      //   water mark (`processedFinalCount`) guarantees each final result is
      //   ingested exactly once, which is the root fix for the duplicated
      //   words/lines observed in the prior implementation.
      for (let i = this.processedFinalCount; i < results.length; i++) {
        if (results[i].isFinal) {
          const text = (results[i][0]?.transcript || "").trim();
          this.noteFinalForCumulativeHint(text);
          appendFinalSegment(this.currentSessionFinals, text, {
            cumulative: this.cumulativeFinals,
          });
          this.processedFinalCount = i + 1;
          if (this.microphoneInUse === "managed" && !text) {
            this.managedFeedEmptyFinals++;
          }
          this.checkIsFrezeAndRestart(results[i].isFinal);
        }
      }

      if (this.microphoneInUse === "managed" && !this.managedFeedHeardText) {
        for (let i = 0; i < results.length; i++) {
          if ((results[i][0]?.transcript || "").trim()) {
            this.managedFeedHeardText = true;
            break;
          }
        }
        if (
          !this.managedFeedHeardText &&
          this.managedFeedEmptyFinals >= MANAGED_FEED_EMPTY_FINALS_LIMIT
        ) {
          // The browser hears speech on our feed but returns no words for
          // it. Its own microphone does work, so use that.
          this.abandonManagedFeed();
          return;
        }
      }

      // --- 2. Rebuild the in-flight interim from trailing non-final slots -
      let interim = "";
      for (let i = this.processedFinalCount; i < results.length; i++) {
        if (!results[i].isFinal) {
          const t = (results[i][0]?.transcript || "").trim();
          if (t.length) interim += (interim ? " " : "") + t;
        }
      }
      this.currentInterim = interim;
      this.lastResultTime = now;

      const lastIsFinal =
        results.length > 0 && results[results.length - 1].isFinal;

      // --- 3. VAD heuristic (rough, webspeech has no true VAD events) -----
      if (!lastIsFinal && this.lastWasFinal) {
        if (this.manageInternalSpeechState) {
          internalSpeechState.setSpeaking(true);
        }
        try {
          this.onUserSpeechStart?.();
        } catch {}
      }
      if (lastIsFinal && !this.lastWasFinal) {
        if (this.manageInternalSpeechState) {
          internalSpeechState.setSpeaking(false);
        }
        try {
          this.onUserSpeechEnd?.();
        } catch {}
      }
      this.lastWasFinal = lastIsFinal;

      // --- 4. Filler manager (partials only) ------------------------------
      if (this.fillerManager && !lastIsFinal && this.currentInterim) {
        this.fillerManager.updatePartialTranscript(this.currentInterim);
      }

      // --- 5. Restart-first-result telemetry ------------------------------
      if (this.awaitingRestartFirstResultId != null) {
        const rid = this.awaitingRestartFirstResultId;
        if (
          this.restartMetrics[rid] &&
          !this.restartMetrics[rid].firstResultAt
        ) {
          this.restartMetrics[rid].firstResultAt = now;
          const delta = now - this.restartMetrics[rid].requestedAt;
          this.onLog(
            `🔔 First result after restart #${rid} in ${delta}ms`,
            "info",
          );
          this.awaitingRestartFirstResultId = null;
        }
      }

      const live = this.composeTranscript(true);
      this.onLog(
        `[${lastIsFinal ? "FINAL" : "INTERIM"}] "${live}"`,
        lastIsFinal ? "info" : "warning",
      );

      // --- 6. Live UI updates (ALWAYS fired, in both modes) ---------------
      //   onInterimTranscript receives the full live transcript (committed +
      //   current session finals + in-flight partial) on EVERY update so the
      //   consumer can render a continuously-growing live view.
      if (this.onInterimTranscriptCallback) {
        try {
          this.onInterimTranscriptCallback(live);
        } catch {}
      }

      // --- 7. Backward-compat heard-words feed ---------------------------
      if (this.onWordsUpdate) {
        const words = live.split(/\s+/).filter((w) => w.length > 0);
        this.heardWords = words;
        try {
          this.onWordsUpdate(words);
        } catch {}
      }

      // NOTE: `onTranscript` is intentionally NOT invoked from here. It is
      // emitted only on explicit stop() (both modes) or when the silence
      // threshold is crossed (continueOnSilence === false). Silent session
      // rotations therefore never leak a premature final transcript.
    };
    this.recognition.addEventListener("result", this.resultHandler);

    this.errorHandler = (event: Event) => {
      const errorEvent = event as SpeechRecognitionErrorEvent;
      if (errorEvent.error === "aborted" && this.isRestarting) {
        this.onLog("Aborted during restart (ignored)", "info");
        this.isRecognitionRunning = false;
        return;
      }
      const code = errorEvent.error;
      this.onLog(`SpeechRecognition error: ${code}`, "error");
      this.isRecognitionRunning = false;

      // On-device recognition was only preferred, and it is what failed:
      // carry on with the browser's default instead of stopping. The `end`
      // that follows opens the next session.
      if (
        this.usingOnDevice &&
        this.onDeviceMode === "prefer" &&
        (code === "service-not-allowed" || code === "language-not-supported")
      ) {
        this.onLog(
          `On-device recognition failed (${code}) — continuing with the browser's default`,
          "warning",
        );
        this.usingOnDevice = false;
        this.onDeviceFellBack = true;
        this.setProcessLocally(false);
        // The managed feed only produces text on-device.
        if (this.microphoneInUse === "managed") {
          this.releaseManagedMicrophone();
          this.microphoneInUse = "browser";
        }
        this.reportSetup();
        return;
      }

      // Retrying cannot fix these (no permission, no microphone, unsupported
      // language), so stop and tell the consumer instead of looping.
      if (FATAL_RECOGNITION_ERRORS.has(code)) {
        this.failListening(code);
        return;
      }

      // Everything else is retried: the browser fires `end` right after,
      // which the endHandler routes into performRestart(). Sessions that
      // keep failing straight away are counted so a dead service (offline,
      // another page holding recognition) ends in onError, not a silent loop.
      if (!BENIGN_RECOGNITION_ERRORS.has(code)) {
        const ranFor = Date.now() - this.browserSessionStartedAt;
        if (this.browserSessionStartedAt > 0 && ranFor >= HEALTHY_SESSION_MS) {
          this.consecutiveErrors = 0;
        }
        this.consecutiveErrors++;
        if (this.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          this.failListening(code);
        }
      }
    };
    this.recognition.addEventListener("error", this.errorHandler);

    this.endHandler = () => {
      this.isRecognitionRunning = false;
      this.browserSessionLive = false;
      this.browserSessionClosing = false;
      // The old session is over, so anything after this is new speech.
      this.ignoreStaleResults = false;

      // Consumer explicitly stopped — do nothing.
      if (!this.isListening) {
        this.restartStartFailed = false;
        return;
      }
      // A start() is still setting up (language pack, microphone) and opens
      // the session itself once it is ready.
      if (this.preparingGeneration !== 0) return;
      // The restart tried to start before the old session had ended. It has
      // ended now, so start again instead of leaving recognition dead.
      if (this.restartStartFailed) {
        this.restartStartFailed = false;
        try {
          this.openBrowserSession();
          this.restartSessionStarted = true;
        } catch (e) {
          this.onLog(`Failed to start recognition after restart: ${e}`, "error");
          this.failListening("start-failed");
        }
        return;
      }
      // A planned restart is already in flight — let it finish. If the
      // session it opened is the one that just ended (it failed straight
      // away), ask for another restart once this one has wrapped up;
      // otherwise recognition would stay dead while still "listening".
      if (this.isRestarting) {
        if (this.restartSessionStarted) this.restartAgain = true;
        return;
      }

      // Web Speech ended on its own while the consumer is still listening
      // and silence has not yet triggered an auto-stop. Route through the
      // single silent-restart helper.
      logger.debug(
        `%c[STT] 🔴 Session ENDED by Web Speech (sessionId=${this.sessionId}) — will silently restart`,
        "color:#c0392b;font-weight:bold",
      );
      this.performRestart();
    };
    this.recognition.addEventListener("end", this.endHandler);

    this.startHandler = () => {
      this.isRecognitionRunning = true;
      this.ignoreStaleResults = false;
      // A session that was stopped before it reported `start` reports it
      // late, on its way out. That is not the session a newer start() waits
      // for, so it must not be announced as listening.
      if (!this.browserSessionClosing) {
        this.browserSessionLive = true;
        this.announceListeningReady();
      }
      const rid = this.awaitingRestartFirstResultId;
      if (rid != null && this.restartMetrics[rid]) {
        if (!this.restartMetrics[rid].startedAt) {
          this.restartMetrics[rid].startedAt = Date.now();
          this.onLog(
            `▶️ Restart #${rid} recognition started in ${
              this.restartMetrics[rid].startedAt -
              this.restartMetrics[rid].requestedAt
            }ms`,
            "info",
          );
        }
      }
    };
    this.recognition.addEventListener("start", this.startHandler);
  }

  private waitForEventOnce(
    eventName: string,
    timeoutMs: number,
  ): Promise<Event | null> {
    return new Promise((resolve) => {
      let timer: number | null = null;
      const handler = (ev: Event) => {
        if (timer !== null) clearTimeout(timer);
        this.recognition.removeEventListener(eventName, handler);
        resolve(ev);
      };
      this.recognition.addEventListener(eventName, handler);
      timer = window.setTimeout(() => {
        this.recognition.removeEventListener(eventName, handler);
        resolve(null);
      }, timeoutMs);
    });
  }

  private startMicTimer(): void {
    this.lastTickTime = Date.now();

    this.micTimeInterval = window.setInterval(() => {
      if (!this.isListening) return;
      const now = Date.now();
      const elapsed = now - this.lastTickTime;
      this.micOnTime += elapsed;
      this.lastTickTime = now;

      // NOTE: we intentionally do NOT force a session rotation on a timer
      //   anymore. Web Speech's own `end` event is the single source of
      //   truth — when the browser decides to end the session we handle it
      //   via `performRestart()` invoked from the end handler.

      // Silence-triggered auto-stop (only when continueOnSilence === false).
      //   Fires exactly once per session; `silenceAutoStopScheduled` is
      //   reset on the next start().
      if (
        !this.options.continueOnSilence &&
        !this.silenceAutoStopScheduled &&
        !this.isRestarting &&
        this.lastResultTime > 0 &&
        now - this.lastResultTime >= this.options.silenceThresholdMs &&
        this.composeTranscript(false).trim().length > 0
      ) {
        this.silenceAutoStopScheduled = true;
        const silenceFor = ((now - this.lastResultTime) / 1000).toFixed(1);
        this.onLog(
          `🤫 Silence of ${silenceFor}s >= threshold — auto-emitting final transcript`,
          "info",
        );
        // Defer to next tick so we don't re-enter the interval callback.
        window.setTimeout(() => {
          if (this.isListening) this.stop();
        }, 0);
      }

      if (this.onMicTimeUpdate) this.onMicTimeUpdate(this.micOnTime);
    }, 100);
  }

  private stopMicTimer(): void {
    if (this.micTimeInterval) {
      clearInterval(this.micTimeInterval);
      this.micTimeInterval = null;
    }
  }

  /**
   * Start a browser recognition session. Throws if the browser refuses (for
   * example while the previous session is still winding down).
   */
  private openBrowserSession(): void {
    const track = this.recognitionTrack();
    if (track) {
      this.recognition.start(track);
    } else {
      this.recognition.start();
    }
    this.isRecognitionRunning = true;
    this.ignoreStaleResults = false;
    this.browserSessionLive = false;
    this.browserSessionClosing = false;
    this.browserSessionStartedAt = Date.now();
    if (!this.readyPending) {
      // Nobody asked for this session: it is one of the silent restarts.
      this.readyPending = true;
      this.readyIsRestart = true;
      this.readyRequestedAt = this.browserSessionStartedAt;
    }
  }

  /**
   * Tell the consumer the browser is listening, if a `start()`, resume or
   * restart is waiting to hear that.
   */
  private announceListeningReady(): void {
    if (!this.readyPending) return;
    this.readyPending = false;
    if (!this.isListening) return;
    const info: ListeningReadyInfo = {
      delayMs: Math.max(0, Date.now() - this.readyRequestedAt),
      restart: this.readyIsRestart,
      onDevice: this.usingOnDevice,
    };
    this.onLog(
      `Browser is listening (${info.delayMs}ms after ${
        info.restart ? "the restart" : "start"
      }${info.onDevice ? ", on-device" : ""})`,
      "info",
    );
    try {
      this.onListeningReadyCallback?.(info);
    } catch (e) {
      this.onLog(`onListeningReady callback threw: ${e}`, "warning");
    }
  }

  /**
   * Open the session a consumer `start()` asked for. A session we just
   * stopped may still be winding down, in which case the browser refuses;
   * that session reports `end` shortly and the end handler starts the new
   * one. Any other failure is thrown.
   */
  private openConsumerSession(): void {
    try {
      this.openBrowserSession();
    } catch (error) {
      const previousStillEnding =
        this.ignoreStaleResults &&
        (error as { name?: string } | null)?.name === "InvalidStateError";
      if (!previousStillEnding) throw error;
      this.restartStartFailed = true;
      this.onLog(
        "Previous recognition session is still ending — listening starts as soon as it does",
        "info",
      );
    }
  }

  /** The track to recognise from, or null for the browser's own feed. */
  private recognitionTrack(): MediaStreamTrack | null {
    if (this.microphoneInUse === "browser") return null;
    const track = this.managedTrack;
    if (track && track.readyState === "live") return track;

    // Unplugged mid-session. Keep listening on the browser's own feed.
    this.onLog(
      "The microphone feed ended — continuing with the browser's own microphone",
      "warning",
    );
    this.releaseManagedMicrophone();
    this.microphoneInUse = "browser";
    this.reportSetup();
    return null;
  }

  /**
   * The browser is not turning the managed feed into text. Go back to its
   * own microphone for the rest of this instance's life.
   */
  private abandonManagedFeed(): void {
    this.managedFeedUnusable = true;
    this.releaseManagedMicrophone();
    this.microphoneInUse = "browser";
    this.reportSetup();
    this.recycleRecognitionSilently(
      "The browser returned no text for the managed microphone feed — switching to its own microphone",
    );
  }

  private needsSessionSetup(): boolean {
    return (
      this.onDeviceMode !== "off" ||
      (this.microphoneMode === "managed" && !this.managedFeedUnusable)
    );
  }

  private setProcessLocally(value: boolean): boolean {
    if (!this.recognition || !("processLocally" in this.recognition)) {
      return false;
    }
    this.recognition.processLocally = value;
    return true;
  }

  /** What the current (or most recent) listening session is using. */
  public getRecognitionSetup(): RecognitionSetup {
    return {
      onDevice: this.usingOnDevice,
      onDeviceStatus: this.onDeviceStatus,
      microphone: this.microphoneInUse,
    };
  }

  private reportSetup(): void {
    const setup = this.getRecognitionSetup();
    const key = `${setup.onDevice}|${setup.onDeviceStatus}|${setup.microphone}`;
    if (key === this.lastReportedSetup) return;
    this.lastReportedSetup = key;
    try {
      this.onRecognitionSetupCallback?.(setup);
    } catch (e) {
      this.onLog(`onRecognitionSetup callback threw: ${e}`, "warning");
    }
  }

  /**
   * Decide whether this session is processed on the device.
   * Returns null when that was required and is not possible. `stale` says
   * the `start()` this runs for was stopped or replaced; nothing is changed
   * after that, so it cannot disturb a newer session.
   */
  private async resolveOnDevice(
    stale: () => boolean,
  ): Promise<boolean | null> {
    const mode = this.onDeviceMode;
    if (mode === "off" || this.onDeviceFellBack) {
      if (mode === "off") this.onDeviceStatus = "off";
      this.usingOnDevice = false;
      this.setProcessLocally(false);
      return false;
    }

    const language = this.options.language;
    let status = await getOnDeviceRecognitionStatus(
      language,
      this.onDeviceQuality,
    );
    if (stale()) return false;

    if (status === "downloadable" || status === "downloading") {
      // Browsers report "downloadable" even for an installed pack until the
      // page has asked for it, so always ask. An already-installed pack
      // resolves at once; a real download can take a while.
      this.onLog(
        `Asking the browser for the on-device language pack (${language})`,
        "info",
      );
      const install = installOnDeviceRecognition(language, this.onDeviceQuality);
      const installed =
        mode === "require"
          ? await install
          : await Promise.race([
              install,
              new Promise<boolean>((resolve) =>
                setTimeout(() => resolve(false), this.preferPackWaitMs),
              ),
            ]);
      if (stale()) return false;
      if (installed) status = "available";
      // In "prefer" a slow download carries on in the background and the
      // next start() finds the pack installed.
    }

    this.onDeviceStatus = status;
    if (status === "available" && this.setProcessLocally(true)) {
      this.usingOnDevice = true;
      return true;
    }

    this.usingOnDevice = false;
    if (mode === "require") return null;
    this.setProcessLocally(false);
    this.onLog(
      `On-device recognition not ready (${status}) — using the browser's default`,
      "info",
    );
    return false;
  }

  /**
   * Decide which microphone feed this session listens to and open it if it
   * is ours. Returns null when listening had to be stopped.
   */
  private async resolveMicrophone(
    stale: () => boolean,
  ): Promise<RecognitionMicrophone | null> {
    if (this.microphoneMode !== "managed" || this.managedFeedUnusable) {
      return "browser";
    }

    // Chrome's web service returns empty text for a supplied feed; only
    // on-device recognition turns it into words.
    if (!this.usingOnDevice) {
      this.onLog(
        "The managed microphone needs on-device recognition — using the browser's own microphone",
        "info",
      );
      return "browser";
    }

    if (!supportsRecognitionAudioTrack()) {
      this.onLog(
        "This browser cannot recognise from a supplied microphone feed — using its own",
        "info",
      );
      return "browser";
    }

    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      return "browser";
    }

    try {
      const track = await this.acquireManagedTrack();
      return track ? "managed" : "browser";
    } catch (error) {
      // The start() this was for is gone; a newer one reports for itself.
      if (stale()) return null;
      const name = (error as { name?: string } | null)?.name;
      if (name === "NotAllowedError" || name === "SecurityError") {
        this.failListening("not-allowed");
        return null;
      }
      if (name === "NotFoundError") {
        this.failListening("audio-capture");
        return null;
      }
      this.onLog(
        `Could not open the microphone (${error}) — using the browser's own`,
        "warning",
      );
      return "browser";
    }
  }

  private async acquireManagedTrack(): Promise<MediaStreamTrack | null> {
    // A request from an earlier start() may still be in flight.
    if (this.managedTrackRequest) {
      try {
        await this.managedTrackRequest;
      } catch {
        // that start() reported it
      }
    }
    if (this.managedTrack?.readyState === "live") return this.managedTrack;
    this.releaseManagedMicrophone();

    const epoch = this.microphoneEpoch;
    const request = navigator.mediaDevices
      .getUserMedia({ audio: this.microphoneConstraints })
      .then((stream) => {
        const track = stream.getAudioTracks()[0] ?? null;
        if (epoch !== this.microphoneEpoch || !track) {
          // Listening was stopped while the browser was opening the mic.
          stream.getTracks().forEach((t) => t.stop());
          return null;
        }
        this.managedStream = stream;
        this.managedTrack = track;
        return track;
      });
    this.managedTrackRequest = request;
    try {
      return await request;
    } finally {
      if (this.managedTrackRequest === request) this.managedTrackRequest = null;
    }
  }

  /** Close the microphone feed the library opened, if any. */
  private releaseManagedMicrophone(): void {
    this.microphoneEpoch++;
    if (this.managedStream) {
      this.managedStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // already stopped
        }
      });
    }
    this.managedStream = null;
    this.managedTrack = null;
  }

  /**
   * Finish the set-up a `start()` needs (language pack, microphone feed)
   * and then open its session. Gives up quietly if the consumer stopped or
   * started again in the meantime.
   */
  private async prepareThenOpen(generation: number): Promise<void> {
    this.preparingGeneration = generation;
    const stale = () =>
      generation !== this.startGeneration || !this.isListening;
    try {
      const onDevice = await this.resolveOnDevice(stale);
      if (stale()) return;
      if (onDevice === null) {
        this.failListening("on-device-unavailable");
        return;
      }

      const microphone = await this.resolveMicrophone(stale);
      if (microphone === null || stale()) return;
      this.microphoneInUse = microphone;
      this.managedFeedHeardText = false;
      this.managedFeedEmptyFinals = 0;
      this.reportSetup();

      this.openConsumerSession();
    } catch (error) {
      if (stale()) return;
      this.onLog(`Failed to start: ${error}`, "error");
      this.failListening("start-failed");
    } finally {
      if (this.preparingGeneration === generation) {
        this.preparingGeneration = 0;
      }
    }
  }

  /**
   * Ask the browser to stop the current session. Results it still delivers
   * before `end` are for text we have already committed.
   */
  private stopBrowserSession(): void {
    this.ignoreStaleResults = true;
    try {
      this.recognition.stop();
    } catch {
      // end/abort may already have run
    }
    if (this.isRecognitionRunning) this.browserSessionClosing = true;
    this.browserSessionLive = false;
    this.isRecognitionRunning = false;
  }

  /**
   * Stop listening for good after an error that retrying cannot fix, and
   * report it. The transcript so far is kept; `onTranscript` is not emitted.
   */
  private failListening(code: string): void {
    if (!this.isListening) return;

    this.clearFreezeCheckTimer();
    this.isListening = false;
    this.isAutoRestarting = false;
    this.restartStartFailed = false;
    this.silenceAutoStopScheduled = true;
    this.stopMicTimer();
    this.commitCurrentSession();
    this.fillerManager?.cancelForFinalTranscript();
    if (this.manageInternalSpeechState) {
      internalSpeechState.setSpeaking(false);
    }
    this.ignoreStaleResults = true;
    try {
      (this.recognition as any).abort?.();
    } catch {
      // already ended
    }
    // The session, if one is open, is on its way out. The error handler has
    // already cleared `isRecognitionRunning`, so do not rely on it here; the
    // next session that opens clears this again.
    this.browserSessionClosing = true;
    this.browserSessionLive = false;
    this.isRecognitionRunning = false;
    this.releaseManagedMicrophone();

    const message = describeRecognitionError(code);
    this.onLog(`Listening stopped: ${message}`, "error");
    logger.error(`[STT] Listening stopped: ${message}`);
    try {
      this.onErrorCallback?.({ code, message });
    } catch (e) {
      this.onLog(`onError callback threw: ${e}`, "warning");
    }
  }

  /**
   * Silent restart. Called only when Web Speech has ended the current
   * session on its own (`end` event) while the consumer is still listening
   * and silence has NOT yet fired. The active session is folded into the
   * committed transcript and a fresh recognition session is started.
   *
   * `onTranscript` is never invoked from this path — to the consumer the
   * session looks uninterrupted. `onInterimTranscript` continues to receive
   * live updates once the new session produces results.
   */
  private performRestart(): void {
    if (!this.isListening || this.isRestarting) return;
    // Browser already ended recognition, so `isRecognitionRunning` must be
    // false here. If somehow it isn't, let the existing session continue.
    if (this.isRecognitionRunning) return;

    const requestedAt = Date.now();
    this.restartCount++;
    this.isRestarting = true;
    this.isAutoRestarting = true;
    this.restartSessionStarted = false;
    this.restartAgain = false;
    const rid = ++this.sessionId;
    this.awaitingRestartFirstResultId = rid;
    this.restartMetrics[rid] = { requestedAt };
    if (!this.readyPending) {
      // Nothing is heard from here until the new session reports `start`,
      // so that whole gap is what `onListeningReady` reports for a restart.
      this.readyPending = true;
      this.readyIsRestart = true;
      this.readyRequestedAt = requestedAt;
      try {
        this.onListeningInterruptedCallback?.();
      } catch (e) {
        this.onLog(`onListeningInterrupted callback threw: ${e}`, "warning");
      }
    }

    this.onLog(
      `🔄 [SILENT-RESTART] Session ${rid} — webspeech ended, rotating silently`,
      "warning",
    );
    logger.debug(
      `%c[STT] 🔄 Silent restart requested (newSessionId=${rid}, restartCount=${this.restartCount}) — committing ${this.currentSessionFinals.length} final segment(s) + interim into memory`,
      "color:#d35400;font-weight:bold",
    );

    // Fold active session (finals + interim) into the committed transcript
    // and reset the per-session high-water mark so the next session starts
    // with fresh result indices.
    this.commitCurrentSession();
    this.sessionFollowsSilentRestart = true;

    // Small delay avoids tight restart loops if the browser is flaky.
    setTimeout(() => {
      if (!this.isListening) {
        this.isRestarting = false;
        this.isAutoRestarting = false;
        return;
      }

      this.restartMetrics[rid].startAttemptAt = Date.now();
      try {
        if (!this.isRecognitionRunning) {
          this.openBrowserSession();
          this.restartSessionStarted = true;
        }
      } catch (e) {
        // Usually the previous session has not reported `end` yet. The end
        // handler retries the start as soon as it does.
        this.restartStartFailed = true;
        this.onLog(
          `Recognition not ready to restart yet (${e}) — will retry when the previous session ends`,
          "warning",
        );
      }

      // Telemetry: wait for `start` to record actual startedAt.
      void (async () => {
        const startEv = await this.waitForEventOnce("start", 1000);
        if (startEv) this.restartMetrics[rid].startedAt = Date.now();

        const startedAt =
          this.restartMetrics[rid].startedAt ||
          this.restartMetrics[rid].startAttemptAt ||
          Date.now();
        const restartDuration =
          startedAt - this.restartMetrics[rid].requestedAt;
        if (this.onRestartMetrics)
          this.onRestartMetrics(this.restartCount, restartDuration);
        this.onLog(
          `✅ Session ${rid} restarted silently in ${restartDuration}ms`,
          "info",
        );
        logger.debug(
          `%c[STT] 🟢 Session RESTARTED silently (sessionId=${rid}) in ${restartDuration}ms — committed="${this.committedTranscript}"`,
          "color:#1e8449;font-weight:bold",
        );

        this.isRestarting = false;
        this.isAutoRestarting = false;

        if (this.restartAgain) {
          this.restartAgain = false;
          if (this.isListening && !this.isRecognitionRunning) {
            this.performRestart();
          }
        }
      })();
    }, 150);
  }

  /**
   * Start Web Speech recognition.
   *
   * @param options.fillers When `false`, skip starting filler timers inside `start()`.
   *   STS/VAD uses `utteranceTimerMode: "explicit"` and calls
   *   `getFillerManager()?.beginUtteranceFillers()` (or `resumeUtteranceFillers()`)
   *   itself so filler timing stays aligned with VAD utterances and barge-in.
   *   Default / omitted: call `beginUtteranceFillers()` here (standalone STT hook).
   */
  public start(options?: {
    fillers?: boolean;
    preserveTranscript?: boolean;
  }): void {
    if (this.isListening) return;

    try {
      this.isListening = true;
      this.micPaused = false;
      // This session is opened by the consumer, not by a silent restart, so
      // a phrase repeated at its start is the speaker's own.
      this.sessionFollowsSilentRestart = false;
      const preserve =
        options?.preserveTranscript ?? this.options.preserveTranscriptOnStart;
      if (!preserve) {
        this.clearTranscript();
      } else {
        this.currentSessionFinals = [];
        this.currentInterim = "";
        this.processedFinalCount = 0;
      }

      this.micOnTime = 0;
      this.restartCount = 0;
      this.lastWasFinal = false;
      this.lastResultTime = 0;
      this.silenceAutoStopScheduled = false;
      this.consecutiveErrors = 0;
      this.restartStartFailed = false;

      // This call is owed an `onListeningReady`, timed from here.
      this.readyPending = true;
      this.readyIsRestart = false;
      this.readyRequestedAt = Date.now();

      const generation = ++this.startGeneration;
      if (!this.isRecognitionRunning) {
        this.sessionId++;
        if (this.needsSessionSetup()) {
          // Checking the language pack and opening the microphone are
          // asynchronous; the session opens as soon as they are done.
          void this.prepareThenOpen(generation);
        } else {
          this.openConsumerSession();
          this.reportSetup();
        }
        this.sessionStartTime = Date.now();
      }
      this.startMicTimer();
      if (
        options?.fillers !== false &&
        this.fillerManager &&
        this.utteranceTimerMode === "explicit"
      ) {
        this.fillerManager.beginUtteranceFillers();
      }

      this.onLog(
        `Listening started (mode=${
          this.options.continueOnSilence
            ? "continuous/manual-stop"
            : "silence-triggered"
        }${
          this.options.continueOnSilence
            ? ""
            : `, silenceThreshold=${this.options.silenceThresholdMs}ms`
        }, silent restart on browser end)`,
        "info",
      );
    } catch (error) {
      this.isListening = false;
      this.onLog(`Failed to start: ${error}`, "error");
      try {
        this.onErrorCallback?.({
          code: "start-failed",
          message: `${describeRecognitionError("start-failed")} ${error}`,
        });
      } catch {
        // consumer handler threw; nothing more to do
      }
    }
  }

  public stop(): void {
    if (!this.isListening) return;

    try {
      this.clearFreezeCheckTimer();
      this.isListening = false;
      this.isAutoRestarting = false;
      // Guard against the silence-detection tick firing between here and
      // when the recognition actually stops.
      this.silenceAutoStopScheduled = true;
      this.stopMicTimer();

      // Fold the active session (finals + interim) into the committed
      // transcript before emitting. This is the one and only place the
      // consumer-facing `onTranscript` callback is invoked.
      this.commitCurrentSession();
      const finalTranscript = this.committedTranscript.trim();

      this.stopBrowserSession();
      this.releaseManagedMicrophone();

      this.onLog(
        `Stopped listening (total mic time: ${(this.micOnTime / 1000).toFixed(
          1,
        )}s, restarts: ${this.restartCount})`,
        "info",
      );
      logger.debug(
        `%c[STT] ⏹️  Explicit STOP — emitting onTranscript once (len=${finalTranscript.length}, silent restarts during session=${this.restartCount})`,
        "color:#2c3e50;font-weight:bold",
      );

      // Emit the final transcript exactly once.
      try {
        this.onTranscript(finalTranscript);
      } catch (e) {
        this.onLog(`onTranscript callback threw: ${e}`, "warning");
      }

      if (this.onWordsUpdate) {
        const words = finalTranscript.split(/\s+/).filter((w) => w.length > 0);
        this.heardWords = words;
        try {
          this.onWordsUpdate(words);
        } catch {}
      }
    } catch (error) {
      this.onLog(`Failed to stop: ${error}`, "error");
    }
  }

  /**
   * Stop Web Speech without emitting a final transcript.
   * The text heard so far stays in the committed transcript.
   */
  public pauseMicrophone(): void {
    if (this.micPaused || !this.isListening) return;

    this.micPaused = true;
    this.clearFreezeCheckTimer();
    this.fillerManager?.pauseUtteranceFillers();
    this.commitCurrentSession();
    this.isListening = false;
    this.isAutoRestarting = false;
    this.silenceAutoStopScheduled = true;
    this.stopMicTimer();
    this.stopBrowserSession();

    const preserved = this.committedTranscript.trim();
    try {
      this.onInterimTranscriptCallback?.(preserved);
    } catch {
      // ignore
    }
    this.onLog(
      `Microphone paused — transcript kept (${preserved.length} chars)`,
      "info",
    );
  }

  /**
   * Continue the paused session. New words append to the kept transcript.
   */
  public resumeMicrophone(): void {
    if (!this.micPaused) return;
    this.micPaused = false;
    this.start({ fillers: false, preserveTranscript: true });
    this.fillerManager?.resumeUtteranceFillers();
    if (this.committedTranscript.trim()) {
      this.lastResultTime = Date.now();
    }
    this.onLog("Microphone resumed — appending to the kept transcript", "info");
  }

  public destroy(): void {
    this.clearFreezeCheckTimer();
    this.isListening = false;
    this.stopMicTimer();
    this.releaseManagedMicrophone();

    // Cleanup filler manager
    if (this.fillerManager) {
      this.fillerManager.destroy();
      this.fillerManager = null;
    }

    try {
      (this.recognition as any).abort?.();
    } catch (e) {}
    try {
      if (this.resultHandler)
        this.recognition.removeEventListener("result", this.resultHandler);
      if (this.errorHandler)
        this.recognition.removeEventListener("error", this.errorHandler);
      if (this.endHandler)
        this.recognition.removeEventListener(
          "end",
          this.endHandler as EventListener,
        );
      if (this.startHandler)
        this.recognition.removeEventListener(
          "start",
          this.startHandler as EventListener,
        );
    } catch (e) {}
  }

  // ==========================================================================
  // Filler Manager Methods
  // ==========================================================================

  /**
   * Get the filler manager instance (if enabled)
   */
  getFillerManager(): FillerManager | null {
    return this.fillerManager;
  }

  /** Abort scheduled / in-flight filler generation for the current utterance. */
  cancelPendingFillers(): void {
    this.fillerManager?.cancelForFinalTranscript();
  }

  /**
   * Set a custom synthesizer for filler audio generation.
   * Optional - internal TTS is used by default.
   */
  setFillerSynthesizer(
    synthesize: (
      text: string,
    ) => Promise<{ audio: Float32Array; sampleRate: number }>,
  ): void {
    if (this.fillerManager) {
      this.fillerManager.setSynthesizer(synthesize);
      this.onLog("[STTLogic] Custom filler synthesizer configured", "info");
    }
  }

  /**
   * Get the generated short filler text (null if not generated yet)
   */
  getShortFiller(): string | null {
    return this.fillerManager?.shortFiller ?? null;
  }

  /**
   * Get the generated long filler text (null if not generated yet)
   */
  getLongFiller(): string | null {
    return this.fillerManager?.longFiller ?? null;
  }
}

// ==========================================================================
// Browser Compatibility Helper
// ==========================================================================

export interface CompatibilityInfo {
  /** Whether the Web Speech Recognition API is available in this browser */
  stt: boolean;
  /** Whether Piper TTS is supported (Web Audio API present) */
  tts: boolean;
  /** Detected browser label */
  browser: "Chrome" | "Edge" | "Firefox" | "Safari" | "unknown";
}

/**
 * Returns a snapshot of browser feature support relevant to this library.
 * Useful for gating UI elements or showing user-friendly warnings before
 * attempting to start STT or TTS.
 *
 * @example
 * const { stt, browser } = getCompatibilityInfo();
 * if (!stt) alert(`Speech input is not supported in ${browser}.`);
 */
export function getCompatibilityInfo(): CompatibilityInfo {
  const userAgent =
    typeof navigator !== "undefined" ? navigator.userAgent || "" : "";

  let browser: CompatibilityInfo["browser"] = "unknown";
  // Edge must be checked before Chrome because Edge UA also contains "Chrome"
  if (userAgent.includes("Edg/") || userAgent.includes("Edge/"))
    browser = "Edge";
  else if (userAgent.includes("Chrome")) browser = "Chrome";
  else if (userAgent.includes("Firefox")) browser = "Firefox";
  else if (userAgent.includes("Safari")) browser = "Safari";

  const stt =
    typeof window !== "undefined" &&
    !!(
      (window as any).SpeechRecognition ||
      (window as any).webkitSpeechRecognition
    );

  const tts =
    typeof window !== "undefined" &&
    !!(window.AudioContext || (window as any).webkitAudioContext);

  return { stt, tts, browser };
}

// Backward-compatible alias so consumers can import STTLogic as before
export class STTLogic extends ResetSTTLogic {}
