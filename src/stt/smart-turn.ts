/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

/**
 * Smart Turn: a small model that listens to the user's turn so far and says
 * whether they sound finished. Used by `VADController` when
 * `endOfTurn: "smart"`.
 *
 * The model is Pipecat's Smart Turn v3 (BSD 2-Clause,
 * https://github.com/pipecat-ai/smart-turn). It takes the last 8 seconds of
 * 16 kHz audio as Whisper log-mel features and returns the probability that
 * the turn is complete.
 */

import * as ort from "onnxruntime-web/wasm";

/** Sample rate the model expects. */
export const SMART_TURN_SAMPLE_RATE = 16000;
/** The model looks at this many samples at most (8 seconds). */
export const SMART_TURN_WINDOW_SAMPLES = SMART_TURN_SAMPLE_RATE * 8;

/**
 * Smart Turn v3.2, CPU (int8) build, about 8.7 MB, pinned to one revision so
 * the file cannot change under a released library version.
 */
export const DEFAULT_SMART_TURN_MODEL_URL =
  "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx";

const CACHE_NAME = "stt-tts-lib-smart-turn-v1";
/** Anything smaller than this is an error page, not the model. */
const MIN_MODEL_BYTES = 1_000_000;

const N_FFT = 400;
const HOP = 160;
const N_MELS = 80;
const N_BINS = N_FFT / 2 + 1;
const N_FRAMES = SMART_TURN_WINDOW_SAMPLES / HOP;
const HALF = N_FFT / 2;

interface MelFilter {
  start: number;
  weights: Float64Array;
}

interface FeatureTables {
  hann: Float64Array;
  cos: Float64Array;
  sin: Float64Array;
  filters: MelFilter[];
}

let tables: FeatureTables | null = null;

function getTables(): FeatureTables {
  if (tables) return tables;
  const hann = new Float64Array(N_FFT);
  for (let n = 0; n < N_FFT; n++) {
    hann[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT);
  }
  const cos = new Float64Array(N_FFT);
  const sin = new Float64Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / N_FFT);
    sin[i] = Math.sin((2 * Math.PI * i) / N_FFT);
  }

  // Slaney mel scale with slaney-normalised triangular filters, as Whisper uses.
  const logStep = 27 / Math.log(6.4);
  const hzToMel = (f: number) =>
    f >= 1000 ? 15 + Math.log(f / 1000) * logStep : (3 * f) / 200;
  const melToHz = (m: number) =>
    m >= 15 ? 1000 * Math.exp((m - 15) / logStep) : (200 * m) / 3;
  const melMax = hzToMel(SMART_TURN_SAMPLE_RATE / 2);
  const edges = new Float64Array(N_MELS + 2);
  for (let i = 0; i < N_MELS + 2; i++) {
    edges[i] = melToHz((melMax * i) / (N_MELS + 1));
  }
  const filters: MelFilter[] = [];
  for (let m = 0; m < N_MELS; m++) {
    const lo = edges[m];
    const mid = edges[m + 1];
    const hi = edges[m + 2];
    const norm = 2 / (hi - lo);
    let start = -1;
    const weights: number[] = [];
    for (let b = 0; b < N_BINS; b++) {
      const f = (b * (SMART_TURN_SAMPLE_RATE / 2)) / (N_BINS - 1);
      const w = Math.max(0, Math.min((f - lo) / (mid - lo), (hi - f) / (hi - mid)));
      if (w > 0) {
        if (start < 0) start = b;
        while (weights.length < b - start) weights.push(0);
        weights.push(w * norm);
      }
    }
    filters.push({ start: Math.max(start, 0), weights: Float64Array.from(weights) });
  }
  tables = { hann, cos, sin, filters };
  return tables;
}

/**
 * Whisper log-mel features of the last 8 seconds of `audio` (16 kHz mono),
 * as the Smart Turn model was trained on them: 80 mel bands by 800 frames,
 * row by row. Shorter audio is padded with silence at the front. Matches
 * Hugging Face's `WhisperFeatureExtractor(chunk_length=8)` with
 * `do_normalize=True` (checked against it in the tests).
 *
 * Returns null when there is nothing usable to analyse.
 */
