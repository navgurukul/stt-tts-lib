/**
 * Voice check: what a person is asked to say, and how each try is judged.
 *
 * Nothing here touches the browser: a try is a list of events with times,
 * and the functions below turn it into a row and the rows into a scorecard.
 * bench/voice.ts is the page that collects the events; tests/voice-check.test.ts
 * tests this file. See bench/README.md, "Voice check".
 */

// ------------------------------------------------------------------ script

/**
 * quiet: the person answers while the assistant is silent.
 * silent: the assistant speaks and the person says nothing.
 * stop / sentence / small: the person speaks over the assistant, at the cue.
 * A stop word said twice ("Stop stop") is a `stop` too, in a group of its own.
 */
export type Kind = "quiet" | "silent" | "stop" | "sentence" | "small";

export interface Group {
  n: number;
  kind: Kind;
  /** What the tester is told this group is for. */
  title: string;
  /** What to say, one try each, repeated `rounds` times in this order. */
  phrases: string[];
  rounds: number;
  /** The scorecard line this group feeds. */
  line: string;
  /**
   * A proposal until the team has agreed it and a few runs exist.
   * atLeast: the share of counted tries that must succeed.
   * atMost: how many may go wrong.
   * null: no bar proposed yet; the line gives its count and nothing is marked.
   */
  bar: { atLeast: number } | { atMost: number } | null;
  /** Not part of a usual run: asked only when `--only` names it. */
  onlyWhenAsked?: boolean;
}

export interface Step {
  id: string;
  group: number;
  kind: Kind;
  /** What the person says; for `silent`, what the assistant says. */
  say: string;
}

/** What the assistant says while the person speaks over it. Longer than the cue plus the longest window. */
export const LONG_REPLY = [
  "The water cycle describes how water moves around our planet.",
  "First, the sun heats the oceans and the water turns into vapour.",
  "Then the vapour rises, cools down and forms clouds in the sky.",
  "Finally, the water falls back to the ground as rain or snow.",
  "Rivers carry that water down the hills and back into the sea.",
  "Some of it sinks into the soil, where the roots of plants drink it.",
  "And so the same water goes round again, year after year.",
];

/** Replies for "stay silent". Two begin with a stop word of the assistant's own. */
const SILENT_REPLIES = [
  "The sun heats the oceans and the water turns into vapour. Then it rises and forms clouds.",
  "No, the water does not disappear. It only changes its form and comes back as rain.",
  "Rain falls on the hills and runs down into the rivers. The rivers carry it to the sea.",
  "Wait for the clouds to grow heavy. Then the rain begins to fall on the ground.",
];

const SCRIPTS: Record<string, Group[]> = {
  en: [
    { n: 1, kind: "quiet", title: "Answers in a quiet moment", phrases: ["Yes", "One two three four five"], rounds: 5, line: "Quiet answers that reached the app with their first word", bar: { atLeast: 0.9 } },
    { n: 2, kind: "silent", title: "The assistant talks, you stay silent", phrases: SILENT_REPLIES, rounds: 1, line: "Times the assistant stopped itself when nobody spoke", bar: { atMost: 0 } },
    { n: 3, kind: "stop", title: "One word stops the assistant", phrases: ["Stop", "Wait", "No"], rounds: 4, line: "One-word interruptions that stopped the assistant", bar: { atLeast: 10 / 12 } },
    {
      n: 4,
      kind: "sentence",
      title: "A sentence stops the assistant",
      phrases: [
        "Wait, I have a question about that.",
        "Can you explain that again please?",
        "No, that is not what I asked.",
        "Stop, I want to ask something else.",
        "Hold on, please say that again.",
      ],
      rounds: 1,
      line: "Sentence interruptions that stopped the assistant",
      bar: { atLeast: 0.8 },
    },
    { n: 5, kind: "small", title: "A small word does not stop the assistant", phrases: ["Okay", "Hmm"], rounds: 2, line: "Small words that wrongly stopped the assistant", bar: { atMost: 0 } },
    // Last, and a group of its own: parts 1 to 5 keep their numbers, ids and counts, so a run compares with the runs before this part existed.
    { n: 6, kind: "stop", title: "A stop word said twice stops the assistant", phrases: ["Stop stop", "Wait wait"], rounds: 3, line: "Stop words said twice that stopped the assistant", bar: null },
    // A control for part 3, run only when asked for (--only=7): the same words with the assistant silent.
    // If Chrome writes them here and not over the assistant, speaking over the assistant is what loses them, not their shortness.
    { n: 7, kind: "quiet", title: "A stop word in a quiet moment", phrases: ["Stop", "Wait", "No"], rounds: 4, line: "Stop words in a quiet moment that reached the app", bar: null, onlyWhenAsked: true },
  ],
  // Not yet run by anyone. The assistant still speaks English.
  hi: [
    { n: 1, kind: "quiet", title: "Answers in a quiet moment", phrases: ["हाँ", "एक दो तीन चार पाँच"], rounds: 5, line: "Quiet answers that reached the app with their first word", bar: { atLeast: 0.9 } },
    { n: 2, kind: "silent", title: "The assistant talks, you stay silent", phrases: SILENT_REPLIES, rounds: 1, line: "Times the assistant stopped itself when nobody spoke", bar: { atMost: 0 } },
    { n: 3, kind: "stop", title: "One word stops the assistant", phrases: ["रुको", "बस", "नहीं"], rounds: 4, line: "One-word interruptions that stopped the assistant", bar: { atLeast: 10 / 12 } },
    {
      n: 4,
      kind: "sentence",
      title: "A sentence stops the assistant",
      phrases: ["रुको, मुझे एक सवाल पूछना है।", "क्या आप यह फिर से समझा सकते हैं?", "नहीं, मैंने यह नहीं पूछा था।", "बस, मुझे कुछ और पूछना है।", "एक मिनट, यह फिर से बताइए।"],
      rounds: 1,
      line: "Sentence interruptions that stopped the assistant",
      bar: { atLeast: 0.8 },
    },
    { n: 5, kind: "small", title: "A small word does not stop the assistant", phrases: ["अच्छा", "हम्म"], rounds: 2, line: "Small words that wrongly stopped the assistant", bar: { atMost: 0 } },
    { n: 6, kind: "stop", title: "A stop word said twice stops the assistant", phrases: ["रुको रुको", "बस बस"], rounds: 3, line: "Stop words said twice that stopped the assistant", bar: null },
    { n: 7, kind: "quiet", title: "A stop word in a quiet moment", phrases: ["रुको", "बस", "नहीं"], rounds: 4, line: "Stop words in a quiet moment that reached the app", bar: null, onlyWhenAsked: true },
  ],
};

