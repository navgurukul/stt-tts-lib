/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import type { WasmPaths } from "../tts/wasm-cache.js";
import type { VoiceDownloadProgress } from "../tts/piper-synthesizer.js";
import type { AudioPlayerConfig } from "../tts/audio-player.js";
import type { VADControllerOptions } from "../stt/vad-controller.js";
import type {
  ListeningReadyInfo,
  RecognitionMicrophone,
  RecognitionSetup,
  SpeechRecognitionFailure,
} from "../stt/stt-logic.js";
import type {
  OnDeviceRecognitionMode,
  OnDeviceRecognitionQuality,
  OnDeviceRecognitionStatus,
} from "../stt/recognition-capabilities.js";
import type { TranscriptDedupeMode } from "../stt/transcript-merge.js";
import type {
  StopWordModel,
  StopWordModelLanguage,
} from "../stt/stop-word-model.js";

export type {
  ListeningReadyInfo,
  OnDeviceRecognitionMode,
  OnDeviceRecognitionQuality,
  OnDeviceRecognitionStatus,
  RecognitionMicrophone,
  RecognitionSetup,
  SpeechRecognitionFailure,
  TranscriptDedupeMode,
  VoiceDownloadProgress,
};

export type LogLevel = "info" | "error" | "warning";

export type SpeechLogHandler = (message: string, level?: LogLevel) => void;

export interface SpeechToTextInitConfig {
  /**
   * `useSpeechToText` only (not speech-to-speech).
   *
   * When `true` (default), Web Speech keeps listening across silent browser restarts;
   * call `stopTranscription()` to emit `onFinalTranscript` once.
   *
   * When `false`, silence for `silenceThresholdMs` emits the final transcript and stops listening.
   */
  continueOnSilence?: boolean;
  /** Used when `continueOnSilence` is `false`. Default: 1500ms. `useSpeechToText` only. */
  silenceThresholdMs?: number;
  /**
   * How repeated text is handled in the transcript. Default `"boundary"`:
   * words said twice on purpose are kept, and only text repeated across a
   * recognition restart is removed. `"aggressive"` restores the behaviour up
   * to 1.0.10, which collapses every repeated word or phrase.
   */
  transcriptDedupe?: TranscriptDedupeMode;
  /**
   * For a browser that repeats everything said so far in each new final
   * result: a final that begins with the whole of the previous one replaces
   * it. Default `false`. Turn it on only for a browser seen to do this (the
   * log then says "Final results look cumulative"): with it on, a speaker
   * who starts again with the same words loses the earlier ones.
   */
  cumulativeFinals?: boolean;
  /** BCP-47 language tag for Web Speech (default: `en-US`). */
  language?: string;
  /**
   * Where the browser turns speech into text. Default `"off"`: the browser
   * decides (a web service in Chrome). `"prefer"`: on the device when the
   * browser and language allow it. `"require"`: on the device only, and
   * listening fails with `on-device-unavailable` otherwise.
   */
  onDeviceRecognition?: OnDeviceRecognitionMode;
  /** Passed to the browser when checking for and installing the language pack. */
  onDeviceQuality?: OnDeviceRecognitionQuality;
  /**
   * With `"prefer"`: how long `start` waits for the language pack before
   * this session uses the browser's default recogniser. Default 1500.
   * `0` never waits, so the session is on-device only if the browser
   * already reports the pack as available. Ignored by `"require"`.
   */
  onDevicePackWaitMs?: number;
  /**
   * Experimental. `"managed"`: the library opens the microphone with echo
   * cancellation and gives that feed to recognition. Only takes effect
   * when the session is on-device (see `onDeviceRecognition`) on desktop
   * Chrome / Edge 135+; otherwise the browser's own feed is used.
   * Default `"browser"`: the browser's own feed.
   */
  microphone?: "browser" | "managed";
  /** Overrides the audio constraints used by `microphone: "managed"`. */
  microphoneConstraints?: MediaTrackConstraints;
  /**
   * When `true`, a new {@link SpeechToTextControls.startTranscription} keeps
   * text from prior stops on the same STT instance; only the in-flight session
   * buffers reset. When `false` (default), each start clears all transcript state.
   */
  preserveTranscriptOnStart?: boolean;
}

