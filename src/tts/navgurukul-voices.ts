/**
 * NavGurukul's own Piper voices.
 *
 * They are not in the Piper package's voice list, and that package cannot
 * speak them well: its espeak-ng data gives other sounds than the ones these
 * voices were trained on. Each voice therefore brings its own data, and
 * navgurukul-session.ts runs it.
 */

import { logger } from "../internal/logger.js";

/** Where an app serves its own copies of a NavGurukul voice's three files. */
export interface VoiceFileAddresses {
  /** The voice model, `.onnx`. */
  modelUrl: string;
  /** The model's config, `.onnx.json`. */
  configUrl: string;
  /** The voice's pronunciation data (espeak-ng's, in one file), `.sounds.bin`. */
  soundsUrl: string;
}

export interface NavgurukulVoice extends VoiceFileAddresses {
  /** The addresses are the app's own: see `VoiceFiles.byAddress`. */
  byAddress?: boolean;
}

const HOST = "https://navgurukul.github.io/hindi-english-voice";

/** Hindi, English and mixed sentences, with an Indian accent. */
export const NAVGURUKUL_VOICE_ID = "hi_IN-navgurukul-medium";

/** The voice used when an app names none. */
export const DEFAULT_VOICE_ID = NAVGURUKUL_VOICE_ID;

// A new version of a voice gets new file names: a browser keeps the files it
// has downloaded by name, and would go on using the old ones.
const VOICES: Record<string, NavgurukulVoice> = {
  [NAVGURUKUL_VOICE_ID]: {
    modelUrl: `${HOST}/v1/hi_IN-navgurukul-medium-v1.onnx`,
    configUrl: `${HOST}/v1/hi_IN-navgurukul-medium-v1.onnx.json`,
    soundsUrl: `${HOST}/v1/hi_IN-navgurukul-medium-v1.sounds.bin`,
  },
};

/** The voice's files, from the app's own addresses when it gives them; `null` for a Piper voice. */
export function navgurukulVoice(
  voiceId: string,
  voiceFiles?: VoiceFileAddresses,
): NavgurukulVoice | null {
  const voice = Object.prototype.hasOwnProperty.call(VOICES, voiceId) ? VOICES[voiceId] : null;
  if (!voiceFiles) return voice;
  if (!voice) {
    logger.warn(`[TTS] voiceFiles has no effect on "${voiceId}": it is for NavGurukul's voices only`);
    return null;
  }
  // All three or none: a model with another version's config speaks wrongly, without an error.
  const address = (name: keyof VoiceFileAddresses) => {
    if (!voiceFiles[name]) throw new Error(`voiceFiles.${name} is missing: give all three addresses`);
    return absolute(voiceFiles[name]);
  };
  return {
    modelUrl: address("modelUrl"),
    configUrl: address("configUrl"),
    soundsUrl: address("soundsUrl"),
    byAddress: true,
  };
}

/** "voice/a.onnx" is another file on another page of the site, so files are kept by the full address. */
function absolute(url: string): string {
  const base = typeof document === "undefined" ? globalThis.location?.href : document.baseURI;
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}