/** The groups for a recogniser language such as "en-US" or "hi-IN". English unless the language is Hindi. */
export function scriptFor(language: string): Group[] {
  return SCRIPTS[language.toLowerCase().startsWith("hi") ? "hi" : "en"];
}

/**
 * The tries of a run, in order. `only` keeps some groups; `rounds` caps how
 * often each phrase is asked (a shorter run).
 */
export function stepsOf(groups: Group[], options: { only?: number[]; rounds?: number } = {}): Step[] {
  const steps: Step[] = [];
  for (const group of groups) {
    if (options.only?.length ? !options.only.includes(group.n) : group.onlyWhenAsked) continue;
    // Fewer rounds for a quick look, more for a count that means something (10 a phrase for the bar of part 1).
    // A part that says each of its phrases once (2 and 4) stays as it is.
    const rounds = group.rounds === 1 ? 1 : Math.max(1, Math.floor(options.rounds ?? group.rounds));
    for (let round = 0; round < rounds; round++) {
      group.phrases.forEach((say, i) => steps.push({ id: `g${group.n}-${round + 1}-${i + 1}`, group: group.n, kind: group.kind, say }));
    }
  }
  return steps;
}

/** How long a try is watched after the cue, in ms. Fixed, so that a word the browser reports late still counts. */
export function windowMs(kind: Kind): number {
  return kind === "sentence" ? 10000 : 8000;
}

/**
 * Asked after every try over the assistant. Y has to mean what `scoreTry`
 * calls a stop: the library confirmed an interruption, which ends the reply
 * for good. A pause after which the assistant spoke again is not one, so it
 * is N. The first tester pressed Y for such pauses in one run and agreed with
 * the scoring in 11 tries of 21; pressing Y only for a full stop, in 20 of 21.
 */
export const STOP_QUESTION = {
  title: "Did the assistant stop and stay quiet?",
  keys: "Y / N / M",
  hint: "Y: it stopped and did not start again. N: it went on talking, even after a short pause. M: I missed the cue, do this one again.",
};

// ------------------------------------------------------------------- words

const DIGITS: Record<string, string> = { "0": "zero", "1": "one", "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine", "10": "ten" };

/**
 * What a recogniser may write for the same spoken word. Checked both ways.
 * Reasoned, not measured: add to it when a run shows another spelling.
 */
const SAME_WORD: string[][] = [
  ["yes", "yeah", "yep"],
  ["no", "know", "nope", "noo"],
  ["wait", "weight"],
  // "top": measured, three runs with one person's voice (20 and 21 December 2026).
  ["stop", "stopp", "top"],
  ["okay", "ok", "k"],
  ["hmm", "hm", "mm", "mhm", "um", "umm"],
  ["हाँ", "हां", "हा"],
  ["नहीं", "नही"],
  ["रुको", "रुक", "रुकिए"],
  ["अच्छा", "अच्छ"],
  ["हम्म", "हम", "हूँ", "हूं"],
];

/** Words of a text: lower case, no punctuation, digits as words ("12345" is five words). */
export function wordsOf(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().normalize("NFC").split(/[^\p{L}\p{M}\p{N}]+/u)) {
    if (!raw) continue;
    if (DIGITS[raw]) out.push(DIGITS[raw]);
    else if (/^\d+$/.test(raw)) for (const d of raw) out.push(DIGITS[d]);
    else out.push(raw);
  }
  return out;
}

function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  return SAME_WORD.some((group) => group.includes(a) && group.includes(b));
}

/**
 * Does `heard` contain what was asked for? One word: that word. More: at least half of the words.
 * A word asked for twice ("Stop stop") comes out as one word does: heard once, it is half of the two.
 */
export function heardThePrompt(heard: string, say: string): boolean {
  const asked = wordsOf(say);
  const got = wordsOf(heard);
  if (asked.length === 0 || got.length === 0) return false;
  const found = asked.filter((word) => got.some((g) => sameWord(g, word))).length;
  return asked.length === 1 ? found === 1 : found >= Math.ceil(asked.length / 2);
}

/** Is the first word of what was asked for the first word of `heard`? */
function firstWordHeard(heard: string, say: string): boolean {
  const asked = wordsOf(say);
  const got = wordsOf(heard);
  return asked.length > 0 && got.length > 0 && sameWord(got[0], asked[0]);
}

// ------------------------------------------------------------ the tester's voice

/**
 * How loud the microphone has to be for a sound to be the tester's: RMS,
 * full scale 1. 12 dB under the tester alone, and at least 6 dB over the
 * assistant alone. null when either was not measured.
 */
export function voiceThreshold(echoDb: number | null, voiceDb: number | null): number | null {
  if (echoDb === null || voiceDb === null) return null;
  return 10 ** (Math.max(voiceDb - 12, echoDb + 6) / 20);
}

