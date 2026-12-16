/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import { logger } from "../internal/logger.js";
import {
  MicVAD,
  getDefaultRealTimeVADOptions,
  type RealTimeVADOptions,
} from "@ricky0123/vad-web";
import * as ort from "onnxruntime-web/wasm";
import { SmartTurnModel } from "./smart-turn.js";
import { TurnEndDetector, type TurnCheckEvent } from "./turn-end-detector.js";

export type { TurnCheckEvent } from "./turn-end-detector.js";

/** Settings for `endOfTurn: "smart"`. */
export type SmartTurnOptions = {
  /**
   * Where to download the Smart Turn model (about 8.7 MB, once; it is then
   * kept in the browser). Default: Hugging Face. Point this at your own
   * server to self-host it.
   */
  modelUrl?: string;
  /** The turn ends when the model is at least this sure (0 to 1). Default 0.5. */
  threshold?: number;
  /**
   * Silence, in ms, after which the model is asked. Default 200, which is
   * what the model was built for: with more silence in what it hears, it
   * leans towards "finished".
   */
  pauseMs?: number;
  /**
   * Longest silence, in ms, before the turn ends even though the model said
   * the speaker had not finished. Default 3000.
   */
  maxWaitMs?: number;
};

export type VadAssetPaths = {
  /** Directory containing vad worklet/assets (trailing slash recommended). */
  baseAssetPath?: string;
  /** ONNX runtime WASM path prefix (trailing slash recommended). */
  onnxWASMBasePath?: string;
};

export type VADControllerOptions = {
  minSpeechMs?: number;
  minSilenceMs?: number;
  positiveSpeechThreshold?: number;
  negativeSpeechThreshold?: number;
  assetPaths?: VadAssetPaths;
  /**
   * How the end of the user's turn is decided. Default `"silence"`: after
   * `minSilenceMs` without speech. `"smart"` (experimental): at each short
   * pause a small on-device model judges whether the speaker sounds
   * finished. If so the turn ends at once; if not, the library keeps
   * listening for up to `smartTurn.maxWaitMs`. When the model cannot be
   * loaded, `"smart"` behaves like `"silence"`.
   */
  endOfTurn?: "silence" | "smart";
  smartTurn?: SmartTurnOptions;
};

const DEFAULT_MIN_SPEECH_MS = 400;
const DEFAULT_MIN_SILENCE_MS = 1200;
const DEFAULT_SMART_PAUSE_MS = 200;
const DEFAULT_SMART_MAX_WAIT_MS = 3000;
/** Length of one frame of the v5 VAD model (512 samples at 16 kHz). */
const VAD_FRAME_MS = 32;
/** The VAD's window must outlast the pause, the check and its confirmation. */
const SMART_MIN_WAIT_AFTER_PAUSE_MS = 1000;

/** A usable number of milliseconds, or the default. */
function msOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

/** With no recogniser to wait for, the transcript counts as long settled. */
const TRANSCRIPT_NOT_WATCHED = Number.POSITIVE_INFINITY;

/**
 * Neural mic VAD (@ricky0123/vad-web). Framework-agnostic; used by STS when
 * `enableVAD` is true to gate Web Speech start/stop on real human speech.
 */
export class VADController {
  private vad: MicVAD | null = null;
  private vadInit: Promise<MicVAD> | null = null;
  private voiceStartListeners = new Set<() => void>();
  private voiceStopListeners = new Set<() => void>();
  private voiceMisfireListeners = new Set<() => void>();
  private turnCheckListeners = new Set<(event: TurnCheckEvent) => void>();
  private turnModel: SmartTurnModel | null = null;
  private turnDetector: TurnEndDetector | null = null;
  private transcriptProbe: (() => number | null) | null = null;
  private running = false;
  private readonly options?: VADControllerOptions;

