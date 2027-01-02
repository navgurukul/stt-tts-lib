/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import { STTLogic } from "../stt/stt-logic.js";
import {
  VADController,
  describeVadFailure,
  type VadFailure,
  type VadShortSound,
} from "../stt/vad-controller.js";
import {
  createTinyasrStopWordModel,
  loneStopWord,
  type StopWordModel,
} from "../stt/stop-word-model.js";
import { internalSpeechState } from "../internal/speech-state.js";
import { cancelPendingSpeech, speechRuntime } from "./runtime.js";
import { isSynthesizingActive, trackSynthesis } from "./synthesis-state.js";
import { EchoGuard, OUTPUT_SILENT } from "./echo-guard.js";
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
  StopWordModelEvent,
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

/**
 * Listening ahead (`stt.listenAhead`, `vad` mode): the recogniser is open
 * while the conversation waits for the user, so that it has already heard
 * the first words when the VAD reports speech.
 */
/** How often to look again when the assistant has stopped but may go on. */
const LISTEN_AHEAD_RECHECK_MS = 250;
/** Open anyway once the assistant has been silent this long. */
const LISTEN_AHEAD_MAX_WAIT_MS = 1500;
/** Stop listening ahead after this long with no turn. */
const LISTEN_AHEAD_IDLE_MS = 120_000;
/** How long the text heard while waiting is remembered, to find a turn's start. */
const LISTEN_AHEAD_HISTORY_MS = 3000;
/**
 * How far back a turn can reach for its first words. The VAD confirms
 * speech only once enough of it has added up, which for short words with
 * gaps between them ("one ... two ... three") can be a second or two
 * after the first one. Not further: a sound that has gone on for longer
 * with so little speech in it is not this speaker.
 */
const TURN_REACH_BACK_MS = 2500;
/**
 * Words reported before the VAD noticed a sound are taken into a turn only
 * as a new utterance: the recogniser had added no word for this long
 * before the first of them. Words that carry on from earlier ones are the
 * end of somebody else's sentence.
 */
const EARLY_WORDS_QUIET_MS = 500;
/** The VAD notices a sound about this long after it began. */
const SOUND_NOTICE_MS = 100;
/**
 * The VAD's own default for the pause that ends a turn. A turn that the
 * VAD has confirmed also takes the words the recogniser reported up to one
 * such pause before the VAD noticed a sound: the VAD can miss a soft first
 * word ("one" of "one two three"), and a gap shorter than the pause that
 * ends a turn does not start a new one either. Only a new utterance: see
 * `EARLY_WORDS_QUIET_MS`.
 */
const DEFAULT_TURN_PAUSE_MS = 1200;
/**
 * A sound the VAD called too short ("yes", "no", "five") is a turn after
 * all if the recogniser has words for it by this long after the VAD gave
 * up on it.
 */
const SHORT_TURN_WAIT_MS = 800;
/**
 * ...and no more words than fit in a sound that short. More words than
 * that from a sound with almost no speech in it are a faint or far voice.
 */
const SHORT_TURN_MAX_WORDS = 3;
/**
 * A turn taken from such a sound ends when the recogniser has reported no
 * new word for this long. The VAD did not hear this speech, so it cannot
 * say when it is over; ending the turn at once would cut off a speaker who
 * is still talking.
 */
const SHORT_TURN_QUIET_MS = 800;
/**
 * Where the recogniser listens through the assistant's replies: a single
 * stop word it reports is taken once nothing has followed it for this
 * long. The first word of a sentence (the assistant's own, coming back
 * from the loudspeaker) is followed by the next within this time. Reasoned,
 * not measured: the log lines say how late words come.
 */
const INTERRUPT_WORD_SETTLE_MS = 300;
/**
 * A stop word said again is still only a stop word: "stop stop", "no no
 * no". Up to this many stop words, and nothing else, are taken as one is.
 * Measured with a person's voice (20 and 21 December 2026, a laptop's
 * loudspeakers): said once over the assistant, a stop word was written
 * by Chrome in none of 24 tries; people then said it again, and where
 * Chrome wrote anything it was the word twice.
 */
const INTERRUPT_WORD_REPEATS = 3;
/**
 * Such a word is believed only if a voice was at the microphone within
 * this long before the recogniser reported it: the recogniser reports a
 * short word well after it was said. A sound that comes after the report
 * cannot have been the word, and does not count.
 */
const INTERRUPT_WORD_EVIDENCE_MS = 2200;
/**
 * Where the echo guard cannot tell whose voice it was, such a word is not
 * believed if a clip that sounded within this long holds the same word:
 * it is then taken for the assistant's own, coming back from the
 * loudspeaker. Reasoned, not measured, like the two above.
 */
const INTERRUPT_WORD_OWN_WORDS_MS = 3000;
/**
 * `quietMoment`: a stop word is taken for the user's turn only when the
 * microphone had been quiet for this long before it. In a room where
 * somebody was talking the model was asked about 36 pieces of that talk
 * and heard a lone "no" in one, which became a turn nobody meant; other
 * sound had ended about 0.4 s before it. A word a person says on its own
 * has a pause before it. The number is a first guess: one such turn was
 * seen, and the computer voice's words in a quiet room had 0.9 s or more.
 */
const QUIET_WORD_ALONE_MS = 700;
/**
 * Words heard while a reply is paused are compared with what the
 * assistant said in the clips that sounded within this long. The
 * recogniser reports words late, and the pause itself takes a moment.
 */
const OWN_ECHO_WINDOW_MS = 8000;
/**
 * What a recogniser may write for a word: words in one group count as the
 * same word. Used both ways: for the assistant's own words coming back
 * from the loudspeaker, and for a stop word the user says over the
 * assistant, which the recogniser often gets with its first sound cut off
 * ("top" for "stop": measured with a person's voice, 20 December 2026).
 * Each group also joins the two scripts a Hindi word is written in.
 */
const SOUND_ALIKE: readonly (readonly string[])[] = [
  ["stop", "top"],
  ["no", "know", "nope"],
  ["wait", "weight"],
  ["hey", "hay"],
  ["pause", "paws"],
  ["bas", "bus", "बस"],
  ["nahi", "nahin", "नहीं", "नही"],
  ["ruko", "rukiye", "ruk", "रुको", "रुकिए", "रुक"],
];
/**
 * Could `spoken`, a word of the assistant's, come back from the recogniser
 * as the stop word `stop`? The same word, one that sounds like it, or a
 * longer form of it ("stopped", "waiting").
 */
function soundsLike(spoken: string, stop: string): boolean {
  if (spoken === stop) return true;
  for (const group of SOUND_ALIKE) {
    if (group.includes(stop) && group.includes(spoken)) return true;
  }
  return (
    stop.length >= 4 &&
    spoken.startsWith(stop) &&
    spoken.length - stop.length <= 4
  );
}

/** The same word, one written the same way, or one letter apart ("sun", "son" is not: too short). */
function nearlySameWord(a: string, b: string): boolean {
  if (a === b) return true;
  for (const group of SOUND_ALIKE) {
    if (group.includes(a) && group.includes(b)) return true;
  }
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 4 || long.length - short.length > 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i += 1;
  // One letter changed, or one letter more in the longer word.
  const rest = short.length === long.length ? i + 1 : i;
  return short.slice(rest) === long.slice(i + 1);
}

/**
 * Are the words in `heard`, two or more, a run of consecutive words in
 * `said`? Exported for tests.
 */
export function isRunOf(heard: string[], said: string[]): boolean {
  if (heard.length < 2 || heard.length > said.length) return false;
  for (let from = 0; from + heard.length <= said.length; from += 1) {
    let k = 0;
    while (k < heard.length && nearlySameWord(heard[k], said[from + k])) k += 1;
    if (k === heard.length) return true;
  }
  return false;
}
/**
 * How long the end of a turn waits for the recogniser to hand over its
 * last result. The browser reports the last word, or a correction, after
 * it has been told to stop; it usually closes the session well within
 * this time, and the log says how long it took.
 */
const LAST_RESULT_WAIT_MS = 600;
/** A sound's beginning is forgotten if the VAD has not ruled on it by then. */
const STALE_SOUND_MS = 15_000;
/**
 * Say at most this often that words arrived with no sound noticed, and
 * only for words that arrive this long after the VAD last noticed or
 * ruled on a sound: later than that they are not that sound's words.
 */
const UNNOTICED_WORDS_LOG_MS = 2000;
const UNNOTICED_WORDS_AFTER_SOUND_MS = 1500;

/** How often the echo guard compares the microphone with the assistant's output. */
const ECHO_SAMPLE_MS = 50;
/** After the assistant goes quiet, the room still rings for about this long. */
const ECHO_TAIL_MS = 200;
/** Keep comparing this long after the assistant stops: it may only be pausing. */
const ECHO_WATCH_AFTER_MS = 2000;