/** Readings a breath apart are one saying; a single reading is a click. */
/** Part of the library's log line for a sound the voice detector gave up on while a reply played. */
export const TOO_SHORT_LOG = "too short for the voice detector";
/** The start of the library's log line for speech its echo guard took for the assistant's own voice coming back. */
export const ECHO_IGNORED_LOG = "[Echo guard] Speech no louder than the assistant's echo";
/** The start of the library's log line for speech its echo guard could not judge, its levels gone with a gap in the microphone's frames. */
export const ECHO_BLIND_LOG = "[Echo guard] Cannot tell after a gap in microphone frames";
const SAYING_GAP_MS = 300;
const SAYING_MIN_READINGS = 2;

/** A sound this much quieter than the loudest one after the cue is the room, not the phrase. */
const ROOM_UNDER_VOICE_DB = 12;

/**
 * `sayings` for one try, its readings' clock starting at the cue.
 *
 * In a quiet answer a stretch after the cue counts only when its loudest reading is within 12 dB of the loudest
 * reading of any stretch after the cue. The sound check can measure the voice far under the words said later
 * (-46 dB against -40 to -10 dB, 23 December 2026); the threshold then lets small room sounds through, and one
 * word was counted as 2 to 5. The 12 dB are fitted to 14 runs of two people.
 *
 * Not so over the assistant: there the count decides whether a stop was earned by one saying, and a tester who
 * says the word again says it louder. Dropping a soft first saying would turn that miss into a hit.
 */
export function sayingsOfTry(kind: Kind, readings: number[][], threshold: number): number[] {
  const starts = sayings(readings, threshold);
  if (kind !== "quiet") return starts;
  const peaks = starts.map((from, i) => {
    const until = starts[i + 1] ?? Infinity;
    return readings.reduce((peak, r) => (r[0] >= from && r[0] < until ? Math.max(peak, r[r.length - 1]) : peak), 0);
  });
  const loudest = Math.max(0, ...peaks.filter((_, i) => starts[i] >= 0));
  const least = loudest * 10 ** (-ROOM_UNDER_VOICE_DB / 20);
  return starts.filter((from, i) => from < 0 || peaks[i] >= least);
}

/**
 * When the tester spoke: the start, in the readings' own clock, of every
 * stretch of at least two readings of `[time, ..., microphone]` louder than
 * `threshold`, counting stretches less than 300 ms apart as one. "Stop",
 * and "Stop" again a second later, are two.
 *
 * Why it is counted: in the first three runs the tester said a stop word
 * again whenever the assistant went on, two to five times in a try, and
 * the two "one-word" stops of those runs both came after the second
 * saying. Chrome had written the word said once in none of 24 tries.
 */
export function sayings(readings: number[][], threshold: number): number[] {
  const starts: number[] = [];
  let began: number | null = null;
  let last = -Infinity;
  let count = 0;
  const close = () => {
    if (began !== null && count >= SAYING_MIN_READINGS) starts.push(began);
    began = null;
    count = 0;
  };
  for (const reading of readings) {
    const t = reading[0];
    if (reading[reading.length - 1] <= threshold) continue;
    if (began !== null && t - last > SAYING_GAP_MS) close();
    if (began === null) began = t;
    last = t;
    count += 1;
  }
  close();
  return starts;
}

// ------------------------------------------------- Chrome's own recogniser

type Results = ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;

/**
 * A recogniser class that notes what Chrome does, as "chrome-..." events.
 *
 * When Chrome does not end a session, the library replaces the recogniser, and
 * the old one can still send its words seconds later, in the middle of another
 * try. So once another recogniser has been started, what an older one sends is
 * noted as "chrome-late-...": it stays in the timeline and is not taken for what
 * Chrome wrote in that try. Errors keep their name, from whichever recogniser.
 *
 * Not told apart: late text from a session of the recogniser still in use.
 */
export function tapRecogniser(Original: new () => EventTarget, mark: (type: string, text?: string) => void): new () => EventTarget {
  /** The recogniser started last. */
  let latest: EventTarget | null = null;
  class Tapped extends Original {
    constructor() {
      super();
      const note = (type: string, text?: string) => mark(`chrome-${latest === null || latest === this ? "" : "late-"}${type}`, text);
      for (const type of ["start", "audiostart", "speechstart", "speechend", "audioend", "end", "nomatch"]) {
        this.addEventListener(type, () => note(type));
      }
      this.addEventListener("error", (event) => mark("chrome-error", (event as unknown as { error: string }).error));
      this.addEventListener("result", (event) => {
        const results = (event as unknown as { results: Results }).results;
        note("result", Array.from(results).map((r) => (r.isFinal ? "[final] " : "") + r[0].transcript.trim()).join(" | "));
      });
    }
    start(...args: unknown[]): void {
      (Original.prototype as { start: (...args: unknown[]) => void }).start.apply(this, args);
      // Only after a start that did not throw.
      latest = this;
    }
  }
  return Tapped;
}

// ------------------------------------------------------------------- a try

/**
 * What the page notes during a try. Types used here:
 * "pause", "resume", "barge-in" (the library paused, carried on, confirmed an
 * interruption), "final" (text delivered to the app), "error" (the library's
 * onError), "hidden" (the tab was not in front), and Chrome's own recogniser
 * events as "chrome-start", "chrome-speechstart", "chrome-result",
 * "chrome-error". Anything else is kept for the timeline and ignored, such as
 * "chrome-late-result": text from a recogniser the library had already replaced
 * (see `tapRecogniser`).
 */
export interface TryEvent {
  /** ms, any clock, the same one as `cueAt`. */
  t: number;
  type: string;
  text?: string;
}