/** Mic neural VAD tuning for speech-to-speech (`mode: "vad"` only). */
export type SpeechToSpeechVadConfig = VADControllerOptions;

/**
 * - `vad` (default): neural VAD gates Web Speech; final on VAD speech end.
 * - `manual`: call {@link SpeechToSpeechControls.startTranscription} to listen;
 *   {@link SpeechToSpeechControls.pauseTranscription} ends the utterance.
 */
export type SpeechToSpeechSttMode = "vad" | "manual";

/**
 * STS STT settings.
 *
 * `vad` mode: final transcripts on VAD speech end (not Web Speech silence).
 * `manual` mode: final on {@link SpeechToSpeechControls.pauseTranscription}.
 *
 * Web Speech always runs with `continueOnSilence: true` internally.
 */
export interface SpeechToSpeechSttConfig {
  /** @default "vad" */
  mode?: SpeechToSpeechSttMode;
  language?: string;
  preserveTranscriptOnStart?: boolean;
  /** See {@link SpeechToTextInitConfig.transcriptDedupe}. Default `"boundary"`. */
  transcriptDedupe?: TranscriptDedupeMode;
  /** See {@link SpeechToTextInitConfig.cumulativeFinals}. Default `false`. */
  cumulativeFinals?: boolean;
  /**
   * Where the browser turns speech into text. Default `"off"`: the browser
   * decides (a web service in Chrome). `"prefer"`: on the device when the
   * browser and language allow it. `"require"`: on the device only, and
   * listening fails with `on-device-unavailable` otherwise.
   */
  onDeviceRecognition?: OnDeviceRecognitionMode;
  /** Passed to the browser when checking for and installing the language pack. */
  onDeviceQuality?: OnDeviceRecognitionQuality;
  /**
   * With `"prefer"`: how long `start` waits for the language pack before
   * this session uses the browser's default recogniser. Default 1500.
   * `0` never waits, so the session is on-device only if the browser
   * already reports the pack as available. Ignored by `"require"`.
   */
  onDevicePackWaitMs?: number;
  /**
   * Experimental. `"managed"`: the library opens the microphone with echo
   * cancellation and gives that feed to recognition. Only takes effect
   * when the session is on-device (see `onDeviceRecognition`) on desktop
   * Chrome / Edge 135+; otherwise the browser's own feed is used.
   * Default `"browser"`: the browser's own feed.
   */
  microphone?: "browser" | "managed";
  /** Overrides the audio constraints used by `microphone: "managed"`. */
  microphoneConstraints?: MediaTrackConstraints;
  vad?: SpeechToSpeechVadConfig;
  /**
   * `vad` mode: keep the recogniser open while the conversation waits for
   * the user, so that it has already heard the first words when the VAD
   * reports speech. Without it the recogniser opens only after the VAD has
   * heard `minSpeechMs` of speech, and the start of every turn is lost.
   *
   * The VAD still decides when a turn starts and ends. The recogniser is
   * closed while the assistant speaks, and after two minutes with no turn.
   *
   * With the browser's online recogniser this sends microphone audio to
   * its speech service whenever the conversation is waiting for the user,
   * not only once speech is detected (as `manual` mode and
   * `useSpeechToText` already do).
   *
   * `"always"` also keeps it open while the assistant speaks, so that a
   * single word said over the assistant ("stop") is heard, and an answer
   * given the moment the assistant finishes keeps its first word. Use it
   * with headphones, or where you have checked that the recogniser does
   * not pick up the loudspeaker: words of the assistant's that it hears
   * can be taken for the user's.
   *
   * @default true on desktop browsers, false on Android and iOS
   */
  listenAhead?: boolean | "always";
  /**
   * `vad` mode: the recogniser listens to the same microphone stream as the
   * VAD (echo cancellation, noise suppression and gain control on) in place
   * of opening the microphone a second time. It then does not hear what the
   * loudspeaker plays.
   *
   * Needs a browser whose recogniser takes an audio track (measured on
   * Chrome 159). Other browsers ignore it and behave as before. If the
   * recogniser fails on the track it opens the microphone itself, and only
   * a failure there reaches `onError`. Measured on one
   * Windows laptop so far: see the wiki's "Real-room test". Not tried on a
   * phone, where it is off unless you set it.
   *
   * @default true on desktop browsers, false on Android and iOS
   */
  sharedMicrophone?: boolean;
  heuristics?: SpeechToSpeechHeuristics;
}

