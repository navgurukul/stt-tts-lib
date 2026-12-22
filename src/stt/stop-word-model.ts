/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

/**
 * A small speech model that says which words are in a short sound. An
 * experiment, off unless the app turns it on (`stopWordModel`).
 *
 * Why this exists. Chrome's recogniser seldom writes one short word said
 * over the assistant's voice, so a lone "stop" does not stop a reply. This
 * model runs in the page (WebAssembly, in a worker of its own), is given
 * one short sound at a time, and may only answer with words from a short
 * list: the stop words, some 250 everyday words, or "none of these".
 *
 * The model is Vosk's small English model, run by the `vosk-browser`
 * package (both Apache 2.0). Neither is loaded until `load()` is called:
 * the package comes with `import()`, the model file (about 40 MB) from
 * the address the app gives. `vosk-browser` keeps the unpacked model in
 * the browser's IndexedDB, under that address, so later visits do not
 * download it again.
 *
 * It decides nothing. What is done about a word is for whoever asks.
 */

/** The frames a sound arrives in: 16 kHz, as the voice detector gets them. */
const SAMPLE_RATE = 16000;

/** A check that has no answer after this long is given up. */
const CHECK_TIMEOUT_MS = 3000;

/**
 * The stop words the model listens for. These three were measured; the
 * conversation's other stop words (`hey`, `hold`, `pause`, the Hindi ones)
 * were not, and the Hindi ones are not in an English model at all.
 */
export const STOP_WORD_MODEL_WORDS: readonly string[] = ["stop", "wait", "no"];

/**
 * Everyday words the model may answer with instead of a stop word. Without
 * them every sound is forced into "stop", "wait", "no" or "none of these",
 * and many ordinary words come out as a stop word. This is the list the
 * measurements were made with; changing it changes them.
 */
const OTHER_WORDS: readonly string[] = (
  "a about after again all also always am an and any are around as ask at away back bad be because been before best better big both but by call came can come could day did do does done down each end even ever every far feel few find first for from get give go goes going gone good got great had has have he hello help her here hey hi him his home how i if in into is it its just keep kind know last late later left let like little long look made make many may maybe me mean more most much must my name near need never new next nice night none not nothing now of off oh okay old on once one only open or other our out over own part people place play please put read ready really right run said same saw say see seem she should show side so some soon sorry start stay step still such sure take talk tell than thank thanks that the their them then there these they thing think this those three time to today too top try turn two under up us use very want was water way we well went were what when where which while who why will with word work would yeah year yes yet you your zero four five six seven eight nine ten hundred hmm um uh ah huh wow cool fine true false close continue listen pause"
).split(" ");

/** What a stop-word model has to be able to do. A test or an app may bring its own. */
export interface StopWordModel {
  /** Fetch and start the model. Rejects when it cannot be loaded. */
  load(): Promise<void>;
  /**
   * The words in this sound, in order; none for a sound that is no word
   * the model knows. 16 kHz samples from -1 to 1. One call at a time.
   */
  check(audio: Float32Array): Promise<string[]>;
  /** Free the model. It cannot be used afterwards. */
  destroy(): void;
}

export interface VoskStopWordModelOptions {
  /**
   * Where the model file is: a gzipped tar of a Vosk model in a folder
   * called `model`, as `vosk-browser` wants it. It must be served so that
   * this page may fetch it (same origin, or with CORS headers).
   */
  modelUrl: string;
  /** Stand-in for `import("vosk-browser")`: for tests. */
  importVosk?: () => Promise<unknown>;
}

/** The parts of `vosk-browser` used here. */
interface VoskWord {
  word: string;
}
interface VoskResultMessage {
  result?: { result?: VoskWord[]; text?: string };
}
interface VoskRecognizer {
  on(event: "result" | "partialresult" | "error", listener: (message: VoskResultMessage) => void): void;
  setWords(words: boolean): void;
  acceptWaveformFloat(buffer: Float32Array, sampleRate: number): void;
  retrieveFinalResult(): void;
  remove(): void;
}
interface VoskModel {
  KaldiRecognizer: new (sampleRate: number, grammar?: string) => VoskRecognizer;
  terminate(): void;
}
type CreateModel = (modelUrl: string, logLevel?: number) => Promise<VoskModel>;

