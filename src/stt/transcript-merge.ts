/**
 * Pure helpers for building a transcript out of Web Speech results.
 * No browser APIs here, so they can be unit-tested directly.
 */

/**
 * How repeated text is handled when the transcript is assembled.
 *
 * - `"boundary"` (default): only remove text that is repeated where the
 *   browser restarted recognition by itself and the next session was joined
 *   on. Words a person repeats on purpose ("no no no", "very very good") are
 *   kept, and so is anything repeated after a pause or a new start.
 * - `"aggressive"`: the behaviour up to 1.0.10. Also collapses every repeated
 *   word or phrase anywhere in the transcript.
 * - `"off"`: join the text as it arrived.
 */
export type TranscriptDedupeMode = "boundary" | "aggressive" | "off";

/** Fewest repeated words that count as a restart overlap rather than speech. */
const MIN_OVERLAP_WORDS = 3;

function splitWords(text: string): string[] {
  return text.split(/\s+/).filter((word) => word.length > 0);
}

/** Compare words without case or surrounding punctuation. */
function normalizeWord(word: string): string {
  const stripped = word
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  return stripped || word.toLowerCase();
}

/**
 * Sentence markers of a speech model's own vocabulary: `<s>` and `</s>`,
 * in either case. Chrome's recogniser has been seen to pass one through as
 * text ("</S>" at the end of a result). Nobody said it.
 */
const MODEL_MARKER = /<\/?s>/i;
const MODEL_MARKERS = /<\/?s>/gi;

/**
 * Trim recogniser text and take sentence markers out of it. Text without a
 * marker is only trimmed. Where a marker stood between two words one space
 * is left.
 */
export function stripModelMarkers(text: string): string {
  const trimmed = text.trim();
  if (!MODEL_MARKER.test(trimmed)) return trimmed;
  return trimmed.replace(MODEL_MARKERS, " ").replace(/\s+/g, " ").trim();
}

/**
 * Join `addition` onto `base`. If the start of `addition` repeats the end of
 * `base` by at least `minOverlapWords` words, the repeated words are dropped.
 */
export function joinWithoutOverlap(
  base: string,
  addition: string,
  minOverlapWords: number = MIN_OVERLAP_WORDS,
): string {
  const baseWords = splitWords(base);
  const addWords = splitWords(addition);
  if (baseWords.length === 0) return addWords.join(" ");
  if (addWords.length === 0) return baseWords.join(" ");

  const baseNorm = baseWords.map(normalizeWord);
  const addNorm = addWords.map(normalizeWord);
  const maxOverlap = Math.min(baseNorm.length, addNorm.length);
  const floor = Math.max(1, minOverlapWords);

  for (let overlap = maxOverlap; overlap >= floor; overlap--) {
    const offset = baseNorm.length - overlap;
    let matches = true;
    for (let i = 0; i < overlap; i++) {
      if (baseNorm[offset + i] !== addNorm[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return [...baseWords, ...addWords.slice(overlap)].join(" ");
    }
  }

  return [...baseWords, ...addWords].join(" ");
}

/**
 * Whether `next` starts with every word of `previous` (and, with `strictly`,
 * goes on after them).
 */
export function extendsText(previous: string, next: string, strictly = false): boolean {
  const before = splitWords(previous).map(normalizeWord);
  const after = splitWords(next).map(normalizeWord);
  if (before.length === 0) return false;
  if (strictly ? after.length <= before.length : after.length < before.length) return false;
  return before.every((word, index) => word === after[index]);
}

/**
 * `text` without the words of `prefix` at its start. A text that does not
 * start with all of them is returned as it is.
 */
export function withoutLeadingWords(text: string, prefix: string): string {
  if (!extendsText(prefix, text)) return text;
  return splitWords(text).slice(splitWords(prefix).length).join(" ");
}

/**
 * Add a final result to the current session's segments.
 *
 * Some browsers have been reported to send "cumulative" finals: each new
 * final repeats everything said so far ("hello", "hello how", "hello how
 * are"). With `cumulative` set, a final that extends (or equals) the
 * previous one replaces it instead of being appended. It is off unless
 * asked for: a speaker who starts again with the same words ("hello",
 * then "hello how are you") sends exactly the same finals, and those words
 * must be kept.
 */
export function appendFinalSegment(
  segments: string[],
  text: string,
  options: { cumulative?: boolean } = {},
): void {
  const trimmed = text.trim();
  if (!trimmed) return;

  if (
    options.cumulative &&
    segments.length > 0 &&
    extendsText(segments[segments.length - 1], trimmed)
  ) {
    segments[segments.length - 1] = trimmed;
    return;
  }

  segments.push(trimmed);
}

/**
 * Collapse every repeated word or phrase (up to 20 words) in `text`.
 * This is the behaviour up to 1.0.10, kept for `transcriptDedupe: "aggressive"`.
 * It also removes repeats the speaker made on purpose.
 */
export function collapseRepeats(text: string): string {
  if (!text || text.trim().length === 0) return text.trim();
  const normalized = text.replace(/\s+/g, " ").trim();
  const n = normalized.length;
  const lps: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    let j = lps[i - 1];
    while (j > 0 && normalized[i] !== normalized[j]) j = lps[j - 1];
    if (normalized[i] === normalized[j]) j++;
    lps[i] = j;
  }
  const period = n - lps[n - 1];
  if (period < n && n % period === 0) {
    return normalized.slice(0, period).trim();
  }
  const words = normalized.split(" ");
  for (
    let block = Math.min(20, Math.floor(words.length / 2));
    block >= 1;
    block--
  ) {
    let i = 0;
    while (i + 2 * block <= words.length) {
      const blockA = words.slice(i, i + block).join(" ");
      const blockB = words.slice(i + block, i + 2 * block).join(" ");
      if (blockA === blockB) {
        words.splice(i + block, block);
      } else {
        i++;
      }
    }
  }
  const collapsedWords: string[] = [];
  for (const w of words) {
    if (
      collapsedWords.length === 0 ||
      collapsedWords[collapsedWords.length - 1] !== w
    )
      collapsedWords.push(w);
  }
  return collapsedWords.join(" ").trim();
}

/**
 * Build the full transcript from committed text plus the active session.
 *
 * `afterSilentRestart` says the active session was opened by a silent browser
 * restart. Only then can its start repeat the end of the committed text by
 * accident, so only then does `"boundary"` look for an overlap.
 *
 * `cumulative`: see {@link appendFinalSegment}.
 */
export function composeTranscriptText(
  committed: string,
  sessionFinals: readonly string[],
  interim: string,
  mode: TranscriptDedupeMode,
  afterSilentRestart: boolean = true,
  cumulative: boolean = false,
): string {
  // With cumulative results the text still being spoken repeats the last
  // final too, so that final is left out while it does.
  const finals =
    cumulative &&
    sessionFinals.length > 0 &&
    extendsText(sessionFinals[sessionFinals.length - 1], interim)
      ? sessionFinals.slice(0, -1)
      : sessionFinals;
  const session = [...finals, interim]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(" ");

  let text: string;
  if (mode === "off" || (mode === "boundary" && !afterSilentRestart)) {
    text = [committed.trim(), session].filter((part) => part.length > 0).join(" ");
  } else {
    text = joinWithoutOverlap(committed, session);
  }

  if (mode === "aggressive") {
    text = collapseRepeats(text);
  }

  return text.replace(/\s+/g, " ").trim();
}