export interface SpeechToTextHandlers {
  onLog?: SpeechLogHandler;
  onInterimTranscript?: (transcript: string) => void;
  /** Fires once per utterance/session per mode rules (see `continueOnSilence`). */
  onFinalTranscript?: (transcript: string) => void;
  onSpeakingChange?: (speaking: boolean) => void;
  onWordsUpdate?: (words: string[]) => void;
  /**
   * Speech recognition stopped and cannot continue (microphone denied or
   * missing, unsupported language, repeated browser failures). Listening has
   * already stopped; `onFinalTranscript` is not called.
   */
  onError?: (error: SpeechRecognitionFailure) => void;
  /**
   * What listening is actually using: on-device or not, and which
   * microphone feed. Fires once when first known, then only on a change.
   */
  onRecognitionSetup?: (setup: RecognitionSetup) => void;
  /**
   * The browser has actually started listening: after a start, a resume,
   * and each silent restart. Starting returns before this, and the browser
   * can take seconds to get there (on-device recognition especially), so
   * show "listening" from here. `delayMs` is how long it took.
   */
  onListeningReady?: (info: ListeningReadyInfo) => void;
  /**
   * The browser stopped listening while listening carries on (its session
   * ended and the next is being opened). Nothing is heard until the next
   * `onListeningReady`.
   */
  onListeningInterrupted?: () => void;
}

export interface SpeechToTextControls {
  startTranscription: () => void;
  stopTranscription: () => string;
  pauseMicrophone: () => void;
  resumeMicrophone: () => void;
  clearTranscription: () => void;
  destroyTranscription: () => void;
  getTranscript: () => string;
  isListening: () => boolean;
}

export interface TextToSpeechInitConfig {
  /**
   * Default: `"hi_IN-navgurukul-medium"`, NavGurukul's voice for Hindi,
   * English and mixed sentences. Any voice of the Piper package works too,
   * for example `"en_US-hfc_female-medium"`.
   */
  voiceId?: string;
  wasmPaths?: WasmPaths;
  enableWasmCache?: boolean;
  /**
   * Progress of the first-time voice model download (tens of megabytes).
   * Not called once the voice is stored in the browser.
   */
  onDownloadProgress?: (progress: VoiceDownloadProgress) => void;
  autoPlay?: boolean;
  sampleRate?: number;
  volume?: number;
}

export interface TextToSpeechControls {
  speak: (text: string) => Promise<void>;
  /** Enqueue multiple sentences (split on `.!?;` and the Hindi `।`) for lower latency. */
  speakSentences: (text: string, signal?: AbortSignal) => Promise<void>;
  stopSpeaking: () => void;
  isReady: () => boolean;
}

export type SpeechConversationTurn = {
  role: "user" | "assistant";
  content: string;
};

export type FillerLlmPurpose = "filler-short" | "filler-long";

export type FillerLlmMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

/** OpenAI-compatible chat body the SDK POSTs to your `apiEndpoint`. */
export type FillerChatCompletionRequest = {
  model: string;
  messages: FillerLlmMessage[];
  stream: false;
};

/** Optional advanced hook (same `messages` the default path would send). */
export type FillerLlmRequest = {
  purpose: FillerLlmPurpose;
  model?: string;
  messages: FillerLlmMessage[];
  partialTranscript: string;
  languageHint?: string;
};

export type CompleteFillerFn = (
  request: FillerLlmRequest,
  context: { signal?: AbortSignal },
) => Promise<string>;

