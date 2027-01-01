/**
 * Runs one of NavGurukul's own voices: text → sounds → voice model → WAV.
 * It has the one method TTSLogic needs from the Piper package's session.
 */

import { globalSingleton } from "../internal/global-singleton.js";
import { logger } from "../internal/logger.js";
import type { NavgurukulVoice } from "./navgurukul-voices.js";
import { Phonemizer } from "./phonemizer.js";
import {
  ensureVoiceStored,
  looksLikeDamagedVoice,
  readStoredVoice,
  removeStoredVoice,
  type VoiceProgress,
} from "./voice-store.js";
import { encodePcmWav } from "./wav.js";

interface VoiceConfig {
  audio: { sample_rate: number };
  espeak: { voice: string };
  inference?: { noise_scale?: number; length_scale?: number; noise_w?: number };
  phoneme_id_map: Record<string, number[]>;
}

type Ort = typeof import("onnxruntime-web");
type OrtSession = import("onnxruntime-web").InferenceSession;

const SOUNDS_CACHE = "stt-tts-lib-voice-sounds-v1";

async function download(url: string, what: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not download the ${what}: the server answered ${response.status}`);
  }
  return response;
}

async function keptSounds(url: string): Promise<ArrayBuffer | null> {
  try {
    const kept = await (await caches.open(SOUNDS_CACHE)).match(url);
    return kept ? await kept.arrayBuffer() : null;
  } catch (error) {
    logger.debug("[TTS] The browser's cache could not be read:", error);
    return null;
  }
}

/**
 * The voice's espeak-ng data (about 1 MB, kept in the browser's cache), started.
 * Data is kept only once it has started, and a kept copy that does not start is
 * downloaded again: otherwise one bad download would break the voice for good.
 */
async function loadPhonemizer(url: string): Promise<Phonemizer> {
  const kept = await keptSounds(url);
  if (kept) {
    try {
      return await Phonemizer.create(kept);
    } catch (error) {
      logger.warn("[TTS] The stored pronunciation data could not be used. Downloading it again:", error);
    }
  }
  const data = await (await download(url, "voice's pronunciation data")).arrayBuffer();
  const phonemizer = await Phonemizer.create(data);
  try {
    await (await caches.open(SOUNDS_CACHE)).put(url, new Response(data));
  } catch (error) {
    logger.debug("[TTS] The pronunciation data could not be kept:", error);
  }
  return phonemizer;
}

async function loadModel(voice: NavgurukulVoice, onProgress?: VoiceProgress) {
  if (await ensureVoiceStored(voice, onProgress)) {
    const kept = await readStoredVoice(voice);
    if (kept) return { ...kept, stored: true };
  }
  const [model, config] = await Promise.all([
    download(voice.modelUrl, "voice model").then((r) => r.arrayBuffer()),
    download(voice.configUrl, "voice config").then((r) => r.text()),
  ]);
  return { model, config, stored: false };
}

/** The clean-up every training line went through. The voice has only ever seen text like this. */
export function tidyForVoice(text: string): string {
  const tidy = text
    .replace(/[।॥]/g, ".")
    .replace(/…|\.{2,}/g, "…")
    .replace(/\s*…\s*$/, ".")
    .replace(/\s*…\s*(?=[.?!,;:])/g, "")
    .replace(/\s*…\s*/g, ", ")
    .replace(/["“”„«»‘()[\]{}]/g, "")
    .replace(/’/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return tidy && !/[.?!]$/.test(tidy) ? `${tidy.replace(/[ ,;:-]+$/, "")}.` : tidy;
}

export class NavgurukulSession {
  /** The model runs one sentence at a time; callers wait their turn. */
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly ort: Ort,
    private readonly session: OrtSession,
    private readonly config: VoiceConfig,
    private readonly phonemizer: Phonemizer,
  ) {}

  static async open(
    voice: NavgurukulVoice,
    onnxWasm: string,
    onProgress?: VoiceProgress,
  ): Promise<NavgurukulSession> {
    const module = await import("onnxruntime-web");
    const ort = ((module as unknown as { default?: Ort }).default ?? module) as Ort;
    ort.env.wasm.wasmPaths = onnxWasm;
    const phonemizer = loadPhonemizer(voice.soundsUrl);
    // Waited for below, after the model: do not report it as unhandled before then.
    phonemizer.catch(() => undefined);

    const start = async () => {
      const { model, config, stored } = await loadModel(voice, onProgress);
      try {
        return {
          session: await ort.InferenceSession.create(new Uint8Array(model), { executionProviders: ["wasm"] }),
          config: JSON.parse(config) as VoiceConfig,
        };
      } catch (error) {
        if (stored && looksLikeDamagedVoice(error)) await removeStoredVoice(voice);
        throw error;
      }
    };
    const { session, config } = await start().catch((error) => {
      if (!looksLikeDamagedVoice(error)) throw error;
      logger.warn("[TTS] The stored voice could not be loaded. Downloading it again:", error);
      return start();
    });
    return new NavgurukulSession(ort, session, config, await phonemizer);
  }

  /** The sounds of `text` as the numbers the model reads, one list per sentence. */
  symbolIds(text: string): number[][] {
    const map = this.config.phoneme_id_map;
    return this.phonemizer.phonemize(tidyForVoice(text), this.config.espeak.voice).map((symbols) => {
      const ids = [...map["^"], ...map["_"]];
      for (const symbol of symbols) {
        if (map[symbol]) ids.push(...map[symbol], ...map["_"]);
      }
      return [...ids, ...map["$"]];
    });
  }

  async predict(text: string): Promise<Blob> {
    const turn = this.queue.then(() => this.speak(text));
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private async speak(text: string): Promise<Blob> {
    const { inference = {}, audio } = this.config;
    const { Tensor } = this.ort;
    const parts: Float32Array[] = [];
    for (const ids of this.symbolIds(text)) {
      const output = await this.session.run({
        input: new Tensor("int64", BigInt64Array.from(ids, (id) => BigInt(id)), [1, ids.length]),
        input_lengths: new Tensor("int64", BigInt64Array.from([BigInt(ids.length)]), [1]),
        scales: new Tensor(
          "float32",
          Float32Array.from([
            inference.noise_scale ?? 0.667,
            inference.length_scale ?? 1,
            inference.noise_w ?? 0.8,
          ]),
          [3],
        ),
      });
      parts.push(output[this.session.outputNames[0]].data as Float32Array);
    }
    // Nothing to say (an emoji, a dash): a moment of silence, not an error.
    if (parts.length === 0) parts.push(new Float32Array(Math.round(audio.sample_rate / 20)));
    return encodePcmWav(parts, audio.sample_rate);
  }
}

const sessions = globalSingleton(
  "navgurukul-voice-sessions",
  () => new Map<string, Promise<NavgurukulSession>>(),
);

/** One session per voice (its three files) for the whole page. A failed start is not kept. */
export function openNavgurukulSession(
  voice: NavgurukulVoice,
  onnxWasm: string,
  onProgress?: VoiceProgress,
): Promise<NavgurukulSession> {
  const key = [voice.modelUrl, voice.configUrl, voice.soundsUrl].join("\n");
  const running = sessions.get(key);
  if (running) return running;
  const started = NavgurukulSession.open(voice, onnxWasm, onProgress);
  sessions.set(key, started);
  started.catch(() => sessions.delete(key));
  return started;
}