export function whisperLogMel(audio: Float32Array): Float32Array | null {
  if (!audio || audio.length === 0) return null;
  const { hann, cos, sin, filters } = getTables();

  // Keep the end of the audio; pad the front with zeros.
  const x = new Float64Array(SMART_TURN_WINDOW_SAMPLES);
  const take = Math.min(audio.length, SMART_TURN_WINDOW_SAMPLES);
  const offset = SMART_TURN_WINDOW_SAMPLES - take;
  const source = audio.length - take;
  let sum = 0;
  for (let i = 0; i < take; i++) {
    const v = audio[source + i];
    if (!Number.isFinite(v)) return null;
    x[offset + i] = v;
    sum += v;
  }

  // Zero mean and unit variance over the whole padded window.
  const mean = sum / SMART_TURN_WINDOW_SAMPLES;
  let squares = 0;
  for (let i = 0; i < SMART_TURN_WINDOW_SAMPLES; i++) {
    const d = x[i] - mean;
    squares += d * d;
  }
  const scale = 1 / Math.sqrt(squares / SMART_TURN_WINDOW_SAMPLES + 1e-7);
  for (let i = 0; i < SMART_TURN_WINDOW_SAMPLES; i++) x[i] = (x[i] - mean) * scale;

  const out = new Float32Array(N_MELS * N_FRAMES);
  const frame = new Float64Array(N_FFT);
  const even = new Float64Array(HALF);
  const odd = new Float64Array(HALF);
  const power = new Float64Array(N_BINS);
  // Frames that only see the padding are all alike: work one out and copy it.
  let paddingColumn: Float32Array | null = null;
  let globalMax = -Infinity;

  for (let t = 0; t < N_FRAMES; t++) {
    const start = t * HOP - HALF;
    const onlyPadding = start >= 0 && start + N_FFT <= offset;
    if (onlyPadding && paddingColumn) {
      for (let m = 0; m < N_MELS; m++) out[m * N_FRAMES + t] = paddingColumn[m];
      continue;
    }

    for (let n = 0; n < N_FFT; n++) {
      let i = start + n;
      // The reference pads by reflecting the signal at both ends.
      if (i < 0) i = -i;
      else if (i >= SMART_TURN_WINDOW_SAMPLES) i = 2 * (SMART_TURN_WINDOW_SAMPLES - 1) - i;
      frame[n] = x[i] * hann[n];
    }

    // 400-point transform, folded in half using the symmetry of cos and sin.
    for (let n = 1; n < HALF; n++) {
      even[n] = frame[n] + frame[N_FFT - n];
      odd[n] = frame[n] - frame[N_FFT - n];
    }
    for (let k = 0; k < N_BINS; k++) {
      let re = frame[0] + (k & 1 ? -frame[HALF] : frame[HALF]);
      let im = 0;
      let index = 0;
      for (let n = 1; n < HALF; n++) {
        index += k;
        if (index >= N_FFT) index -= N_FFT;
        re += even[n] * cos[index];
        im += odd[n] * sin[index];
      }
      power[k] = re * re + im * im;
    }

    const column = onlyPadding ? new Float32Array(N_MELS) : null;
    for (let m = 0; m < N_MELS; m++) {
      const filter = filters[m];
      let energy = 0;
      for (let j = 0; j < filter.weights.length; j++) {
        energy += filter.weights[j] * power[filter.start + j];
      }
      const value = Math.log10(Math.max(energy, 1e-10));
      out[m * N_FRAMES + t] = value;
      if (column) column[m] = value;
      if (value > globalMax) globalMax = value;
    }
    if (column) paddingColumn = column;
  }

  const floor = globalMax - 8;
  for (let i = 0; i < out.length; i++) out[i] = (Math.max(out[i], floor) + 4) / 4;
  return out;
}

export type SmartTurnLog = (
  message: string,
  level: "info" | "warning" | "error",
) => void;

export interface SmartTurnModelOptions {
  /** Where to download the model from. Default: Hugging Face, pinned. */
  modelUrl?: string;
  onLog?: SmartTurnLog;
}