export interface SpeechToSpeechHeuristics {
  /**
   * Your server URL that accepts **OpenAI-compatible** chat completions
   * (`POST` JSON: `{ model, messages, stream: false }`).
   * The SDK sends `Authorization: Bearer <apiKey>` where `apiKey` is **your**
   * server access token (not the upstream LLM provider key).
   */
  /** Required when fillers are enabled. */
  apiEndpoint?: string;
  /** Bearer token your server validates (required when fillers are enabled). */
  apiKey?: string;
  /** Upstream model id your server uses (required when fillers are enabled). */
  model?: string;
  /** Override the default HTTP filler client (same messages + OpenAI response parsing). */
  completeFiller?: CompleteFillerFn;
  /**
   * @deprecated Use `apiEndpoint`.
   */
  llmEndpoint?: string;
  /**
   * @deprecated Use `apiEndpoint` + `apiKey` (OpenAI-shaped body).
   */
  fillerCompletionUrl?: string;
  /** Optional extra header (e.g. secondary secret) sent with filler requests. */
  secretKey?: string;
  /**
   * After ~5s of speech (from first partial), LLM generates a brief acknowledgment.
   * Emitted via `onFillerGenerated` and synthesized into the shared audio queue.
   */
  shortFillerWords?: boolean;
  /**
   * After ~10s of speech, LLM generates a short rephrase of the partial transcript.
   */
  longFillerWords?: boolean;
  /** Ms from speech start before short filler (default `5000`). */
  shortFillerDelayMs?: number;
  /** Ms from speech start before long filler (default `10000`). */
  longFillerDelayMs?: number;
  /** LLM timeout for filler requests (default `15000`). */
  fillerRequestTimeoutMs?: number;
  /**
   * Replace the default short-filler **system** prompt.
   * Defaults: import `DEFAULT_SHORT_FILLER_SYSTEM_PROMPT` from `speech-to-speech`.
   */
  shortFillerSystemPrompt?: string;
  /**
   * Replace the default long-filler **system** prompt.
   * Defaults: import `DEFAULT_LONG_FILLER_SYSTEM_PROMPT` from `speech-to-speech`.
   */
  longFillerSystemPrompt?: string;
  languageHint?: string;
  /** Max user+assistant turns kept for filler context (default `10`). */
  maxHistoryTurns?: number;
}

export type SpeechToSpeechAgentState = "idle" | "listening" | "speaking";

export interface SpeechToSpeechInitConfig {
  stt: SpeechToSpeechSttConfig;
  tts: TextToSpeechInitConfig;
  /**
   * When true (default), speech during playback interrupts the assistant.
   * When false, speech starts are ignored until playback finishes.
   */
  bargeIn?: boolean;
  /**
   * When true (default) and `bargeIn` is on, playback pauses and the mic
   * opens. Two or more words (or stop/wait/no/hey/hold) confirms the
   * interrupt; anything shorter resumes from the pause and drops the
   * transcript. When false, speech during playback clears the queue
   * immediately.
   */
  smartBargeIn?: boolean;
  /**
   * Extra single words that count as an interruption on their own, in any
   * language or script, for example `["basta", "arrête"]`. Added to the
   * built-in list (stop, wait, no, hey, hold, pause, and the Hindi रुको,
   * रुकिए, रुक, बस, नहीं, ruko, rukiye, ruk, bas, nahi, nahin). Each entry
   * is one word; an entry of several words is ignored, because two or
   * more words interrupt anyway.
   */
  interruptWords?: string[];
  /**
   * An experiment, off unless set. `vad` mode with `bargeIn`: a small
   * speech model in the page listens to each short sound at the
   * microphone for "stop", "wait" or "no", the words Chrome's recogniser
   * seldom writes when they are said alone over the assistant's voice.
   *
   * When the voice detector has paused the reply for a sound, and the
   * model hears nothing but a stop word in it, the reply is stopped at
   * once (`onBargeIn`), without waiting for the recogniser. A sound the
   * detector did not pause the reply for is only reported. With
   * `quietMoment`, a lone stop word heard while no reply is in progress
   * is the user's turn when the recogniser writes nothing for it.
   *
   * Turning it on downloads the model (32 to 35 MB) and its engine (1 MB),
   * once; the browser keeps them. Nothing is fetched while it is off.
   * English, or Hindi with `language: "hi"` and the Hindi model file. See
   * `onStopWordModel` for what it reports.
   */
  stopWordModel?: false | StopWordModelConfig;
  /**
   * `vad` mode: do not let the assistant's own voice, heard back through
   * the loudspeaker, count as the user speaking.
   *
   * The voice detector reports the assistant's voice as speech however
   * faint it is. The guard compares how loud the microphone is with how
   * loud the assistant is playing, learns how much of the loudspeaker
   * reaches the microphone, and takes speech during a reply as the user's
   * only when the microphone is louder than that echo by `marginDb`.
   *
   * A user who is no louder at the microphone than the loudspeaker is
   * cannot interrupt while the guard is on; headphones or a lower volume
   * fix that.
   *
   * @default true (margin 6 dB)
   */
  echoGuard?: boolean | { marginDb?: number };
}