  constructor(options?: VADControllerOptions) {
    this.options = options;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      throw new Error("Microphone access is not available.");
    }
  }

  private getOnnxWasmBasePath(): string {
    return this.options?.assetPaths?.onnxWASMBasePath ?? "/ort/";
  }

  private configureOrt(): void {
    const wasmPaths = this.getOnnxWasmBasePath();
    ort.env.wasm.wasmPaths = wasmPaths;
    // Safer under COEP / dev servers; avoids threaded WASM import hangs.
    ort.env.wasm.numThreads = 1;
    ort.env.logLevel = "warning";
  }

  private usesSmartTurn(): boolean {
    return this.options?.endOfTurn === "smart";
  }

  /**
   * Build the model and the detector for `endOfTurn: "smart"`. The VAD keeps
   * a long silence window as the backstop; the detector ends turns earlier.
   */
  private createTurnDetector(
    minSpeechMs: number,
    minSilenceMs: number,
    positiveSpeechThreshold: number,
    negativeSpeechThreshold: number,
  ): { detector: TurnEndDetector; maxWaitMs: number } {
    const smart = this.options?.smartTurn ?? {};
    const pauseMs = Math.max(
      VAD_FRAME_MS,
      msOr(smart.pauseMs, DEFAULT_SMART_PAUSE_MS),
    );
    // Shorter than this and the VAD would close the turn before the model
    // has been asked and its answer confirmed.
    const maxWaitMs = Math.max(
      pauseMs + SMART_MIN_WAIT_AFTER_PAUSE_MS,
      msOr(smart.maxWaitMs, DEFAULT_SMART_MAX_WAIT_MS),
    );
    const rawThreshold = smart.threshold ?? 0.5;
    const threshold = Number.isFinite(rawThreshold)
      ? Math.min(1, Math.max(0, rawThreshold))
      : 0.5;

    // Set-up can run again after a failed VAD load: drop the earlier model.
    this.turnModel?.dispose();
    const model = new SmartTurnModel({
      modelUrl: smart.modelUrl,
      onLog: (message, level) => {
        if (level === "info") logger.info(`[SmartTurn] ${message}`);
        else logger.warn(`[SmartTurn] ${message}`);
      },
    });
    this.turnModel = model;

    const detector = new TurnEndDetector(
      {
        check: (audio) => model.predict(audio),
        transcriptQuietMs: () =>
          this.transcriptProbe ? this.transcriptProbe() : TRANSCRIPT_NOT_WATCHED,
        now: () => Date.now(),
        onTurnStart: () => this.emitVoiceStart(),
        onTurnEnd: () => this.emitVoiceStop(),
        onEvent: (event) => this.emitTurnCheck(event),
      },
      {
        pauseMs,
        // Without the model, end the turn as "silence" mode would, but never
        // later than the VAD's own window.
        fallbackSilenceMs: Math.min(minSilenceMs, maxWaitMs),
        threshold,
        minSpeechMs,
        positiveSpeechThreshold,
        negativeSpeechThreshold,
        frameMs: VAD_FRAME_MS,
      },
    );
    this.turnDetector = detector;
    return { detector, maxWaitMs };
  }

  private buildVadOptions(): RealTimeVADOptions {
    const defaults = getDefaultRealTimeVADOptions("v5");
    const baseAssetPath = this.options?.assetPaths?.baseAssetPath ?? "/vad/";
    const onnxWASMBasePath = this.getOnnxWasmBasePath();
    const minSpeechMs = this.options?.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS;
    const minSilenceMs = this.options?.minSilenceMs ?? DEFAULT_MIN_SILENCE_MS;
    const positiveSpeechThreshold =
      this.options?.positiveSpeechThreshold ?? defaults.positiveSpeechThreshold;
    const negativeSpeechThreshold =
      this.options?.negativeSpeechThreshold ?? defaults.negativeSpeechThreshold;

    const smart = this.usesSmartTurn()
      ? this.createTurnDetector(
          minSpeechMs,
          minSilenceMs,
          positiveSpeechThreshold,
          negativeSpeechThreshold,
        )
      : null;

    return {
      ...defaults,
      model: "v5",
      minSpeechMs,
      redemptionMs: smart ? smart.maxWaitMs : minSilenceMs,
      positiveSpeechThreshold,
      negativeSpeechThreshold,
      startOnLoad: false,
      processorType: "ScriptProcessor",
      onSpeechStart: () => {
        // Early hint only — STT gating uses onSpeechRealStart (validated speech).
      },
      onSpeechRealStart: smart
        ? () => smart.detector.segmentRealStart()
        : () => this.emitVoiceStart(),
      onSpeechEnd: smart
        ? () => smart.detector.segmentEnd()
        : () => this.emitVoiceStop(),
      // A misfire can only happen before real speech, when no turn is open.
      onVADMisfire: () => this.emitVoiceMisfire(),
      ...(smart
        ? {
            onFrameProcessed: (
              probabilities: { isSpeech: number },
              frame: Float32Array,
            ) => smart.detector.frame(probabilities.isSpeech, frame),
          }
        : {}),
      baseAssetPath,
      onnxWASMBasePath,
      ortConfig: (ortInstance) => {
        try {
          ortInstance.env.logLevel = "warning";
          ortInstance.env.wasm.numThreads = 1;
        } catch {
          // ignore
        }
      },
    };
  }

  /**
   * Load ONNX model + ORT WASM (no microphone yet). Call during STS init.
   */
  public async prepare(): Promise<void> {
    await this.getOrCreateVad();
  }

  private async getOrCreateVad(): Promise<MicVAD> {
    if (this.vad) return this.vad;
    if (!this.vadInit) {
      this.configureOrt();
      this.vadInit = MicVAD.new(this.buildVadOptions())
        .then((vad) => {
          this.vad = vad;
          // The turn model is about 8.7 MB on first use. Do not hold
          // start-up for it: until it is ready, turns end on plain silence
          // timing. It loads after the VAD so ONNX Runtime is set up once.
          void this.turnModel?.load();
          return vad;
        })
        .catch((error) => {
          this.vadInit = null;
          throw error;
        });
    }
    return this.vadInit;
  }

  public async start(): Promise<void> {
    const vad = await this.getOrCreateVad();
    // If the model could not be downloaded earlier, try again now.
    void this.turnModel?.load();
    if (vad.listening) {
      this.running = true;
      return;
    }
    await vad.start();
    this.running = true;
  }

  public stop(): void {
    // Whatever turn was open is abandoned; nothing is reported for it.
    this.turnDetector?.reset();
    if (!this.running || !this.vad) return;
    try {
      void this.vad.pause();
      this.running = false;
    } catch {
      this.running = false;
    }
  }

  public destroy(): void {
    this.stop();
    if (this.vad) {
      try {
        void this.vad.destroy();
      } catch {
        // ignore
      }
      this.vad = null;
    }
    this.vadInit = null;
    this.turnDetector?.reset();
    this.turnDetector = null;
    this.turnModel?.dispose();
    this.turnModel = null;
    this.transcriptProbe = null;
    this.voiceStartListeners.clear();
    this.voiceStopListeners.clear();
    this.voiceMisfireListeners.clear();
    this.turnCheckListeners.clear();
  }

  public isActive(): boolean {
    return this.running && this.vad !== null && this.vad.listening;
  }

  public onVoiceStart(listener: () => void): () => void {
    this.voiceStartListeners.add(listener);
    return () => this.voiceStartListeners.delete(listener);
  }

  public onVoiceStop(listener: () => void): () => void {
    this.voiceStopListeners.add(listener);
    return () => this.voiceStopListeners.delete(listener);
  }

  public onVoiceMisfire(listener: () => void): () => void {
    this.voiceMisfireListeners.add(listener);
    return () => this.voiceMisfireListeners.delete(listener);
  }

  /**
   * `endOfTurn: "smart"` only. Reports each time the model is asked and each
   * time a turn is ended, with the reason and timings.
   */
  public onTurnCheck(listener: (event: TurnCheckEvent) => void): () => void {
    this.turnCheckListeners.add(listener);
    return () => this.turnCheckListeners.delete(listener);
  }

  /**
   * `endOfTurn: "smart"` only. Tell the controller how long speech
   * recognition has been quiet (ms since its last result for this turn, or
   * null if it has returned nothing yet), so a turn is not ended while the
   * last words are still arriving. Pass null to stop waiting for it.
   */
  public setTranscriptProbe(probe: (() => number | null) | null): void {
    this.transcriptProbe = probe;
  }

  private emitTurnCheck(event: TurnCheckEvent): void {
    for (const listener of this.turnCheckListeners) {
      try {
        listener(event);
      } catch (error) {
        logger.error("Error in turn check listener:", error);
      }
    }
  }

  private emitVoiceStart(): void {
    for (const listener of this.voiceStartListeners) {
      try {
        listener();
      } catch (error) {
        logger.error("Error in voice start listener:", error);
      }
    }
  }

  private emitVoiceStop(): void {
    for (const listener of this.voiceStopListeners) {
      try {
        listener();
      } catch (error) {
        logger.error("Error in voice stop listener:", error);
      }
    }
  }

  private emitVoiceMisfire(): void {
    for (const listener of this.voiceMisfireListeners) {
      try {
        listener();
      } catch (error) {
        logger.error("Error in voice misfire listener:", error);
      }
    }
  }
}

/** Alias matching common consumer naming. */
export { VADController as VoiceActivityDetector };