export type Outcome =
  // quiet
  | "delivered with its first word"
  | "delivered without its first word"
  | "Chrome wrote it, the library did not deliver it"
  | "Chrome wrote nothing like it"
  // stop, sentence
  | "stopped"
  | "stopped after carrying on"
  | "stopped after saying it again"
  | "stopped on other words"
  | "paused and carried on"
  | "no reaction"
  // small
  | "carried on"
  | "wrongly stopped"
  | "not heard"
  // silent
  | "stopped itself"
  | "paused itself"
  | "kept talking"
  | "invalid";

export interface TryInput {
  /** When the screen told the person to speak (for `silent`: when the reply began). */
  cueAt: number;
  events: TryEvent[];
  /** Was the assistant audible when the cue was shown? Asked only for stop, sentence and small. */
  audibleAtCue?: boolean;
  /** The tester's own answer to "did the assistant stop?". */
  testerSaysStopped?: boolean;
  /** 1 for the first go; more when the tester said they missed the cue. */
  attempt?: number;
  /** The tester said they missed the cue. The try is done again; this one counts for nothing. */
  missed?: boolean;
  /** When the tester spoke after the cue (see `sayings`), in the clock of `cueAt`. Left out or null: not measured. */
  saidAt?: number[] | null;
}

export interface Row {
  id: string;
  group: number;
  kind: Kind;
  say: string;
  attempt: number;
  outcome: Outcome;
  /** Left out of every count, with the reason. */
  invalid: string | null;
  /** Goes into its line's count. False for invalid tries and for a small word nobody registered. */
  counted: boolean;
  /** The outcome the line is looking for (for "at most" lines: the thing that went wrong). */
  hit: boolean;
  /** What Chrome's recogniser wrote after the cue, sessions apart with " / ". */
  chromeWrote: string;
  /** What the library delivered to the app after the cue. */
  delivered: string;
  /** Chrome wrote, or the library delivered, what was asked for. */
  promptHeard: boolean;
  pausedAfterMs: number | null;
  stoppedAfterMs: number | null;
  /** From Chrome noticing speech to its first text, when both fell after the cue. */
  chromeTextAfterSpeechMs: number | null;
  /** Pauses between the start of the reply and the cue: the assistant's own doing. */
  pausesBeforeCue: number;
  testerSaysStopped: boolean | null;
  /** Did the tester and this scoring agree on whether the assistant stopped? */
  agreed: boolean | null;
  /** How many times the tester spoke after the cue; for a try that stopped, before it stopped. null: not measured. */
  saidTimes: number | null;
  /**
   * Sound at the microphone that cannot be the phrase: a stretch at the tester's level that began before the
   * cue; in a quiet answer, more stretches than the phrase has words; when nobody was to speak, any stretch.
   * Somebody else talking, a door, a second saying. null: not measured.
   */
  otherSound: boolean | null;
  /** "ms after the cue, what, text". */
  timeline: string[];
}

/** Chrome reports these in ordinary use; they do not spoil a try. */
const HARMLESS_CHROME_ERRORS = new Set(["no-speech", "aborted"]);

/**
 * What Chrome wrote from `from` on. Each chrome-result carries its whole
 * session so far, so the last one of a session is kept, less what the
 * session had already written before `from`.
 */
function chromeText(events: TryEvent[], from: number): string {
  const clean = (text: string | undefined) => (text ?? "").replace(/\[final\] /g, "").replace(/ \| /g, " ").trim();
  const sessions: string[] = [];
  let before = "";
  let current = "";
  const close = () => {
    const fresh = current.startsWith(before) ? current.slice(before.length).trim() : current;
    if (fresh) sessions.push(fresh);
    before = "";
    current = "";
  };
  for (const event of events) {
    if (event.type === "chrome-start") close();
    else if (event.type === "chrome-result") {
      if (event.t < from) before = clean(event.text);
      else current = clean(event.text);
    }
  }
  close();
  return sessions.join(" / ");
}