export interface StopWordModelConfig {
  /**
   * Where the model file is: TinyASR's `en.tzf.gz`, or `hi-mr-ur.tzf.gz`
   * for Hindi. The page must be allowed to fetch it (same origin, or CORS
   * headers). The library has no address of its own: host the file, or name
   * a public copy.
   */
  modelUrl: string;
  /**
   * Where the engine that runs it is: TinyASR's `tinyasr-relaxed.wasm` (or
   * `tinyasr.wasm` for browsers without relaxed SIMD), of the version the
   * model file is for. It is code: name a copy that cannot change under you.
   */
  engineUrl: string;
  /**
   * The language the model writes: `"en"` listens for stop, wait and no,
   * `"hi"` for रुको, रुकिए, रुक, बस and नहीं, and the English three. The Hindi
   * side has been tried with computer voices only.
   * @default "en"
   */
  language?: StopWordModelLanguage;
  /**
   * false: listening only. Everything it hears is reported, and it never
   * stops a reply.
   * @default true
   */
  act?: boolean;
  /**
   * An experiment inside the experiment, off unless set. true: a lone stop
   * word the model hears while no reply is in progress becomes the user's
   * turn when the recogniser writes no words for it. Chrome's recogniser
   * often writes nothing for one short word, also in a quiet moment, and
   * the word is then lost. The recogniser's own words, when it has any,
   * are still what the app gets. With `act: false` it is only reported.
   * @default false
   */
  quietMoment?: boolean;
  /**
   * A model of the app's own, or a stand-in for tests, in place of the
   * built-in one; the addresses are then not used. `load()` is called when a
   * conversation starts (again after a failure), `destroy()` when the
   * conversation's controls are destroyed: give each set of controls a
   * model of its own.
   */
  model?: StopWordModel;
}

/** What the stop-word model reports. See `SpeechToSpeechHandlers.onStopWordModel`. */
export type StopWordModelEvent =
  | {
      type: "state";
      /** `loading`: being fetched or started. `ready`: listening. `failed`: not available; the conversation goes on without it. */
      state: "loading" | "ready" | "failed";
      /** `ready`: how long loading took, in ms. */
      ms?: number;
      /** `failed`: why. */
      message?: string;
    }
  | {
      type: "heard";
      /** The words the model made of the sound, in small letters. Empty: no word. */
      words: string[];
      /** The stop word, when the sound was nothing else ("stop", "no no"); otherwise null. */
      stopWord: string | null;
      /** How long the model took, in ms. */
      ms: number;
      /** How long the sound was, in ms. */
      soundMs: number;
      /** The reply was stopped because of this. */
      acted: boolean;
      /**
       * `quietMoment`: no reply was in progress, and the word was taken for
       * the user's turn. It is that turn's text unless the recogniser writes
       * words for it.
       */
      asTurn: boolean;
      /**
       * How long the microphone had been quiet before the sound began, in
       * ms. null: not known. A word less than 700 ms after other sound is
       * not taken in a quiet moment: it is as likely a piece of somebody's
       * running talk as a word said on its own.
       */
      quietBeforeMs: number | null;
      /** Why it was, or was not, acted on: a sentence for a log. */
      why: string;
    };