/** Result of asking the model about one stretch of audio. */
export interface SmartTurnPrediction {
  /** Probability (0 to 1) that the speaker has finished their turn. */
  probability: number;
  /** Time spent on features and inference, in milliseconds. */
  ms: number;
}

async function fetchModelBytes(url: string, log: SmartTurnLog): Promise<Uint8Array> {
  const cacheStorage = typeof caches === "undefined" ? null : caches;
  let cache: Cache | null = null;
  if (cacheStorage) {
    try {
      cache = await cacheStorage.open(CACHE_NAME);
      const hit = await cache.match(url);
      if (hit) {
        const bytes = new Uint8Array(await hit.arrayBuffer());
        if (bytes.byteLength >= MIN_MODEL_BYTES) return bytes;
      }
    } catch {
      // Cache storage can be blocked (private windows, quota). Carry on without it.
      cache = null;
    }
  }

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Smart Turn model download failed (HTTP ${response.status})`);
  }
  const forCache = cache ? response.clone() : null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength < MIN_MODEL_BYTES) {
    throw new Error(
      `Smart Turn model download returned ${bytes.byteLength} bytes, which is not the model`,
    );
  }
  if (cache && forCache) {
    try {
      await cache.put(url, forCache);
    } catch (error) {
      log(`Could not store the Smart Turn model for next time: ${error}`, "warning");
    }
  }
  return bytes;
}

/**
 * Downloads and runs the Smart Turn model. Nothing here throws to the
 * caller: a model that cannot be loaded or run answers `null`, and the
 * caller falls back to plain silence timing.
 */
export class SmartTurnModel {
  private readonly modelUrl: string;
  private readonly log: SmartTurnLog;
  private session: ort.InferenceSession | null = null;
  private loading: Promise<boolean> | null = null;
  private disposed = false;

  constructor(options: SmartTurnModelOptions = {}) {
    this.modelUrl = options.modelUrl ?? DEFAULT_SMART_TURN_MODEL_URL;
    this.log = options.onLog ?? (() => {});
  }

  public isReady(): boolean {
    return this.session !== null;
  }

  /**
   * Download (or read from the browser cache) and open the model. Safe to
   * call more than once. A failed load is tried again on the next call.
   */
  public load(): Promise<boolean> {
    if (this.session) return Promise.resolve(true);
    if (!this.loading) {
      const started = Date.now();
      this.loading = fetchModelBytes(this.modelUrl, this.log)
        .then((bytes) =>
          ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] }),
        )
        .then((session) => {
          if (this.disposed) {
            void session.release();
            return false;
          }
          this.session = session;
          this.log(
            `Smart Turn model ready (${Date.now() - started}ms)`,
            "info",
          );
          return true;
        })
        .catch((error) => {
          this.loading = null;
          this.log(
            `Smart Turn model could not be loaded, using silence timing instead: ${
              error instanceof Error ? error.message : error
            }`,
            "warning",
          );
          return false;
        });
    }
    return this.loading;
  }

  /**
   * Ask whether the speaker in `audio` (16 kHz mono, the turn so far) has
   * finished. Null when the model is not ready or the audio is unusable.
   */
  public async predict(audio: Float32Array): Promise<SmartTurnPrediction | null> {
    const session = this.session;
    if (!session) return null;
    const started = performance.now();
    try {
      const features = whisperLogMel(audio);
      if (!features) return null;
      const input = new ort.Tensor("float32", features, [1, N_MELS, N_FRAMES]);
      const outputs = await session.run({ [session.inputNames[0]]: input });
      const probability = Number(outputs[session.outputNames[0]]?.data?.[0]);
      if (!Number.isFinite(probability)) {
        this.log("Smart Turn model returned no usable answer", "warning");
        return null;
      }
      return {
        probability: Math.min(1, Math.max(0, probability)),
        ms: performance.now() - started,
      };
    } catch (error) {
      this.log(
        `Smart Turn check failed: ${error instanceof Error ? error.message : error}`,
        "warning",
      );
      return null;
    }
  }

  public dispose(): void {
    this.disposed = true;
    const session = this.session;
    this.session = null;
    this.loading = null;
    if (session) void session.release().catch(() => {});
  }
}