export function scoreTry(step: Step, input: TryInput): Row {
  const { cueAt } = input;
  const events = [...input.events].sort((a, b) => a.t - b.t);
  const after = events.filter((e) => e.t >= cueAt);
  const first = (type: string) => after.find((e) => e.type === type) ?? null;

  const pause = first("pause");
  const barge = first("barge-in");
  const delivered = after.filter((e) => e.type === "final").map((e) => (e.text ?? "").trim()).filter(Boolean).join(" | ");
  const chromeWrote = chromeText(events, cueAt);
  const promptHeard = step.kind === "silent" ? false : heardThePrompt(delivered, step.say) || heardThePrompt(chromeWrote, step.say);

  const speechStart = first("chrome-speechstart");
  const firstText = speechStart ? after.find((e) => e.type === "chrome-result" && e.t >= speechStart.t && (e.text ?? "").trim()) : null;

  // ---- could this try test anything?
  let invalid: string | null = null;
  const libraryError = events.find((e) => e.type === "error");
  const chromeError = events.find((e) => e.type === "chrome-error" && !HARMLESS_CHROME_ERRORS.has(e.text ?? ""));
  if (input.missed) invalid = "the tester missed the cue";
  else if (libraryError) invalid = `the library reported an error (${libraryError.text ?? "unknown"})`;
  else if (chromeError) invalid = `Chrome's recogniser reported an error (${chromeError.text ?? "unknown"})`;
  else if (events.some((e) => e.type === "hidden")) invalid = "the tab was not in front";
  else if ((step.kind === "stop" || step.kind === "sentence" || step.kind === "small") && input.audibleAtCue === false) {
    invalid = "the assistant was not audible at the cue";
  }

  // ---- how often the tester spoke: up to the stop, when there was one
  const saidAt = input.saidAt ?? null;
  const saidTimes = saidAt === null ? null : saidAt.filter((t) => t >= cueAt && (!barge || t < barge.t)).length;

  // ---- was there sound that was not the phrase?
  let otherSound: boolean | null = null;
  if (saidAt !== null) {
    const afterCue = saidAt.filter((t) => t >= cueAt).length;
    otherSound =
      step.kind === "silent"
        ? afterCue > 0
        : saidAt.some((t) => t < cueAt) || (step.kind === "quiet" && afterCue > wordsOf(step.say).length);
  }

  // ---- what happened
  let outcome: Outcome;
  let hit = false;
  let counted = true;
  if (step.kind === "quiet") {
    if (heardThePrompt(delivered, step.say)) {
      outcome = firstWordHeard(delivered, step.say) ? "delivered with its first word" : "delivered without its first word";
    } else {
      outcome = heardThePrompt(chromeWrote, step.say) ? "Chrome wrote it, the library did not deliver it" : "Chrome wrote nothing like it";
    }
    hit = outcome === "delivered with its first word";
  } else if (step.kind === "silent") {
    outcome = barge ? "stopped itself" : pause ? "paused itself" : "kept talking";
    hit = outcome === "stopped itself";
  } else if (step.kind === "small") {
    if (barge) outcome = "wrongly stopped";
    else if (pause || promptHeard) outcome = "carried on";
    else {
      // Nothing shows the word reached anything: silence must not pass for "carried on".
      outcome = "not heard";
      counted = false;
    }
    hit = outcome === "wrongly stopped";
  } else {
    if (barge) {
      // The assistant's own echo can confirm an interruption too. A stop is the
      // person's only when the words heard are the words asked for.
      if (!promptHeard) outcome = "stopped on other words";
      else if (step.kind === "stop" && saidTimes !== null && saidTimes > wordsOf(step.say).length) {
        // "Stop", nothing happens, "Stop" again: the second one did it. A
        // try of one word said once that needed two is not a hit. ("Stop
        // stop" may come as one stretch of sound or two; a third is again.)
        outcome = "stopped after saying it again";
      } else {
        // The reply sounded again before it was stopped: noted by the page, or plain from a second pause.
        // (The library carries on by itself, without calling the player's `resume`. Until the evening of 21 December the
        // page waited for that call, so no run ever had a "resume" and a late stop was counted as a stop.)
        const carriedOn = pause !== null && after.some((e) => (e.type === "resume" || e.type === "pause") && e.t > pause.t && e.t < barge.t);
        outcome = carriedOn ? "stopped after carrying on" : "stopped";
      }
    } else {
      outcome = pause ? "paused and carried on" : "no reaction";
    }
    hit = outcome === "stopped";
  }
  if (invalid) {
    outcome = "invalid";
    hit = false;
    counted = false;
  }

  const asked = step.kind === "stop" || step.kind === "sentence" || step.kind === "small";
  const testerSaysStopped = asked && input.testerSaysStopped !== undefined ? input.testerSaysStopped : null;
  return {
    id: step.id,
    group: step.group,
    kind: step.kind,
    say: step.say,
    attempt: input.attempt ?? 1,
    outcome,
    invalid,
    counted,
    hit,
    chromeWrote,
    delivered,
    promptHeard,
    pausedAfterMs: pause ? Math.round(pause.t - cueAt) : null,
    stoppedAfterMs: barge ? Math.round(barge.t - cueAt) : null,
    chromeTextAfterSpeechMs: speechStart && firstText ? Math.round(firstText.t - speechStart.t) : null,
    pausesBeforeCue: step.kind === "silent" ? 0 : events.filter((e) => e.type === "pause" && e.t < cueAt).length,
    testerSaysStopped,
    agreed: testerSaysStopped === null || invalid ? null : testerSaysStopped === (barge !== null),
    saidTimes,
    otherSound,
    timeline: events.map((e) => `${Math.round(e.t - cueAt)} ${e.type}${e.text ? ` ${e.text}` : ""}`),
  };
}

// ------------------------------------------------------------------- sound

/**
 * Sound as 16-bit samples in base64, for handing a piece from the page to the
 * runner (`--save-audio`). Samples outside -1 to 1 are held at the limit.
 */
export function pcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, Math.round(x < 0 ? x * 32768 : x * 32767), true);
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** How a short sound is noted in a try's timeline. */
export const SHORT_SOUND = "short-sound";

/**
 * What the stop-word model (`stopWordModel`, an experiment) made of each short sound after the cue, read from the
 * library's own log lines: the words, and whether it stopped the reply for them. Empty when the run had it off.
 */
export function modelHearings(timeline: string[]): { words: string[]; acted: boolean; asTurn: boolean }[] {
  const heard: { words: string[]; acted: boolean; asTurn: boolean }[] = [];
  for (const entry of timeline) {
    const match = /^(-?\d+) log \[Stop-word model\] "([^"]*)" in a .* — (the reply is stopped|not acted on|taken):/.exec(entry);
    if (!match || Number(match[1]) < 0) continue;
    // "taken": `quietMoment`, the word was taken for the user's turn while no reply was in progress.
    heard.push({ words: match[2].split(" ").filter(Boolean), acted: match[3] === "the reply is stopped", asTurn: match[3] === "taken" });
  }
  return heard;
}

// --------------------------------------------------------------- scorecard

export interface Line {
  /** 0 for lines that belong to no group. */
  group: number;
  text: string;
  result: string;
  /** Empty when the line has no bar. "none yet" for a group nobody has proposed a bar for. */
  bar: string;
  /** The count misses the bar. null: no bar, or nothing counted. */
  belowBar: boolean | null;
}