/** Second argument to `useSpeechToSpeech`. */
export interface SpeechToSpeechUseOptions {
  /**
   * Same player as `useTextToSpeech({ player })` so agent replies, barge-in,
   * fillers, and `onAgentStateChange` use one queue.
   */
  player?: SharedAudioPlayer;
}

export interface SpeechToSpeechHandlers {
  onLog?: SpeechLogHandler;
  onInterimTranscript?: (transcript: string) => void;
  /**
   * Web Speech final text is ready. Fires synchronously from `stt.stop()` — not after
   * filler playback finishes. Queued fillers begin playing when this callback returns.
   * Enqueue agent TTS via `speakSentences` (same shared queue).
   */
  onFinalTranscript?: (transcript: string) => void;
  onFillerGenerated?: (type: "short" | "long", text: string) => void;
  onSpeakingChange?: (speaking: boolean) => void;
  onAgentStateChange?: (state: SpeechToSpeechAgentState) => void;
  /**
   * A barge-in was confirmed (real interrupt). Playback is already cleared.
   * Abort any in-flight agent LLM request here; `onFinalTranscript` follows
   * with the interrupting utterance.
   */
  onBargeIn?: () => void;
  /**
   * `stopWordModel` only: the model's state (loading, ready, failed) and
   * every short sound it has listened to, with what it heard and whether
   * the reply was stopped for it.
   */
  onStopWordModel?: (event: StopWordModelEvent) => void;
  /** Web Speech hold changed. Speech over playback lifts the hold. */
  onMicrophonePauseChange?: (paused: boolean) => void;
  /**
   * Listening stopped and cannot continue. Either speech recognition failed
   * (microphone denied or missing, unsupported language, repeated browser
   * failures), or, in VAD mode, voice detection could not start or lost the
   * microphone: `not-allowed`, `audio-capture` or `vad-failed`.
   */
  onError?: (error: SpeechRecognitionFailure) => void;
  /** See {@link SpeechToTextHandlers.onRecognitionSetup}. */
  onRecognitionSetup?: (setup: RecognitionSetup) => void;
  /**
   * See {@link SpeechToTextHandlers.onListeningReady}. In `vad` mode
   * recognition opens when the voice detector hears speech, so this fires
   * once per utterance and `delayMs` is how much of its start was missed.
   */
  onListeningReady?: (info: ListeningReadyInfo) => void;
  /** See {@link SpeechToTextHandlers.onListeningInterrupted}. */
  onListeningInterrupted?: () => void;
  /**
   * Prefer consumer-owned chat history for filler LLM context.
   * When omitted, the SDK keeps the last `maxHistoryTurns` turns internally.
   */
  getConversationHistory?: () => SpeechConversationTurn[];
}

export interface SpeechToSpeechControls {
  /**
   * Opens the session only (agent TTS, history, agent state). Does not start the mic,
   * VAD, or Web Speech in either mode — call {@link startTranscription} for that.
   */
  startConversation: () => Promise<void>;
  /** Stop the session, clear playback queue, and cancel in-flight STT (no final). */
  stopConversation: () => void;
  /**
   * After {@link startConversation}: `manual` starts Web Speech + fillers;
   * `vad` starts neural VAD (Web Speech opens on validated speech).
   */
  startTranscription: () => Promise<boolean>;
  /**
   * `manual` only — end the current utterance and emit {@link SpeechToSpeechHandlers.onFinalTranscript}.
   * Queued filler audio plays after the callback (same as VAD final).
   */
  pauseTranscription: () => boolean;
  /**
   * `manual` only — start the next utterance after {@link pauseTranscription}.
   * Alias: same role as STT {@link SpeechToTextControls.stopTranscription} for a turn boundary.
   */
  resumeTranscription: () => boolean;
  /** `manual` only — same as {@link pauseTranscription} (STT-style naming). */
  stopTranscription: () => boolean;
  /**
   * Stop Web Speech without emitting a final transcript. Transcript is kept.
   * `vad`: VAD keeps listening. `manual`: call {@link resumeMicrophone} to continue.
   */
  pauseMicrophone: () => boolean;
  /** Start Web Speech again after {@link pauseMicrophone}. */
  resumeMicrophone: () => Promise<boolean>;
  clearTranscription: () => void;
  /** Replace SDK-managed history (ignored when `getConversationHistory` is provided). */
  setConversationHistory: (turns: SpeechConversationTurn[]) => void;
  /** Append a turn after the consumer processes an LLM reply (SDK-managed history only). */
  appendConversationTurn: (turn: SpeechConversationTurn) => void;
  /** Agent TTS: prefer `useTextToSpeech({ player }).speak()` with the same `player`. */
  /**
   * `text`: the words spoken in this audio, if you know them. They are used
   * for one thing: a lone stop word that the assistant has just said itself
   * is not taken for the user's where the echo guard cannot tell.
   */
  enqueueAudioIntoPlayer: (
    audio: Float32Array,
    sampleRate?: number,
    text?: string,
  ) => void;
  /** Resume queue drain after {@link stopSpeaking}. */
  startSpeaking: () => void;
  /** Pause playback; keeps queued audio. */
  stopSpeaking: () => void;
  resumeSpeaking: () => void;
  /** Stop playback and drop queue. */
  clearSpeaking: () => void;
  /**
   * `manual`: open utterance (Web Speech active, not mic-held).
   * `vad`: Web Speech listening after VAD opened the mic.
   */
  isTranscriptionActive: () => boolean;
  destroy: () => void;
}