/** Phones: two users of one microphone is not established to work there. */
function isPhoneBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const agent = navigator.userAgent ?? "";
  if (/Android|iPhone|iPad|iPod/i.test(agent)) return true;
  // An iPad says it is a Mac; a Mac has no touch screen.
  return /Macintosh/i.test(agent) && (navigator.maxTouchPoints ?? 0) > 1;
}

/**
 * `text` without the words of `before` at its start.
 *
 * The recogniser may have rewritten some of those words since ("to" has
 * become "two"). As many words as still match are removed. If at least
 * half match and then differ, the rest of `before` is taken to have been
 * rewritten word for word and is removed by count. If `text` does not
 * begin with `before` at all, it is returned whole.
 */
export function textAfter(text: string, before: string): string {
  const skip = spokenWords(before);
  const trimmed = text.trim();
  if (skip.length === 0) return trimmed;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const wordsOf = tokens.map((token) => spokenWords(token));
  const words = wordsOf.flat();
  let matched = 0;
  while (
    matched < skip.length &&
    matched < words.length &&
    words[matched] === skip[matched]
  ) {
    matched += 1;
  }
  let cut = matched;
  if (
    matched < skip.length &&
    matched >= Math.ceil(skip.length / 2) &&
    words.length > skip.length
  ) {
    cut = skip.length;
  }
  if (cut === 0) return trimmed;
  // Whole tokens only: a token that the cut ends inside is kept. (Text
  // written without spaces is one token of many words.)
  let used = 0;
  let index = 0;
  while (index < tokens.length && used + wordsOf[index].length <= cut) {
    used += wordsOf[index].length;
    index += 1;
  }
  return tokens.slice(index).join(" ");
}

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
  const listenAhead =
    !manualMode && Boolean(stsConfig.stt.listenAhead ?? !isPhoneBrowser());
  /** Also while the assistant speaks. */
  const listenAlways = listenAhead && stsConfig.stt.listenAhead === "always";
  /** The recogniser listens to the VAD's microphone stream. */
  const sharedMicrophone =
    !manualMode && (stsConfig.stt.sharedMicrophone ?? !isPhoneBrowser());
  /** `stopWordModel`, where it can do anything: `vad` mode with interruptions. */
  const stopWordConfig =
    !manualMode && bargeIn && stsConfig.stopWordModel
      ? stsConfig.stopWordModel
      : null;
  const minSpeechMs = conversationVadOptions(stsConfig.stt.vad).minSpeechMs!;
  const turnPauseMs = stsConfig.stt.vad?.minSilenceMs ?? DEFAULT_TURN_PAUSE_MS;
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
  /** The VAD reported speech we accepted, and that speech has not ended. */
  let turnOpen = false;
  /** The recogniser failed while only waiting; it is tried again at the next speech. */
  let recogniserDown = false;
  /** That failure, kept back from the app unless the next turn shows it still matters. */
  let heldBackError: Parameters<NonNullable<SpeechToSpeechHandlers["onError"]>>[0] | null =
    null;
  /** Listening ahead ran into its idle limit; it starts again with the next turn. */
  let listenAheadIdle = false;
  /** What the recogniser heard before the user's turn began: not part of the turn. */
  let turnBaseline = "";
  /** Text heard while waiting, with the time each version arrived. */
  let waitingHeard: Array<{ at: number; text: string }> = [];
  /**
   * When the sound the VAD is looking at began: set by its first frame of
   * speech, cleared when the VAD has ruled on it and the ruling is acted on.
   */
  let soundBeganAt: number | null = null;
  /** That sound began while the assistant was audible: it may be its echo. */
  let soundOverReply = false;
  /** Waiting for the recogniser's words for a sound the VAD called too short. */
  let shortTurnTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The open turn was taken from a sound the VAD called too short. The
   * recogniser going quiet ends it, unless the VAD confirms speech first
   * and takes it over. Means nothing once the turn is closed.
   */
  let shortTurnOpen = false;
  let shortTurnEndTimer: ReturnType<typeof setTimeout> | null = null;
  /** The words of the latest text from the recogniser, and when they last changed. */
  let lastWords = "";
  let lastWordsAt = 0;
  /**
   * The words the recogniser had before the utterance it is on: speech
   * that began after it had added nothing for a while.
   */
  let utteranceBase = "";
  /**
   * A stop word (or the same said again: "stop stop") heard while a reply
   * is in progress, not yet taken: the words before it, and when it was
   * reported.
   */
  let interruptWord: {
    /** As the recogniser wrote it: "stop", "top top". */
    word: string;
    base: string;
    /** When the recogniser reported it. */
    at: number;
    /** `voiceEvidenceAt` as it stood then. */
    evidenceAt: number;
  } | null = null;
  let interruptWordTimer: ReturnType<typeof setTimeout> | null = null;
  /** `stopWordModel`: the model, once asked for, and how far it has got. */
  let stopWordModel: StopWordModel | null = null;
  let stopWordState: "off" | "loading" | "ready" | "failed" = "off";
  /** One sound is checked at a time; a sound that ends meanwhile is not checked. */
  let stopWordChecking = false;
  /** When the reply was last paused for a sound (`bargeHold`). */
  let bargeHoldAt = 0;
  /**
   * The stop word for which the model has just stopped the reply. If the
   * recogniser has no words for the turn, this is the turn's text.
   */
  let modelStopWord: string | null = null;
  /** When a turn's text last reached the app. */
  let lastTurnTextAt = 0;
  /** When a voice was last known to be at the microphone during a reply. */
  let voiceEvidenceAt = 0;
  /**
   * The turn's speech has ended and the recogniser has been told to stop;
   * its last result, and with it the turn's final, is still to come. The
   * turn stays open until then.
   */
  let finalPending = false;
  let lastSoundAt = 0;
  let unnoticedWordsLoggedAt = 0;
  let reopenTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The VAD reported speech during a reply and the echo guard took it for
   * the assistant's own voice. The VAD will not report a second start
   * while that stretch of speech lasts, so the guard keeps looking.
   */
  let echoSuspected = false;
  let echoTimer: ReturnType<typeof setInterval> | null = null;
  /** When the assistant's output was last audible. */
  let outputHeardAt = 0;
  /** How long ago the speech the echo guard has just judged began. */
  let speechBeganAgoMs = 0;
  /** What the echo guard's last opinion went by: words for a log line. */
  let echoGuardWhy = "";
  /** Since when no frames have come from the microphone during the echo watch. null: they are coming. */
  let micFramesMissingSince: number | null = null;
  /** The last stretch without microphone frames during the echo watch: how long, and when it ended. */
  let lastMicFrameGap: { ms: number; endedAt: number } | null = null;
  /**
   * The echo guard's levels were thrown away because the microphone's
   * frames stopped coming, and too few have come since to compare with.
   * Until there are enough, the guard cannot tell whose voice a sound is.
   */
  let levelsLostToFrameGap = false;
  /** The echo guard's last answer was "cannot tell", for that reason. */
  let echoGuardBlind = false;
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

  const transcriptSinceBarge = (): string =>
    textAfter(stt.getFullTranscript(), bargeTranscriptBaseline);

  /** A stop word that was settling is no longer waited on. */
  const forgetInterruptWord = () => {
    if (interruptWordTimer) clearTimeout(interruptWordTimer);
    interruptWordTimer = null;
    interruptWord = null;
  };

  const clearListenAheadTimers = () => {
    if (reopenTimer) clearTimeout(reopenTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (shortTurnTimer) clearTimeout(shortTurnTimer);
    if (shortTurnEndTimer) clearTimeout(shortTurnEndTimer);
    reopenTimer = null;
    idleTimer = null;
    shortTurnTimer = null;
    shortTurnEndTimer = null;
    forgetInterruptWord();
  };

  /** A final that is still waited for goes out now, with what has been reported. */
  const settlePendingFinal = () => {
    if (finalPending) stt.deliverPendingTranscript();
  };

  /** Close the recogniser and forget what it heard. Nothing is delivered. */
  const discardRecogniserSession = () => {
    suppressFinalTranscript = true;
    if (stt.isListeningActive()) stt.stop();
    suppressFinalTranscript = false;
    stt.clearTranscript();
    waitingHeard = [];
    lastWords = "";
    turnBaseline = "";
    soundBeganAt = null;
    forgetInterruptWord();
  };

  /**
   * Open the recogniser if the conversation is waiting for the user. The
   * one place that opens it ahead of speech; safe to call at any time.
   */
  const listenAheadIfWaiting = (keepText = false) => {
    if (!listenAhead || !conversationActive || !vadListeningActive) return;
    if (micPaused || turnOpen || bargeHold) return;
    if (recogniserDown || listenAheadIdle) return;
    if (stt.isListeningActive()) return;
    if (player.isPlaying() && !listenAlways) return;
    waitingHeard = [];
    lastWords = "";
    turnBaseline = "";
    stt.start({ fillers: false, preserveTranscript: keepText ? undefined : false });
    armIdleLimit();
  };

  /** A recogniser that only waits is closed after two minutes with no turn. */
  const armIdleLimit = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (turnOpen || bargeHold || !stt.isListeningActive()) return;
      listenAheadIdle = true;
      discardRecogniserSession();
      log(
        "[Listen-ahead] No turn for two minutes — the recogniser opens with the next speech",
        "info",
      );
    }, LISTEN_AHEAD_IDLE_MS);
  };

  /** The assistant speaks, or the microphone is paused: stop listening ahead. */
  const stopListeningAhead = () => {
    clearListenAheadTimers();
    if (!listenAhead || turnOpen || bargeHold) return;
    if (stt.isListeningActive()) discardRecogniserSession();
  };

  /** The assistant went quiet: listen ahead once its reply is over. */
  const listenAheadAfterPlayback = () => {
    if (!listenAhead) return;
    if (reopenTimer) clearTimeout(reopenTimer);
    reopenTimer = null;
    listenAheadIdle = false;
    const quietSince = Date.now();
    const look = () => {
      reopenTimer = null;
      if (player.isPlaying()) return;
      const replyOver = player.getQueueSize() === 0 && !isSynthesizingActive();
      if (replyOver || Date.now() - quietSince >= LISTEN_AHEAD_MAX_WAIT_MS) {
        listenAheadIfWaiting();
        return;
      }
      reopenTimer = setTimeout(look, LISTEN_AHEAD_RECHECK_MS);
    };
    look();
  };

  /** Text arrived while waiting: remember when, to tell a turn's words from earlier ones. */
  const noteHeardWhileWaiting = (text: string) => {
    const now = Date.now();
    waitingHeard.push({ at: now, text });
    // Keep the newest version older than the window too: it is the answer
    // to "what had been heard by then" for every later moment.
    // And everything since a sound the VAD is still looking at began.
    const cutoff = Math.min(
      now - LISTEN_AHEAD_HISTORY_MS,
      Math.max(soundBeganAt ?? now, now - STALE_SOUND_MS),
    );
    while (waitingHeard.length > 1 && waitingHeard[1].at <= cutoff) {
      waitingHeard.shift();
    }
    if (shortTurnTimer) {
      // These may be the words for the short sound that is being waited
      // on. Looked at after the recogniser has finished handing them over:
      // taking the turn closes the recogniser.
      if (wordsForSound() > 0) awaitShortTurn(0);
      return;
    }
    if (
      soundBeganAt === null &&
      now - lastSoundAt > UNNOTICED_WORDS_AFTER_SOUND_MS &&
      now - unnoticedWordsLoggedAt > UNNOTICED_WORDS_LOG_MS &&
      // A stop word that is being looked at may yet be taken.
      !interruptWord &&
      spokenWords(text).length > 0
    ) {
      unnoticedWordsLoggedAt = now;
      log(
        "[Listen-ahead] The recogniser reports words, but the voice detector has noticed no speech — not taken as a turn",
        "info",
      );
    }
  };

  /** The text the recogniser had reported by a moment in the wait. */
  const heardBy = (moment: number): string => {
    let text = "";
    for (const entry of waitingHeard) {
      if (entry.at <= moment) text = entry.text;
    }
    return text;
  };

  /**
   * A turn begins. Words the recogniser had reported before the user began
   * to speak are someone else's: results never arrive before the speech
   * they are for. `beganAgoMs` is how long ago the turn is taken to have
   * begun: see {@link turnBeganAgo}. `early`: that reaches back before
   * the sound the VAD noticed, for a first word it missed.
   */
  const markTurnStart = (beganAgoMs = minSpeechMs, early = false) => {
    // A stop word that was still settling is the first word of this turn,
    // whoever opens it. (The timers are cleared below, and it with them.)
    const settling = interruptWord;
    turnOpen = true;
    shortTurnOpen = false;
    listenAheadIdle = false;
    clearListenAheadTimers();
    turnBaseline = "";
    if (!listenAhead) return;
    // Text heard by a session that is no longer open is not in the
    // transcript any more.
    if (!stt.isListeningActive()) waitingHeard = [];
    const now = Date.now();
    const from = now - beganAgoMs;
    turnBaseline = heardBy(from);
    // When the VAD noticed the sound, or at the latest could have.
    const soundAt = soundBeganAt ?? now - minSpeechMs;
    if (early && from < soundAt) {
      // The turn reaches back before the sound, for a first word the VAD
      // missed. Only for a new utterance: words that follow earlier ones
      // without a quiet moment carry on a sentence that began before this
      // turn could have, somebody else's.
      let lastWordAt = -Infinity;
      let seen = "";
      let reachTo = from;
      for (const entry of waitingHeard) {
        if (entry.at > soundAt) break;
        const words = spokenWords(entry.text).join(" ");
        if (words === seen) continue;
        seen = words;
        // Text that went away (a new recogniser session) is not a word.
        if (!words) continue;
        if (entry.at > from) {
          if (entry.at - lastWordAt >= EARLY_WORDS_QUIET_MS) break;
          reachTo = entry.at;
        }
        lastWordAt = entry.at;
      }
      turnBaseline = heardBy(reachTo);
      // Whether the recogniser has settled the words says nothing here:
      // Chrome settles single words in the middle of a sentence.
      // Say when early words are taken, with the time, so that a log
      // shows how often and how early this happens.
      const early = waitingHeard.find(
        (entry) =>
          entry.at > reachTo &&
          entry.at <= soundAt &&
          spokenWords(textAfter(entry.text, turnBaseline)).length > 0,
      );
      if (early) {
        log(
          `[Listen-ahead] The turn begins with words the recogniser reported ${Math.round(soundAt - early.at)} ms before the voice detector noticed a sound`,
          "info",
        );
      }
    }
    if (
      settling &&
      spokenWords(turnBaseline).length > spokenWords(settling.base).length
    ) {
      // Worked out from a time, the turn would begin after that word: the
      // recogniser reported it longer ago than the turn reaches back.
      turnBaseline = settling.base;
    }
    waitingHeard = [];
    const soFar = textAfter(stt.getFullTranscript(), turnBaseline);
    if (soFar) handlers.onInterimTranscript?.(soFar);
  };

  const deliverFinalTranscript = (transcript: string) => {
    // A reply stopped by the stop-word model, and the recogniser wrote
    // nothing for the turn: the word the model heard is what was said.
    const modelWord = modelStopWord;
    modelStopWord = null;
    const trimmed = textAfter(transcript, turnBaseline) || modelWord || "";
    turnBaseline = "";
    holdPlaybackUntilFinal = false;
    stt.cancelPendingFillers();

    const unreported = heldBackError;
    heldBackError = null;
    if (!trimmed) {
      stt.clearTranscript();
      internalSpeechState.setSpeaking(false);
      // The recogniser failed while waiting, and now a turn has produced
      // nothing: the app needs to know after all.
      if (unreported) handlers.onError?.(unreported);
      return;
    }

    lastTurnTextAt = Date.now();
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
    if (listenAhead) {
      const words = spokenWords(text).join(" ");
      if (words !== lastWords) {
        const now = Date.now();
        if (listenAlways) noteUtterance(words, now);
        lastWords = words;
        lastWordsAt = now;
        // New words in a turn that only the recogniser can end.
        if (shortTurnOpen && turnOpen) holdShortTurn();
      }
    }
    if (listenAhead && !turnOpen && !bargeHold) {
      // Nobody is speaking yet as far as the VAD can tell. The app sees
      // text only once a turn has begun.
      noteHeardWhileWaiting(text);
      return;
    }
    handlers.onInterimTranscript?.(
      listenAhead ? textAfter(text, turnBaseline) : text,
    );
  };

  const sttInstance = new STTLogic(
    (message, level) => log(message, level),
    (transcript) => {
      const awaited = finalPending;
      finalPending = false;
      if (!suppressFinalTranscript && (!manualMode || pendingManualFinal || bargeHold)) {
        pendingManualFinal = false;
        deliverFinalTranscript(transcript);
      }
      if (awaited) {
        // The turn that was kept open for this final is over now.
        turnOpen = false;
        listenAheadIfWaiting();
      }
    },
    {
      continueOnSilence: true,
      language: stsConfig.stt.language,
      preserveTranscriptOnStart: stsConfig.stt.preserveTranscriptOnStart,
      transcriptDedupe: stsConfig.stt.transcriptDedupe,
      cumulativeFinals: stsConfig.stt.cumulativeFinals,
      onDeviceRecognition: stsConfig.stt.onDeviceRecognition,
      onDeviceQuality: stsConfig.stt.onDeviceQuality,
      onDevicePackWaitMs: stsConfig.stt.onDevicePackWaitMs,
      microphone: stsConfig.stt.microphone,
      microphoneConstraints: stsConfig.stt.microphoneConstraints,
      onRecognitionSetup: (setup) => handlers.onRecognitionSetup?.(setup),
      onListeningReady: (info) => handlers.onListeningReady?.(info),
      onListeningInterrupted: () => handlers.onListeningInterrupted?.(),
      audioTrack: sharedMicrophone
        ? () => micVad?.getAudioTrack?.() ?? null
        : undefined,
      onError: (error) => {
        if (listenAhead && !turnOpen && !bargeHold) {
          // The recogniser failed while only waiting. The user did nothing
          // to cause it: fall back to opening it when they speak, where a
          // failure is reported as before.
          recogniserDown = true;
          heldBackError = error;
          waitingHeard = [];
          turnBaseline = "";
          clearListenAheadTimers();
          log(
            `[Listen-ahead] ${error.message} The recogniser will be tried again at the next speech.`,
            "warning",
          );
          return;
        }
        handlers.onError?.(error);
      },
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
    if (!ownPlayingListener) onPlayingChanged(playing);
  });

  const onPlayingChanged = (playing: boolean) => {
    if (!conversationActive) return;
    if (playing) startEchoWatch();
    onPlayingForListenAhead(playing);
  };

  const onPlayingForListenAhead = (playing: boolean) => {
    if (!listenAhead || !conversationActive) return;
    if (!playing) listenAheadAfterPlayback();
    else if (!listenAlways) stopListeningAhead();
  };
  // A listener of our own where the player has them: the callback above is
  // a single slot that an app may replace.
  const ownPlayingListener =
    !manualMode && typeof player.addPlayingChangeListener === "function"
      ? player.addPlayingChangeListener(onPlayingChanged)
      : null;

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
  /**
   * A stop word, or a word the recogniser writes in one's place ("top"
   * for "stop"). Only ever asked of a word that stands alone.
   */
  const isInterruptWord = (word: string): boolean =>
    interruptWords.has(word) ||
    SOUND_ALIKE.some(
      (group) => group.includes(word) && group.some((w) => interruptWords.has(w)),
    );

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
    return words.length === 1 && isInterruptWord(words[0]);
  };

  /**
   * The words heard while the reply was paused: are they only what the
   * assistant itself has just said, coming back from the loudspeaker? Two
   * or more words that follow one another in its own clips are. The price:
   * a user who says nothing but a run of the assistant's last words does
   * not interrupt it. One word more, or one word different, and they do.
   */
  const isOwnEcho = (heard: string): boolean => {
    if (typeof player.getRecentlySpokenText !== "function") return false;
    const words = spokenWords(heard);
    if (words.length < 2) return false;
    const texts = player.getRecentlySpokenText(OWN_ECHO_WINDOW_MS);
    if (!Array.isArray(texts)) return false;
    const said = texts.flatMap((text) =>
      typeof text === "string" ? spokenWords(text) : [],
    );
    return isRunOf(words, said);
  };

  /** The reply is paused and the sound is over: was it an interruption? */
  const ruleOnPause = () => {
    const heard = transcriptSinceBarge();
    if (!isRealInterrupt(heard)) {
      resumeAfterFalseBarge();
    } else if (isOwnEcho(heard)) {
      log(
        `[Barge-in] "${heard}" is what the assistant itself said in the last ${OWN_ECHO_WINDOW_MS} ms — taken for its echo`,
        "info",
      );
      resumeAfterFalseBarge(true);
    } else {
      confirmBarge();
    }
  };

  /** `ownEcho`: the sound that paused the reply was the assistant's own voice. */
  const resumeAfterFalseBarge = (ownEcho = false) => {
    if (listenAlways && stt.isListeningActive()) {
      // The recogniser stays open. Its word for this sound may still be on
      // the way (the browser reports a short word late), and is then
      // judged as a stop word of its own: see `noteUtterance`. What it has
      // heard so far belongs to no turn.
      waitingHeard = [{ at: 0, text: stt.getFullTranscript() }];
      // While the reply was paused there was no echo to compare with. The
      // sound that paused it counts as a voice at the microphone. Not so
      // when it has just been found to be the assistant's own: then
      // nothing in this stretch was a voice.
      voiceEvidenceAt = ownEcho ? 0 : Date.now();
      armIdleLimit();
      log(
        "[Listen-ahead] The recogniser stays open: a word for that sound may still come",
        "info",
      );
    } else {
      suppressFinalTranscript = true;
      if (stt.isListeningActive()) stt.stop();
      suppressFinalTranscript = false;
      stt.clearTranscript();
    }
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
      bargeHoldAt = Date.now();
      // With the recogniser already open, the user's first word ("stop")
      // was heard before the VAD reported speech: it counts. What was
      // heard before they began to speak does not.
      bargeTranscriptBaseline = listenAlways
        ? turnBaseline
        : stt.getFullTranscript().trim();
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
      ruleOnPause();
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

  const echoGuardConfig = stsConfig.echoGuard;
  const echoGuard =
    !manualMode && bargeIn && echoGuardConfig !== false
      ? new EchoGuard(
          typeof echoGuardConfig === "object" && echoGuardConfig !== null
            ? echoGuardConfig.marginDb
            : undefined,
        )
      : null;
  /** Both levels can be read: the guard has something to compare. */
  const echoLevels = (): { mic: number | null; out: number } | null => {
    const vad = micVad;
    if (!echoGuard || !vad) return null;
    if (typeof player.getOutputLevel !== "function") return null;
    if (typeof vad.getInputLevel !== "function") return null;
    // Frames arrive in bursts: look back far enough to always find some.
    return { mic: vad.getInputLevel(ECHO_SAMPLE_MS * 3), out: player.getOutputLevel() };
  };

  const stopEchoWatch = () => {
    if (echoTimer) clearInterval(echoTimer);
    echoTimer = null;
    echoSuspected = false;
    micFramesMissingSince = null;
    lastMicFrameGap = null;
    levelsLostToFrameGap = false;
    echoGuard?.clearLevels();
  };

  /**
   * Is the speech the VAD hears the user's? `false`: it is, as far as can
   * be told, the assistant's own voice. `null`: the guard cannot tell
   * (it has learnt nothing yet, or has nothing to compare).
   */
  const userIsSpeaking = (): boolean | null => {
    echoGuardBlind = false;
    if (!echoGuard || !echoTimer || echoGuard.coupling() === null) return null;
    const over = echoGuard.userOverEcho();
    if (over !== null) {
      // Louder for 150 ms, measured over a window of 400.
      speechBeganAgoMs = 400;
      echoGuardWhy = over
        ? "the microphone was louder than the echo for 150 ms"
        : "the microphone was not louder than the echo for 150 ms";
      return over;
    }
    // The assistant is silent at the moment. The room, and the VAD, are
    // still full of its last words for a little while: only speech heard
    // after that is the user's.
    const quietFrom = outputHeardAt + echoGuard.lagMs() + ECHO_TAIL_MS;
    const now = Date.now();
    if (now < quietFrom) {
      if (levelsLostToFrameGap) {
        // The levels went with the microphone's frames (a Bluetooth
        // microphone delivers its sound in bursts). That says nothing
        // about whose voice this is. "Not the user" here dropped a
        // tester's loud word on a headset, where there is no echo at all
        // (issue 30): the guard has no opinion until it can compare again.
        echoGuardWhy =
          "cannot tell: the microphone's frames had stopped coming, and too few have come since to compare with the assistant's level";
        echoGuardBlind = true;
        return null;
      }
      echoGuardWhy = `nothing to compare with: the assistant's level could not be set against the microphone's, and it sounded ${now - outputHeardAt} ms ago`;
      return false;
    }
    speechBeganAgoMs = now - quietFrom;
    // The VAD itself reports speech a frame or two short of minSpeechMs.
    const spoken = (micVad?.getSpeechMsSince?.(quietFrom) ?? 0) >= minSpeechMs * 0.8;
    echoGuardWhy = spoken
      ? "enough speech since the assistant's last words died away"
      : "too little speech since the assistant's last words died away";
    return spoken;
  };

  /**
   * What the echo guard had to go on, for the line that says it ignored a
   * sound. A result file must explain itself: on a Bluetooth headset the
   * guard ignored a tester's loud word in 13 of 24 tries, and the line
   * that said so gave no number (issue 30).
   */
  const echoGuardNumbers = (): string => {
    if (!echoGuard) return "";
    const n = echoGuard.numbers();
    const dB = (value: number | null) => (value === null ? "not known" : `${value} dB`);
    const now = Date.now();
    const frames =
      micFramesMissingSince !== null
        ? `no microphone frames for ${now - micFramesMissingSince} ms`
        : lastMicFrameGap
          ? `microphone frames last missing for ${lastMicFrameGap.ms} ms, ${now - lastMicFrameGap.endedAt} ms ago`
          : "microphone frames never missing";
    return `${echoGuardWhy}; microphone ${dB(n.micDb)}, echo expected ${dB(n.echoDb)}, louder for ${n.louderForMs} ms, delay ${n.lagMs} ms, learnt from ${n.learntFrom} samples, ${n.samples} in this stretch; ${frames}`;
  };

  const echoTick = () => {
    const levels = echoLevels();
    if (!levels || !conversationActive) {
      stopEchoWatch();
      return;
    }
    const now = Date.now();
    if (levels.out >= OUTPUT_SILENT) outputHeardAt = now;
    if (levels.mic === null || !vadListeningActive) {
      // No microphone frames (it is not open yet, or has stalled). That is
      // not silence: nothing can be learnt from it, and the two series are
      // no longer lined up.
      echoGuard!.clearLevels();
      levelsLostToFrameGap = vadListeningActive;
      if (vadListeningActive && micFramesMissingSince === null) micFramesMissingSince = now;
    } else {
      if (micFramesMissingSince !== null) {
        lastMicFrameGap = { ms: now - micFramesMissingSince, endedAt: now };
        micFramesMissingSince = null;
      }
      // Sampled through pauses too, so that the levels stay lined up in time.
      echoGuard!.sample(levels.mic, levels.out);
      if (!echoGuard!.tooFewLevels()) levelsLostToFrameGap = false;
      if (echoGuard!.userOverEcho() === true) voiceEvidenceAt = now;
    }

    if (echoSuspected && !turnOpen && !micPaused && userIsSpeaking() === true) {
      echoSuspected = false;
      log(
        `[Echo guard] The user is speaking — taking it as speech (${echoGuardNumbers()})`,
        "info",
      );
      // They began before now: the words heard since then are theirs.
      acceptVoiceStart(speechBeganAgoMs);
    }
    // A suspicion is normally ended by the VAD (its stretch of speech
    // ends) or by the user speaking. It is not kept for ever.
    const quietMs = player.isPlaying() ? 0 : now - outputHeardAt;
    if (
      quietMs > ECHO_WATCH_AFTER_MS * 3 ||
      (!echoSuspected && quietMs > ECHO_WATCH_AFTER_MS)
    ) {
      stopEchoWatch();
    }
  };

  const startEchoWatch = () => {
    if (echoTimer || !echoLevels()) return;
    outputHeardAt = Date.now();
    echoTimer = setInterval(echoTick, ECHO_SAMPLE_MS);
  };

  /** The VAD's first frame of speech: a sound has begun, of whatever kind. */
  const onMicVadSoundStart = () => {
    const now = Date.now();
    lastSoundAt = now;
    // More sound while the words for a short one were awaited: the VAD
    // rules again when this one ends, on both together.
    if (shortTurnTimer) clearTimeout(shortTurnTimer);
    shortTurnTimer = null;
    // A beginning with no ruling after it (the VAD was stopped in the
    // middle of a sound) is not kept for the next sound.
    if (soundBeganAt === null || now - soundBeganAt > STALE_SOUND_MS) {
      soundBeganAt = now - SOUND_NOTICE_MS;
      soundOverReply = player.isPlaying();
    }
  };

  /**
   * How far back the turn that the VAD has just confirmed reaches for its
   * words. To the first sound the VAD noticed: it reports speech at the
   * earliest `minSpeechMs` after it began, and later when the first words
   * were short. And one pause further: the VAD may not have noticed the
   * first word at all, while the recogniser did.
   */
  const turnBeganAgo = (): number => {
    // A sound that began over the assistant's voice began as its echo:
    // where in it the user started is not known.
    if (soundOverReply) return minSpeechMs;
    const sinceSound =
      soundBeganAt === null
        ? minSpeechMs
        : Math.max(minSpeechMs, Date.now() - soundBeganAt);
    // Where the recogniser listens through the assistant's replies, the
    // words before a sound may be the assistant's own: none are taken.
    if (listenAlways) return Math.min(sinceSound, TURN_REACH_BACK_MS);
    return Math.min(sinceSound + turnPauseMs, TURN_REACH_BACK_MS);
  };

  /** How many words the recogniser has for the sound the VAD is looking at. */
  const wordsForSound = (): number => {
    if (soundBeganAt === null) return 0;
    const heard = textAfter(stt.getFullTranscript(), heardBy(soundBeganAt));
    return spokenWords(heard).length;
  };

  const shortTurnPossible = (): boolean =>
    listenAhead &&
    conversationActive &&
    vadListeningActive &&
    !micPaused &&
    !turnOpen &&
    !bargeHold &&
    soundBeganAt !== null &&
    // A short sound over the assistant's voice is as likely its echo, and
    // the words the recogniser has for it are then the assistant's own.
    !soundOverReply &&
    stt.isListeningActive() &&
    !player.isPlaying();

  /** A sound that began this early may be the last of the assistant's own voice. */
  const withinEchoTail = (at: number): boolean =>
    echoGuard !== null && at < outputHeardAt + echoGuard.lagMs() + ECHO_TAIL_MS;

  /**
   * The VAD called a sound too short to be speech. If the recogniser has
   * a word or two for it, it was: a quick "yes" or "no" is shorter than
   * the VAD's minimum. Returns true once the sound is dealt with.
   */
  const tryShortTurn = (): boolean => {
    if (!shortTurnPossible()) return false;
    const began = soundBeganAt!;
    const words = wordsForSound();
    if (words === 0) return false;
    if (shortTurnTimer) clearTimeout(shortTurnTimer);
    shortTurnTimer = null;
    if (words > SHORT_TURN_MAX_WORDS) {
      soundBeganAt = null;
      log(
        `[Listen-ahead] ${words} words for a sound the voice detector called too short — a faint or far voice, not taken as a turn`,
        "info",
      );
      return true;
    }
    if (withinEchoTail(began)) {
      soundBeganAt = null;
      log("[Echo guard] A short sound as the assistant's voice ended — ignored", "info");
      return true;
    }
    log(
      "[Listen-ahead] Too short for the voice detector, but the recogniser heard words — taking it as a turn",
      "info",
    );
    // Not through the echo guard: it judges by loudness now, and this
    // sound is over. When it began is what tells it from the echo.
    // Only the words for the sound itself: here the VAD has not said that
    // anyone is speaking, so nothing from before the sound is taken.
    acceptVoiceStart(Date.now() - began);
    soundBeganAt = null;
    if (turnOpen) {
      shortTurnOpen = true;
      holdShortTurn();
    }
    return true;
  };

  /**
   * A turn taken from a short sound ends once the recogniser has reported
   * no new word for a while. Until then the speaker may still be talking:
   * the VAD, which did not hear this speech, cannot say.
   */
  const holdShortTurn = () => {
    if (shortTurnEndTimer) clearTimeout(shortTurnEndTimer);
    shortTurnEndTimer = null;
    if (!shortTurnOpen || !turnOpen) return;
    const quietFor = Date.now() - lastWordsAt;
    if (quietFor < SHORT_TURN_QUIET_MS && stt.isListeningActive()) {
      shortTurnEndTimer = setTimeout(holdShortTurn, SHORT_TURN_QUIET_MS - quietFor);
      return;
    }
    shortTurnOpen = false;
    onMicVadVoiceStop();
  };

  /**
   * Give the recogniser a moment to report the words for a short sound.
   * With `waitMs` 0 the words are there, and are taken on the next tick.
   */
  const awaitShortTurn = (waitMs = SHORT_TURN_WAIT_MS) => {
    if (shortTurnTimer) clearTimeout(shortTurnTimer);
    shortTurnTimer = null;
    if (!shortTurnPossible()) {
      soundBeganAt = null;
      return;
    }
    if (waitMs > 0 && tryShortTurn()) return;
    shortTurnTimer = setTimeout(() => {
      shortTurnTimer = null;
      if (tryShortTurn()) return;
      soundBeganAt = null;
      log("[VAD] A short sound, and the recogniser heard no words in it — ignored", "info");
    }, waitMs);
  };

  // -------------------------------------------------------------------
  // A single stop word, heard by the recogniser while a reply is in
  // progress (`listenAhead: "always"`). A spoken "stop" is about as long
  // as the VAD's minimum, and over the assistant's voice the VAD often
  // reports nothing at all, or reports the sound and its end before the
  // recogniser has the word. So the word is taken from the recogniser
  // alone: it opens the turn, the reply is paused, and the turn ends as a
  // short turn does. A stop word said again ("stop stop") is taken the
  // same way; any other two or more words are left to the VAD.
  //
  // Nothing here knows whose voice it was. The checks keep the assistant's
  // own words out (a new utterance, nothing after it, and where the echo
  // guard can tell, a voice louder than the echo); a stop word from
  // somebody else in the room, or from a television, stops the assistant.
  // -------------------------------------------------------------------

  /** Part of a reply is sounding, queued or still being made. */
  const replyInProgress = (): boolean =>
    player.isPlaying() || player.getQueueSize() > 0 || isSynthesizingActive();

  const interruptWordPossible = (): boolean =>
    listenAlways &&
    bargeIn &&
    conversationActive &&
    vadListeningActive &&
    !micPaused &&
    !turnOpen &&
    !bargeHold &&
    stt.isListeningActive() &&
    replyInProgress();

  /**
   * Was a voice at the microphone a moment ago? `null`: the echo guard
   * cannot tell (it is off, has learnt nothing yet, or is not watching).
   */
  const voiceAtMicrophone = (candidate: {
    at: number;
    evidenceAt: number;
  }): boolean | null => {
    if (!echoGuard || !echoTimer || echoGuard.coupling() === null) return null;
    return candidate.at - candidate.evidenceAt <= INTERRUPT_WORD_EVIDENCE_MS;
  };

  /**
   * Has a clip that sounded a moment ago this word in it? Known only for
   * audio that was queued with its words (`speak`, `speakSentences`, or
   * `enqueueAudioIntoPlayer` with its third argument), and only where the
   * player keeps track of them.
   */
  const assistantSaidLately = (word: string): boolean => {
    if (typeof player.getRecentlySpokenText !== "function") return false;
    const texts = player.getRecentlySpokenText(INTERRUPT_WORD_OWN_WORDS_MS);
    // A player of the app's own: take nothing for granted about its answer.
    if (!Array.isArray(texts)) return false;
    return texts.some(
      (text) =>
        typeof text === "string" &&
        spokenWords(text).some((spoken) => soundsLike(spoken, word)),
    );
  };

  /**
   * The recogniser's words have changed (`lastWords` still holds the old
   * ones). Keeps track of where the utterance it is on began, and looks
   * at that utterance: is it a stop word, or a few, and nothing else?
   */
  const noteUtterance = (words: string, now: number) => {
    const count = (joined: string) => (joined ? joined.split(" ").length : 0);
    if (!lastWords || count(words) < count(utteranceBase)) {
      // The first words of a session, or its text went away.
      utteranceBase = "";
    } else if (
      now - lastWordsAt >= EARLY_WORDS_QUIET_MS &&
      count(words) > count(lastWords)
    ) {
      utteranceBase = lastWords;
    }
    const said = spokenWords(textAfter(words, utteranceBase));
    const alone =
      said.length >= 1 &&
      said.length <= INTERRUPT_WORD_REPEATS &&
      said.every(isInterruptWord);
    if (!alone || !interruptWordPossible()) {
      if (interruptWord) {
        log(
          `[Stop word] "${interruptWord.word}" was not the whole of it — left to the voice detector`,
          "info",
        );
      }
      forgetInterruptWord();
      return;
    }
    const heard = said.join(" ");
    // The same words again (an interim result, then the final one): the
    // wait that is running goes on.
    if (interruptWord?.word === heard) return;
    // Said again, or written differently: the wait starts afresh.
    if (interruptWordTimer) clearTimeout(interruptWordTimer);
    interruptWord = {
      word: heard,
      base: utteranceBase,
      at: now,
      evidenceAt: voiceEvidenceAt,
    };
    log(
      `[Stop word] "${heard}" heard while the assistant speaks — taken if nothing follows for ${INTERRUPT_WORD_SETTLE_MS} ms`,
      "info",
    );
    // Taken from a timer, never from inside the recogniser's own callback:
    // a confirmed interruption closes the recogniser.
    interruptWordTimer = setTimeout(takeInterruptWord, INTERRUPT_WORD_SETTLE_MS);
  };

  const takeInterruptWord = () => {
    interruptWordTimer = null;
    const candidate = interruptWord;
    if (!candidate) return;
    if (!interruptWordPossible()) {
      interruptWord = null;
      log(
        `[Stop word] "${candidate.word}" ignored — by then no reply was in progress, or the recogniser had closed`,
        "info",
      );
      return;
    }
    const voice = voiceAtMicrophone(candidate);
    if (voice === false) {
      interruptWord = null;
      log(
        `[Stop word] "${candidate.word}" ignored — nothing at the microphone was louder than the assistant's echo in the ${INTERRUPT_WORD_EVIDENCE_MS} ms before the recogniser reported it`,
        "info",
      );
      return;
    }
    // The echo guard cannot say whose voice it was. Then the assistant's
    // own words decide: a stop word it has just said itself is its echo.
    // Where the guard did hear a voice louder than the echo, the word is
    // the user's even if the assistant was saying the same one.
    if (
      voice === null &&
      candidate.word.split(" ").some((word) => assistantSaidLately(word))
    ) {
      interruptWord = null;
      log(
        `[Stop word] "${candidate.word}" ignored — the assistant said it, or a word like it, in the last ${INTERRUPT_WORD_OWN_WORDS_MS} ms, and the echo guard cannot tell whose voice this was`,
        "info",
      );
      return;
    }
    const sounding = player.isPlaying();
    log(
      `[Stop word] "${candidate.word}" taken as the start of the user's turn, ${Date.now() - candidate.at} ms after the recogniser reported it${sounding ? "" : " — between two sentences, the rest of the reply is removed"}`,
      "info",
    );
    // Opens the turn; `markTurnStart` makes the word its first.
    acceptVoiceStart();
    interruptWord = null;
    if (!turnOpen) return;
    if (!sounding) {
      // Nothing was sounding, so no interruption was started: the rest of
      // the reply goes now, as for speech over a reply in progress.
      discardAgentAudio(0);
      if (!bargeInAnnounced) announceBargeIn();
      agentQueueAtVoiceStart = agentQueueSize();
    }
    // The VAD did not report this speech and cannot say when it is over.
    shortTurnOpen = true;
    holdShortTurn();
  };

  // -------------------------------------------------------------------
  // The stop-word model (`stopWordModel`, an experiment). A small speech
  // model in the page is given every short sound at the microphone and
  // says which words are in it. It is slower to start than the voice
  // detector and faster than the recogniser: its answer comes about half
  // a second after a word ends.
  //
  // It acts in one case only. The voice detector has paused the reply for
  // a sound and is waiting for the recogniser's words to rule on it; for
  // a lone "stop" over the assistant's voice those words seldom come, and
  // the reply would resume. If the model hears nothing but a stop word in
  // that sound, the reply is stopped now. The turn stays open, and ends
  // as any turn does. Every other hearing is only reported, so that what
  // the model would have done can be counted before it is allowed to.
  //
  // With `quietMoment` there is a second case. No reply is in progress,
  // and the model hears nothing but a stop word. The recogniser often
  // writes nothing for one short word, and sometimes does not answer at
  // all; the word would be lost. So it is kept as the text of the user's
  // turn, to be used only if the recogniser has no words for that turn.
  // -------------------------------------------------------------------

  const reportStopWordModel = (event: StopWordModelEvent) => {
    try {
      handlers.onStopWordModel?.(event);
    } catch (error) {
      // Called from a promise: an error here would go unseen.
      log(
        `[Stop-word model] The app's onStopWordModel failed: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  };

  const loadStopWordModel = () => {
    if (!stopWordConfig) return;
    if (stopWordState === "loading" || stopWordState === "ready") return;
    const address = (url: unknown) => (typeof url === "string" ? url.trim() : "");
    const modelUrl = address(stopWordConfig.modelUrl);
    const engineUrl = address(stopWordConfig.engineUrl);
    if (!stopWordConfig.model && !(modelUrl && engineUrl)) {
      stopWordState = "failed";
      const message = `No ${modelUrl ? "engineUrl" : "modelUrl"} was given: the library has no address of its own for it.`;
      log(`[Stop-word model] ${message}`, "warning");
      reportStopWordModel({ type: "state", state: "failed", message });
      return;
    }
    const model =
      stopWordConfig.model ??
      createTinyasrStopWordModel({
        modelUrl,
        engineUrl,
        // The voice detector's own file: the page has it already.
        vadModelUrl: `${stsConfig.stt.vad?.assetPaths?.baseAssetPath ?? "/vad/"}silero_vad_v5.onnx`,
        language: stopWordConfig.language,
      });
    stopWordModel = model;
    stopWordState = "loading";
    const began = Date.now();
    log(
      `[Stop-word model] Loading${stopWordConfig.model ? "" : ` from ${modelUrl}`} — the first time this downloads the model`,
      "info",
    );
    reportStopWordModel({ type: "state", state: "loading" });
    model.load().then(
      () => {
        // Destroyed while it was loading.
        if (stopWordModel !== model) return;
        stopWordState = "ready";
        const ms = Date.now() - began;
        log(
          `[Stop-word model] Ready after ${ms} ms${stopWordConfig.act === false ? " — listening only: it will not stop a reply" : ""}`,
          "info",
        );
        reportStopWordModel({ type: "state", state: "ready", ms });
      },
      (error) => {
        if (stopWordModel !== model) return;
        stopWordModel = null;
        stopWordState = "failed";
        const message = error instanceof Error ? error.message : String(error);
        log(
          `[Stop-word model] Could not be loaded; the conversation goes on without it: ${message}`,
          "warning",
        );
        reportStopWordModel({ type: "state", state: "failed", message });
        // The built-in one is made anew for the next try. A model of the
        // app's own is asked to load again, so it is left as it is.
        if (!stopWordConfig.model) {
          try {
            model.destroy();
          } catch {
            // Nothing was started.
          }
        }
      },
    );
  };

  const unloadStopWordModel = () => {
    const model = stopWordModel;
    stopWordModel = null;
    stopWordState = "off";
    stopWordChecking = false;
    modelStopWord = null;
    try {
      model?.destroy();
    } catch {
      // Already gone.
    }
  };

  /** The model heard nothing but a stop word in the sound the reply is paused for. */
  const stopForModelWord = (word: string) => {
    bargeHold = false;
    bargeTranscriptBaseline = "";
    // As for an interruption the recogniser confirms: everything the
    // assistant had queued is out of date. The turn itself goes on, and
    // the voice detector ends it; the user may be saying more.
    discardAgentAudio(bargeQueuedBefore);
    bargeQueuedBefore = 0;
    announceBargeIn();
    agentQueueAtVoiceStart = agentQueueSize();
    modelStopWord = word;
  };

  /**
   * `quietMoment`: the model heard nothing but a stop word, and no reply
   * was in progress. `take`: what to do with it. "text": a turn is open,
   * and the word is its text if the recogniser writes none. "turn": no
   * turn is open (the voice detector called the sound too short, or the
   * turn it opened has ended with nothing), so one is opened for it and
   * ended as a short turn is.
   */
  const judgeQuietWord = (
    sound: VadShortSound,
    stopWord: string,
  ): { take: "text" | "turn" | null; why: string } => {
    const quiet = "no reply was in progress";
    if (stopWordConfig?.quietMoment !== true) return { take: null, why: quiet };
    if (lastTurnTextAt >= sound.startedAt) {
      return {
        take: null,
        why: `${quiet}, and the app has had a turn's text since the sound began`,
      };
    }
    if (withinEchoTail(sound.startedAt)) {
      return {
        take: null,
        why: `${quiet}, and the sound began as the assistant's voice ended: as likely its echo`,
      };
    }
    if (stopWord.split(" ").some((word) => assistantSaidLately(word))) {
      return {
        take: null,
        why: `${quiet}, and the assistant said it, or a word like it, in the last ${INTERRUPT_WORD_OWN_WORDS_MS} ms`,
      };
    }
    const quietBefore = sound.quietBeforeMs ?? null;
    if (quietBefore !== null && quietBefore < QUIET_WORD_ALONE_MS) {
      return {
        take: null,
        why: `${quiet}, and other sound ended ${Math.round(quietBefore)} ms before it: as likely a piece of running talk as a word on its own`,
      };
    }
    if (!turnOpen && !shouldAcceptVadSpeechStart()) {
      return { take: null, why: `${quiet}, and a turn cannot begin now` };
    }
    if (stopWordConfig.act === false) {
      // Last, so that a listening-only run counts the turns it would have taken.
      return {
        take: null,
        why: "listening only: with the model on, this would have been taken as the user's turn",
      };
    }
    return {
      take: turnOpen ? "text" : "turn",
      why: `${quiet}: it is the user's turn, unless the recogniser has words for it`,
    };
  };

  /** Carries out what {@link judgeQuietWord} decided. */
  const takeQuietWord = (
    sound: VadShortSound,
    stopWord: string,
    take: "text" | "turn",
  ) => {
    if (take === "turn") {
      // As for a short sound the recogniser has words for: the turn begins
      // with the sound, and ends once the recogniser has been quiet for a
      // moment. Its words, if it has any by then, are the turn's text.
      acceptVoiceStart(Date.now() - sound.startedAt);
      soundBeganAt = null;
      if (!turnOpen) return;
      modelStopWord = stopWord;
      shortTurnOpen = true;
      holdShortTurn();
      return;
    }
    modelStopWord = stopWord;
  };

  const judgeModelHearing = (
    sound: VadShortSound,
    words: string[],
    ms: number,
  ) => {
    const stopWord = loneStopWord(words, INTERRUPT_WORD_REPEATS);
    const quietBefore = sound.quietBeforeMs ?? null;
    let acted = false;
    let take: "text" | "turn" | null = null;
    let why: string;
    if (!stopWord) {
      why = words.length > 0 ? "not a stop word on its own" : "no word in the sound";
    } else if (!conversationActive || !vadListeningActive || micPaused) {
      why = "by then the conversation had stopped, or the microphone was paused";
    } else if (!bargeHold) {
      if (replyInProgress()) {
        why = "the voice detector had not paused the reply for this sound, or had already ruled on it";
      } else {
        ({ take, why } = judgeQuietWord(sound, stopWord));
      }
    } else if (bargeHoldAt > sound.endedAt) {
      why = "the reply is paused for a later sound";
    } else if (stopWord.split(" ").some((word) => assistantSaidLately(word))) {
      // Always, whatever the echo guard says: the model cannot tell whose
      // voice it was any better than the recogniser can.
      why = `the assistant said it, or a word like it, in the last ${INTERRUPT_WORD_OWN_WORDS_MS} ms`;
    } else if (stopWordConfig?.act === false) {
      // Last, so that a listening-only run counts the stops it would have made.
      why = "listening only: with the model on, the reply would have been stopped here";
    } else {
      acted = true;
      why = "the voice detector had paused the reply for this sound";
    }
    const heard = words.length > 0 ? `"${words.join(" ")}"` : "No word";
    log(
      `[Stop-word model] ${heard} in a ${Math.round(sound.soundMs)} ms sound${quietBefore === null ? "" : `, ${Math.round(quietBefore)} ms after other sound`}, checked in ${ms} ms — ${acted ? `the reply is stopped: ${why}` : take ? `taken: ${why}` : `not acted on: ${why}`}`,
      "info",
    );
    if (acted && stopWord) stopForModelWord(stopWord);
    if (take && stopWord) takeQuietWord(sound, stopWord, take);
    reportStopWordModel({
      type: "heard",
      words,
      stopWord,
      ms,
      soundMs: sound.soundMs,
      acted,
      asTurn: take !== null,
      quietBeforeMs: quietBefore,
      why,
    });
  };

  const onMicShortSound = (sound: VadShortSound) => {
    const model = stopWordModel;
    if (!model || stopWordState !== "ready") return;
    if (!conversationActive || !vadListeningActive || micPaused) return;
    if (stopWordChecking) {
      log(
        "[Stop-word model] A sound ended while the one before was still being checked — not checked",
        "info",
      );
      return;
    }
    stopWordChecking = true;
    const began = Date.now();
    model.check(sound.audio).then(
      (words) => {
        if (stopWordModel !== model) return;
        stopWordChecking = false;
        judgeModelHearing(sound, words, Date.now() - began);
      },
      (error) => {
        if (stopWordModel !== model) return;
        stopWordChecking = false;
        log(
          `[Stop-word model] A sound could not be checked: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      },
    );
  };

  const onMicVadVoiceStart = (beganAgoMs?: number) => {
    if (shortTurnOpen && turnOpen && !micPaused) {
      // The VAD now hears the speaker whose turn began with a short sound.
      // It is the same turn, and from here the VAD says when it ends.
      shortTurnOpen = false;
      if (shortTurnEndTimer) clearTimeout(shortTurnEndTimer);
      shortTurnEndTimer = null;
      log("[VAD] Valid speech — the turn that began with a short sound goes on", "info");
      return;
    }
    // Speech again while the last turn's final is still awaited: that
    // final goes out first, with what the recogniser had reported.
    settlePendingFinal();
    echoSuspected = false;
    const guardAsked = conversationActive && vadListeningActive && !turnOpen && !micPaused;
    if (guardAsked && userIsSpeaking() === false) {
      // No louder than the assistant's own voice coming back: not the
      // user, as far as can be told. The VAD reports no second start while
      // this stretch of speech lasts, so the watch keeps looking.
      echoSuspected = true;
      log(
        `[Echo guard] Speech no louder than the assistant's echo — ignored (${echoGuardNumbers()})`,
        "info",
      );
      return;
    }
    if (guardAsked && echoGuardBlind) {
      log(
        `[Echo guard] Cannot tell after a gap in microphone frames — taking it as speech (${echoGuardNumbers()})`,
        "info",
      );
    }
    // Speech over a reply that the echo guard did not put down to the echo.
    if (player.isPlaying()) voiceEvidenceAt = Date.now();
    // Words from before the sound are looked for only when the VAD itself
    // has confirmed speech, not for a start whose time was worked out.
    acceptVoiceStart(beganAgoMs ?? turnBeganAgo(), beganAgoMs === undefined);
  };

  const acceptVoiceStart = (beganAgoMs = minSpeechMs, early = false) => {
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
    // A word the model stopped an earlier reply for belongs to that turn.
    modelStopWord = null;
    agentQueueAtVoiceStart = agentQueueSize();
    recogniserDown = false;
    const alreadyListening = stt.isListeningActive();
    markTurnStart(beganAgoMs, early);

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

    log(
      alreadyListening
        ? "[VAD] Valid speech — the recogniser was already listening"
        : "[VAD] Valid speech — starting Web Speech",
      "info",
    );
    beginUserUtterance();
  };

  const onMicVadVoiceStop = () => {
    // The VAD's stretch of speech is over, whoever's it was.
    echoSuspected = false;
    // The VAD has ruled on the sound: whatever comes next is a new one.
    soundBeganAt = null;
    lastSoundAt = Date.now();
    if (micPaused) return;
    // The end of speech whose start was not accepted (it began while the
    // microphone was paused, or over a reply with interruptions off) ends
    // nothing.
    if (!turnOpen) {
      echoSuspected = false;
      return;
    }
    // The turn stays open until its final is out: releasing the speaking
    // state can start a queued filler at once, and the recogniser must
    // not be taken for one that is only listening ahead and closed.
    if (bargeHold) {
      ruleOnPause();
      turnOpen = false;
      listenAheadIfWaiting();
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
      const heard = textAfter(stt.getFullTranscript(), turnBaseline);
      // A reply the stop-word model stopped during this turn was
      // interrupted, whatever the recogniser has for it.
      const interrupts =
        modelStopWord !== null ||
        (smartBargeIn ? isRealInterrupt(heard) : spokenWords(heard).length > 0);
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

    handlers.onSpeakingChange?.(false);
    if (!conversationActive || !stt.isListeningActive()) {
      // The recogniser is not listening (it failed during the turn), so no
      // final will come. Do not wait for one.
      holdPlaybackUntilFinal = false;
      turnOpen = false;
      // A word the stop-word model heard for this turn goes with it, and
      // is not left over for a later sound.
      modelStopWord = null;
      internalSpeechState.setSpeaking(false);
      listenAheadIfWaiting();
      return;
    }

    holdPlaybackUntilFinal = true;
    log("[VAD] Speech ended — stopping Web Speech", "info");
    suppressFinalTranscript = false;
    // Listening ahead, the final waits a moment for the recogniser's last
    // result: the speaker's last word is often reported only after the stop.
    stt.stop({ lastResultWaitMs: listenAhead ? LAST_RESULT_WAIT_MS : 0 });
    if (stt.isAwaitingLastResult()) {
      // The turn stays open until its final is out.
      finalPending = true;
      return;
    }
    turnOpen = false;
    listenAheadIfWaiting();
  };

  if (stsConfig.stopWordModel && !stopWordConfig) {
    log(
      "[Stop-word model] Not used: it needs `vad` mode with `bargeIn` on",
      "warning",
    );
  }

  if (!manualMode) {
    try {
      if (!micVad) {
        micVad = new VADController(conversationVadOptions(stsConfig.stt.vad));
        speechRuntime.vad = micVad;
      }
      vadUnsubs.push(
        micVad.onVoiceStart(() => onMicVadVoiceStart()),
        micVad.onVoiceStop(onMicVadVoiceStop),
        // Optional: a stand-in VAD in a test or an app need not have it.
        micVad.onSoundStart?.(onMicVadSoundStart) ?? (() => {}),
        (stopWordConfig ? micVad.onShortSound?.(onMicShortSound) : null) ??
          (() => {}),
        micVad.onVoiceMisfire(() => {
          echoSuspected = false;
          lastSoundAt = Date.now();
          if (micPaused) {
            soundBeganAt = null;
            return;
          }
          if (player.isPlaying() && !bargeHold) {
            // Said so that a test with a voice can tell this case from a
            // sound the VAD never noticed: both leave the reply playing.
            log("[VAD] A sound too short for the voice detector while the assistant speaks — the reply plays on", "info");
          }
          if (finalPending || (shortTurnOpen && turnOpen)) {
            // A short sound after the end of a turn whose final is still
            // awaited, or during a turn that the recogniser will end: it
            // changes nothing.
            soundBeganAt = null;
            return;
          }
          const wasTurn = turnOpen;
          turnOpen = false;
          if (bargeHold) {
            soundBeganAt = null;
            log("[Barge-in] Misfire — resuming audio", "info");
            resumeAfterFalseBarge();
            listenAheadIfWaiting();
            return;
          }
          if (listenAhead && !wasTurn) {
            // Too short for the VAD, and no turn was opened. The recogniser
            // stays as it is. If it has words for the sound, that was a
            // short answer; if not, what it made of the sound is cut off
            // when the next turn begins.
            stt.cancelPendingFillers();
            awaitShortTurn();
            return;
          }
          soundBeganAt = null;
          log("[VAD] Misfire (utterance too short) — resetting STT", "warning");
          const modelWord = modelStopWord;
          modelStopWord = null;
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
          if (modelWord) {
            // The stop-word model has stopped the reply for this sound:
            // the turn is not thrown away, its text is the word.
            lastTurnTextAt = Date.now();
            handlers.onFinalTranscript?.(modelWord);
            appendSdkTurn({ role: "user", content: modelWord });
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
          turnOpen = false;
          clearListenAheadTimers();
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
      if (stopWordConfig && typeof micVad.onShortSound !== "function") {
        log(
          "[Stop-word model] Not used: this voice detector does not report short sounds",
          "warning",
        );
      }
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
    turnOpen = false;
    shortTurnOpen = false;
    finalPending = false;
    recogniserDown = false;
    heldBackError = null;
    listenAheadIdle = false;
    turnBaseline = "";
    waitingHeard = [];
    modelStopWord = null;
    clearListenAheadTimers();
    stopEchoWatch();
  };

  return {
    startConversation: async () => {
      settlePendingFinal();
      conversationActive = true;
      manualTranscriptionArmed = false;
      manualBargeListen = false;
      // Perhaps another room or another device since the last conversation.
      echoGuard?.reset();
      turnOpen = false;
      bargeHold = false;
      bargeQueuedBefore = 0;
      bargeTranscriptBaseline = "";
      holdPlaybackUntilFinal = false;
      recogniserDown = false;
      heldBackError = null;
      listenAheadIdle = false;
      clearListenAheadTimers();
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
      // Called again on a conversation that is already listening.
      listenAheadIfWaiting();
      // Not waited for: the conversation starts without it.
      loadStopWordModel();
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
          listenAhead
            ? "[VAD] Mic active — Web Speech listens ahead while waiting for speech"
            : "[VAD] Mic active — speak clearly; Web Speech opens after validated speech",
          "info",
        );
        recogniserDown = false;
        listenAheadIdle = false;
        listenAheadIfWaiting();
        // The assistant may already be speaking (an introduction).
        if (player.isPlaying()) startEchoWatch();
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
      settlePendingFinal();
      // A turn in progress keeps its words, as before. A recogniser that
      // was only listening ahead is closed and its text forgotten.
      const onlyWaiting = listenAhead && !turnOpen && !bargeHold;
      micPaused = true;
      echoSuspected = false;
      resumeWebSpeech =
        manualTranscriptionOpen && stt.isListeningActive();
      manualTranscriptionOpen = false;
      bargeHold = false;
      bargeQueuedBefore = 0;
      manualBargeListen = false;
      if (onlyWaiting) {
        stopListeningAhead();
      } else if (stt.isListeningActive()) {
        clearListenAheadTimers();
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
      if (listenAhead) {
        // The end of a turn that was paused half-way was not seen, so
        // there is no turn now. Its words stay in the transcript.
        turnOpen = false;
        stt.cancelPendingFillers();
        internalSpeechState.setSpeaking(false);
        listenAheadIdle = false;
        listenAheadIfWaiting(true);
      }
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
      // A turn that had just ended still gets its final, as it always did.
      settlePendingFinal();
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
    clearTranscription: () => {
      settlePendingFinal();
      if (listenAhead && !turnOpen && !bargeHold && stt.isListeningActive()) {
        // Clearing a recogniser session that is still open brings its
        // results back with the next one. Start a new session instead.
        discardRecogniserSession();
        listenAheadIfWaiting();
        return;
      }
      stt.clearTranscript();
    },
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
      ownPlayingListener?.();
      teardownVad();
      unloadStopWordModel();
      stt.destroy();
      speechRuntime.stt = null;
      // A reply still being synthesised must not be queued afterwards.
      cancelPendingSpeech();
      player.stopAndClear();
      // The user may have been in the middle of a turn. Nobody is left to
      // report its end, and while the page's speaking state is set the
      // shared player holds everything it is given.
      internalSpeechState.setSpeaking(false);
      setAgentState("idle");
    },
    enqueueAudioIntoPlayer: (
      audio: Float32Array,
      sampleRate?: number,
      text?: string,
    ) => player.enqueue(audio, sampleRate, text),
    startSpeaking: () => player.playAudiosFromQueue(),
    stopSpeaking: () => player.stop(),
    resumeSpeaking: () => player.resume(),
    clearSpeaking: () => {
      cancelPendingSpeech();
      player.stopAndClear();
    },
    isTranscriptionActive: () => {
      if (!conversationActive) return false;
      if (manualMode) {
        return manualTranscriptionOpen && !micPaused;
      }
      return vadListeningActive || stt.isListeningActive();
    },
  };
}