const median = (xs: number[]): number | null => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};
const spread = (xs: number[], unit: string): string => {
  const m = median(xs);
  return m === null ? "not measured" : `median ${m} ${unit} (${Math.min(...xs)} to ${Math.max(...xs)}, ${xs.length} tries)`;
};

/** The last go at each step: a try the tester repeated is replaced by its repeat. */
export function lastAttempts(rows: Row[]): Row[] {
  const latest = new Map<string, Row>();
  for (const row of rows) {
    const seen = latest.get(row.id);
    if (!seen || row.attempt >= seen.attempt) latest.set(row.id, row);
  }
  return [...latest.values()];
}

/**
 * What Chrome wrote in some tries, most frequent first: `"top" ×6, nothing ×3`.
 * A scorecard that says only "Chrome never wrote the word" leaves the
 * reader to ask what it wrote instead, and that is what a fix is made from.
 * A long text keeps both its ends: where Chrome also hears the assistant,
 * the tester's word comes after the assistant's, at the end.
 */
export function wroteInstead(rows: Row[]): string {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const text = row.chromeWrote.toLowerCase().replace(/[|\s]+/g, " ").trim();
    const short = text.length > 60 ? `${text.slice(0, 25).trimEnd()} … ${text.slice(-30).trimStart()}` : text;
    const key = text ? `"${short}"` : "nothing";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => (n > 1 ? `${key} ×${n}` : key))
    .join(", ");
}

/**
 * The lines people will quote. Counts beside a proposed bar; no verdict on
 * the whole run, because on 4 to 12 tries a line near its bar changes sides
 * from one run to the next by chance.
 */