export type SharedAudioPlayerConfig = AudioPlayerConfig;

/** Live TTS playback + Piper synthesis snapshot (shared queue). */
export interface SpeechAudioState {
  /** A clip is currently outputting from the shared queue. */
  isPlaying: boolean;
  /** Clips waiting to play (active clip is not counted). */
  queueSize: number;
  /** At least one `synthesize` (agent, filler, or `speak*`) is in flight. */
  isSynthesizing: boolean;
}

export interface SharedAudioPlayer {
  configure: (config: SharedAudioPlayerConfig) => void;
  /** `text`: the words spoken in this audio, if they are known. */
  enqueue: (audio: Float32Array, sampleRate?: number, text?: string) => void;
  playAudiosFromQueue: () => void;
  stop: () => void;
  /** Pause the sounding clip and keep its unplayed tail at the front of the queue. */
  pauseKeepingPosition: () => void;
  resume: () => void;
  clearQueue: () => void;
  stopAndClear: () => void;
  /** Drop the first N clips. */
  discardQueuedBefore: (count: number) => void;
  /**
   * Stop what is sounding and drop every queued clip of the assistant's
   * reply; fillers stay. Used when the user interrupts. The first
   * `queuedBefore` clips (those queued when the interruption began) are
   * dropped whatever they are.
   */
  discardAgentAudio: (queuedBefore?: number) => void;
  /** Drop the fillers queued after the first `queuedBefore` clips. */
  discardFillers: (queuedBefore?: number) => void;
  /** Queued clips of the assistant's reply (fillers not counted). */
  getAgentQueueSize: () => number;
  /**
   * How loud the audio being played is right now (RMS, full scale 1).
   * Optional: a player of your own may leave it out, and the echo guard
   * is then off.
   */
  getOutputLevel?: () => number;
  /**
   * The words of the clips that are sounding now or stopped sounding within
   * the last `withinMs`, for clips queued with their words. Optional: a
   * player of your own may leave it out, and the assistant's own words are
   * then not known.
   */
  getRecentlySpokenText?: (withinMs: number) => string[];
  waitUntilIdle: () => Promise<void>;
  setVolume: (volume: number) => void;
  setStatusCallback: (cb: (status: string) => void) => void;
  setPlayingChangeCallback: (cb: (playing: boolean) => void) => void;
  /** Subscribe without clobbering {@link setPlayingChangeCallback} (React hooks). */
  addPlayingChangeListener: (cb: (playing: boolean) => void) => () => void;
  /** Fires when {@link getQueueSize} changes (enqueue, dequeue, clear). */
  addQueueChangeListener: (cb: (queueSize: number) => void) => () => void;
  getQueueSize: () => number;
  isPlaying: () => boolean;
}