function findCreateModel(module: unknown): CreateModel {
  const candidates = [
    module as { createModel?: unknown },
    (module as { default?: { createModel?: unknown } } | null)?.default,
  ];
  for (const candidate of candidates) {
    if (candidate && typeof candidate.createModel === "function") {
      return candidate.createModel as CreateModel;
    }
  }
  throw new Error("The vosk-browser package has no createModel(): another version?");
}

/**
 * A sound that is nothing but stop words ("stop", "no no"): the words,
 * joined. Anything else, also a stop word with another word next to it,
 * is null.
 */
export function loneStopWord(words: readonly string[], maxRepeats = 3): string | null {
  if (words.length < 1 || words.length > maxRepeats) return null;
  if (!words.every((word) => STOP_WORD_MODEL_WORDS.includes(word))) return null;
  return words.join(" ");
}

/** The model the measurements were made with. Nothing is fetched before `load()`. */
export function createVoskStopWordModel(
  options: VoskStopWordModelOptions,
): StopWordModel {
  const grammar = JSON.stringify([
    ...STOP_WORD_MODEL_WORDS,
    ...OTHER_WORDS.filter((word) => !STOP_WORD_MODEL_WORDS.includes(word)),
    "[unk]",
  ]);
  let model: VoskModel | null = null;
  let loading: Promise<void> | null = null;
  let destroyed = false;

  const load = (): Promise<void> => {
    if (destroyed) return Promise.reject(new Error("The stop-word model was destroyed."));
    loading ??= (async () => {
      const module = await (options.importVosk
        ? options.importVosk()
        : // The package is loaded only here, and only when asked for.
          import("vosk-browser"));
      const created = await findCreateModel(module)(options.modelUrl, -1);
      if (destroyed) {
        // Destroyed while the file was on its way.
        created.terminate();
        throw new Error("The stop-word model was destroyed.");
      }
      model = created;
    })();
    return loading;
  };

  const check = (audio: Float32Array): Promise<string[]> => {
    const current = model;
    if (!current) return Promise.reject(new Error("The stop-word model is not loaded."));
    return new Promise<string[]>((resolve, reject) => {
      // A recogniser of its own for each sound: nothing of the last sound
      // is left in it, and that is how the measurements were made.
      const recognizer = new current.KaldiRecognizer(SAMPLE_RATE, grammar);
      const words: string[] = [];
      let settled = false;
      // The worker answers the sound with one message (a result if it
      // found the end of an utterance inside it, a partial result if not)
      // and the request for the final result with a result.
      let soundAnswered = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          recognizer.remove();
        } catch {
          // The model was ended meanwhile.
        }
        if (error) reject(error);
        else resolve(words);
      };
      const timer = setTimeout(
        () => finish(new Error(`No answer from the stop-word model in ${CHECK_TIMEOUT_MS} ms.`)),
        CHECK_TIMEOUT_MS,
      );
      recognizer.on("partialresult", () => {
        soundAnswered = true;
      });
      recognizer.on("result", (message) => {
        for (const entry of message.result?.result ?? []) {
          // "[unk]" (none of the listed words) is kept: with it in the
          // answer, the sound was not only stop words.
          if (entry.word) words.push(entry.word);
        }
        if (soundAnswered) finish();
        else soundAnswered = true;
      });
      recognizer.on("error", (message) => {
        const text = (message as { error?: string }).error;
        finish(new Error(text || "The stop-word model reported an error."));
      });
      try {
        recognizer.setWords(true);
        // The package scales the samples to 16-bit itself, on a copy.
        recognizer.acceptWaveformFloat(audio, SAMPLE_RATE);
        recognizer.retrieveFinalResult();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const destroy = () => {
    destroyed = true;
    const current = model;
    model = null;
    try {
      current?.terminate();
    } catch {
      // Already gone.
    }
  };

  return { load, check, destroy };
}