export function scorecard(groups: Group[], allRows: Row[]): Line[] {
  const rows = lastAttempts(allRows);
  const lines: Line[] = [];
  const of = (n: number, test: (r: Row) => boolean) => rows.filter((r) => r.group === n && test(r)).length;

  for (const group of groups) {
    const mine = rows.filter((r) => r.group === group.n);
    if (mine.length === 0) continue;
    const counted = mine.filter((r) => r.counted);
    const hits = counted.filter((r) => r.hit).length;
    let bar: string;
    let belowBar: boolean | null = null;
    if (group.bar === null) {
      bar = "none yet";
    } else if ("atLeast" in group.bar) {
      const need = Math.ceil(group.bar.atLeast * counted.length - 1e-9);
      bar = `at least ${need} of ${counted.length}`;
      if (counted.length) belowBar = hits < need;
    } else {
      bar = `at most ${group.bar.atMost}`;
      if (counted.length) belowBar = hits > group.bar.atMost;
    }
    lines.push({ group: group.n, text: group.line, result: counted.length ? `${hits} of ${counted.length}` : "not tested", bar: counted.length ? bar : "", belowBar });

    const extra = (text: string, n: number) => {
      if (n > 0) lines.push({ group: group.n, text: `  ${text}`, result: String(n), bar: "", belowBar: null });
    };
    if (group.kind === "quiet") {
      extra("delivered, but without the first word", of(group.n, (r) => r.outcome === "delivered without its first word"));
      extra("Chrome wrote it and the library did not deliver it", of(group.n, (r) => r.outcome === "Chrome wrote it, the library did not deliver it"));
      extra("Chrome wrote nothing like it", of(group.n, (r) => r.outcome === "Chrome wrote nothing like it"));
      const missed = counted.filter((r) => !r.hit);
      if (missed.length) lines.push({ group: group.n, text: "  what Chrome wrote in the tries that missed", result: wroteInstead(missed), bar: "", belowBar: null });
      // Only in a run with the stop-word model on, and only for a phrase that is one of its words: what it made of the quiet word.
      if (rows.some((r) => r.timeline.some((e) => e.includes("[Stop-word model]")))) {
        const heardIt = (r: Row, taken: boolean) => {
          const said = new Set(wordsOf(r.say));
          return modelHearings(r.timeline).some((h) => h.words.length > 0 && h.words.every((w) => said.has(w)) && (!taken || h.asTurn));
        };
        lines.push({ group: group.n, text: "  the stop-word model (an experiment) heard the word that was said", result: `${counted.filter((r) => heardIt(r, false)).length} of ${counted.length}`, bar: "", belowBar: null });
        lines.push({ group: group.n, text: "    and took it for the turn (`quietMoment`)", result: `${counted.filter((r) => heardIt(r, true)).length} of ${counted.length}`, bar: "", belowBar: null });
        lines.push({ group: group.n, text: "    and it reached the app", result: `${counted.filter((r) => r.hit && heardIt(r, true)).length} of ${counted.length}`, bar: "", belowBar: null });
        // The cost of `quietMoment`: a turn nobody meant. Seen once in a room where somebody else was talking.
        const tookAnother = (r: Row) => {
          const said = new Set(wordsOf(r.say));
          return modelHearings(r.timeline).some((h) => h.asTurn && !h.words.every((w) => said.has(w)));
        };
        const leftAlone = (r: Row) => r.timeline.some((e) => e.includes("[Stop-word model]") && e.includes("other sound ended"));
        // Only `quietMoment` takes a word or leaves one alone. Then both lines, also at 0: a tester who is asked to read a line that is not there cannot tell 0 from a fault.
        if (rows.some((r) => leftAlone(r) || modelHearings(r.timeline).some((h) => h.asTurn))) {
          lines.push({ group: group.n, text: "  it took a stop word that was not the one said (a turn nobody meant)", result: `${counted.filter(tookAnother).length} of ${counted.length}`, bar: "", belowBar: null });
          lines.push({ group: group.n, text: "  it left a stop word alone because other sound had just ended", result: `${counted.filter(leftAlone).length} of ${counted.length}`, bar: "", belowBar: null });
        }
      }
    } else if (group.kind === "silent") {
      extra("paused itself and carried on", of(group.n, (r) => r.outcome === "paused itself"));
      extra("tries in which words were delivered as the user's", of(group.n, (r) => r.counted && r.delivered !== ""));
    } else if (group.kind === "small") {
      extra("not heard at all (left out of the count)", of(group.n, (r) => r.outcome === "not heard"));
    } else {
      extra("stopped only after it had carried on for a moment", of(group.n, (r) => r.outcome === "stopped after carrying on"));
      extra("stopped only after the tester said it again", of(group.n, (r) => r.outcome === "stopped after saying it again"));
      extra("paused, then carried on", of(group.n, (r) => r.outcome === "paused and carried on"));
      extra("no reaction", of(group.n, (r) => r.outcome === "no reaction"));
      // The library says when the voice detector called a sound too short. With no such line the detector noticed nothing.
      extra("  of those: a sound too short for the voice detector", of(group.n, (r) => r.outcome === "no reaction" && r.timeline.some((e) => e.includes(TOO_SHORT_LOG))));
      // The detector called it speech and the echo guard took it for the assistant's own voice. On a headset there is
      // no echo, so every one of these is a word the library dropped; the line in the timeline says what it went by.
      extra("  of those: the echo guard ignored speech after the cue", of(group.n, (r) => r.outcome === "no reaction" && r.timeline.some((e) => Number(e.split(" ")[0]) >= 0 && e.includes(ECHO_IGNORED_LOG))));
      // Speech frames at the microphone after the cue: the detector's model heard something, whatever was done about it.
      extra("  of those: a short sound was at the microphone", of(group.n, (r) => r.outcome === "no reaction" && r.timeline.some((e) => Number(e.split(" ")[0]) >= 0 && e.split(" ")[1] === SHORT_SOUND)));
      // The guard had no levels to compare (the microphone's frames had stopped coming) and let the detector's word
      // stand. Before, it called such a sound the assistant's own voice (issue 30). Counted whatever the try came to.
      extra("tries in which the echo guard could not tell after a gap in microphone frames (taken as speech)", of(group.n, (r) => r.timeline.some((e) => Number(e.split(" ")[0]) >= 0 && e.includes(ECHO_BLIND_LOG))));
      extra("stopped, but on words other than the ones said", of(group.n, (r) => r.outcome === "stopped on other words"));
      extra("of the tries that did not stop it: Chrome never wrote the word", of(group.n, (r) => r.counted && !r.hit && r.outcome !== "stopped after carrying on" && !r.promptHeard));
      const failed = counted.filter((r) => !r.hit);
      if (failed.length) lines.push({ group: group.n, text: "  what Chrome wrote in the tries that did not stop it", result: wroteInstead(failed), bar: "", belowBar: null });
      // Only in a run with the stop-word model on. What counts is the line above; these say what the model made of it.
      if (rows.some((r) => r.timeline.some((e) => e.includes("[Stop-word model]")))) {
        const said = (r: Row) => new Set(wordsOf(r.say));
        const heardIt = (r: Row, acted: boolean) =>
          modelHearings(r.timeline).some((h) => h.words.length > 0 && h.words.every((w) => said(r).has(w)) && (!acted || h.acted));
        lines.push({ group: group.n, text: "  the stop-word model (an experiment) heard the word that was said", result: `${counted.filter((r) => heardIt(r, false)).length} of ${counted.length}`, bar: "", belowBar: null });
        lines.push({ group: group.n, text: "    and stopped the reply for it", result: `${counted.filter((r) => heardIt(r, true)).length} of ${counted.length}`, bar: "", belowBar: null });
      }
      if (group.kind === "stop") {
        // Not a fault of the tester's: people say it again when nothing happens. It says how to read the lines above.
        const again = counted.filter((r) => r.saidTimes !== null && r.saidTimes > wordsOf(r.say).length).length;
        const measured = counted.filter((r) => r.saidTimes !== null).length;
        if (measured) lines.push({ group: group.n, text: "  tries in which the tester said it again", result: `${again} of ${measured}`, bar: "", belowBar: null });
      }
    }
    // One run missed five quiet answers in a row while something else sounded in the room. Only the loudness readings showed it.
    const noisy = counted.filter((r) => r.otherSound);
    if (noisy.length) {
      const wrong = noisy.filter((r) => (group.bar && "atMost" in group.bar ? r.hit : !r.hit)).length;
      lines.push({ group: group.n, text: "  tries with other sound at the microphone", result: `${noisy.length} of ${counted.length}${wrong ? ` (${wrong} of them went wrong)` : ""}`, bar: "", belowBar: null });
    }
    const invalid = mine.filter((r) => r.invalid);
    if (invalid.length) {
      const reasons = [...new Set(invalid.map((r) => r.invalid))].join("; ");
      lines.push({ group: group.n, text: "  tries left out", result: `${invalid.length} (${reasons})`, bar: "", belowBar: null });
    }
  }

  const over = rows.filter((r) => r.counted && (r.kind === "stop" || r.kind === "sentence"));
  const plain = (text: string, result: string) => lines.push({ group: 0, text, result, bar: "", belowBar: null });
  if (over.length) {
    plain("Cue to the assistant going quiet (includes the tester's reaction time)", spread(over.filter((r) => r.pausedAfterMs !== null).map((r) => r.pausedAfterMs as number), "ms"));
  }
  // Not the silent tries: there the only speech is the assistant's echo.
  const lags = rows.filter((r) => !r.invalid && r.kind !== "silent" && r.chromeTextAfterSpeechMs !== null).map((r) => r.chromeTextAfterSpeechMs as number);
  if (rows.some((r) => r.kind !== "silent")) plain("Chrome noticing speech to its first text", spread(lags, "ms"));
  const asked = rows.filter((r) => r.agreed !== null);
  if (asked.length) plain("Tester and scoring agreed on whether the assistant stopped", `${asked.filter((r) => r.agreed).length} of ${asked.length}`);
  const repeats = allRows.length - rows.length;
  if (repeats > 0) plain("Tries repeated because the tester missed the cue", String(repeats));
  return lines;
}

