/**
 * NavGurukul's own Piper voices.
 *
 * They are not in the Piper package's voice list, and that package cannot
 * speak them well: its espeak-ng data gives other sounds than the ones these
 * voices were trained on. Each voice therefore brings its own data, and
 * navgurukul-session.ts runs it.
 */

export interface NavgurukulVoice {
  modelUrl: string;
  configUrl: string;
  /** The voice's espeak-ng data, in one file. */
  soundsUrl: string;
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

export function navgurukulVoice(voiceId: string): NavgurukulVoice | null {
  return Object.prototype.hasOwnProperty.call(VOICES, voiceId) ? VOICES[voiceId] : null;
}