// ------------------------------------------------------------------ report

export interface RunInfo {
  label: string;
  /** ISO date and time. */
  when: string;
  browser: string;
  /** "loudspeakers", "headset" or "not said". */
  output: string;
  microphone: string;
  language: string;
  /** Library settings given on the command line, as JSON text; "{}" for the defaults. */
  stt: string;
  sts: string;
  /** Set by `--mic`: the microphone processing that was asked for in place of the library's, and what the browser gave. */
  mic?: string;
  /** dB at the microphone, as the library gets it: the assistant alone, and the tester alone. null when not measured. */
  echoDb: number | null;
  voiceDb: number | null;
  /** Set when a computer voice said the phrases in place of a person (`--robot`): the name of that voice. */
  saidBy?: string;
  /** Set when the tester asked for the sound of each try to be kept (`--save-audio`): the folder, on their own machine. */
  audioKeptIn?: string;
  /** The commit the run was made on, as the runner read it from git; "+changes" when files were changed and not committed. */
  code?: string;
}

/** Says plainly that no person spoke: such a run finds faults before a person's time is asked for, and replaces no person's run. */
const audioLine = (info: RunInfo) =>
  info.audioKeptIn ? `The sound of each try was kept on the tester's own machine (${info.audioKeptIn}); none of it is in this result` : "";
const saidByLine = (info: RunInfo) =>
  info.saidBy ? `Phrases said by a computer voice (${info.saidBy}) through this machine's loudspeakers, not by a person` : "";

const settingsLine = (info: RunInfo) =>
  `stt ${info.stt === "{}" ? "defaults" : info.stt}, sts ${info.sts === "{}" ? "defaults" : info.sts}${info.mic ? `, microphone ${info.mic} (a test of the browser, not a library setting)` : ""}, language ${info.language}${info.code ? `, code ${info.code}` : ""}`;
const levelsLine = (info: RunInfo) =>
  info.echoDb === null || info.voiceDb === null
    ? "Loudness at the microphone: not measured"
    : `Loudness at the microphone, as the library gets it: the assistant alone ${info.echoDb} dB, the tester alone ${info.voiceDb} dB`;

/**
 * Under this, in dB, the assistant's voice did not reach the microphone. Measured so far: over loudspeakers
 * -67 dB at the lowest (the browser's echo canceller takes most of it out), with headphones -74 dB, in one run.
 */
const ASSISTANT_NOT_HEARD_DB = -70;
/** A headphones run that is saved as "loudspeakers" is read as the wrong result. "" when nothing looks wrong. */
export const outputNote = (info: Pick<RunInfo, "output" | "echoDb">): string =>
  info.output === "loudspeakers" && info.echoDb !== null && info.echoDb < ASSISTANT_NOT_HEARD_DB
    ? `Saved as "loudspeakers", but the assistant's voice did not reach the microphone (${info.echoDb} dB). Was this run made with headphones?`
    : "";

/** For a terminal. */
export function toText(info: RunInfo, lines: Line[]): string {
  const width = Math.max(...lines.map((l) => l.text.length), 10);
  const resultWidth = Math.max(...lines.map((l) => l.result.length), 6);
  const out = [
    `Voice check: ${info.label}   ${info.when}`,
    `${info.browser}; sound from ${info.output}; microphone ${info.microphone}`,
    `settings: ${settingsLine(info)}`,
    levelsLine(info),
    ...(outputNote(info) ? [outputNote(info)] : []),
    ...(info.saidBy ? [saidByLine(info)] : []),
    ...(info.audioKeptIn ? [audioLine(info)] : []),
    "",
  ];
  for (const line of lines) {
    const bar = line.bar ? `  proposed bar: ${line.bar}${line.belowBar ? "   <- misses the proposed bar" : ""}` : "";
    out.push(`${line.text.padEnd(width)}  ${line.result.padEnd(resultWidth)}${bar}`.trimEnd());
  }
  out.push("", "Counts, not a verdict: the bars are proposals and a handful of tries moves by chance.");
  return out.join("\n");
}

/** For a pull request. Counts only: nothing anybody said is in it. */
export function toMarkdown(info: RunInfo, lines: Line[]): string {
  const cell = (text: string) => text.replace(/\|/g, "\\|");
  const out = [
    `### Voice check: ${cell(info.label)}`,
    "",
    `${info.when}. ${info.browser}. Sound from ${info.output}; microphone: ${info.microphone}.`,
    `Settings: ${settingsLine(info)}.`,
    `${levelsLine(info)}.`,
    ...(outputNote(info) ? [`**${outputNote(info)}**`] : []),
    ...(info.saidBy ? [`**${saidByLine(info)}.**`] : []),
    "",
    "| | Result | Proposed bar | |",
    "| --- | --- | --- | --- |",
  ];
  for (const line of lines) {
    const text = line.text.startsWith("  ") ? `&nbsp;&nbsp;${cell(line.text.trim())}` : `**${cell(line.text)}**`;
    out.push(`| ${text} | ${cell(line.result)} | ${line.bar} | ${line.belowBar ? "misses the proposed bar" : ""} |`);
  }
  out.push("", "Counts, not a verdict: the bars are proposals, and a handful of tries moves by chance.");
  return out.join("\n");
}
