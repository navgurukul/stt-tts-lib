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
 * Why voice detection could not start, or stopped by itself.
 *
 * `code` uses the speech recognition names where they apply:
 * `"not-allowed"` (microphone permission denied) and `"audio-capture"` (no
 * working microphone, or it stopped sending audio). Anything else is
 * `"vad-failed"`: the detector itself could not be loaded or started.
 */
export interface VadFailure {
  code: string;
  message: string;
}

/** The same microphone settings vad-web asks for by default. */
const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    channelCount: 1,
    echoCancellation: true,
    autoGainControl: true,
    noiseSuppression: true,
  },
};

/** How often a running detector is checked for incoming audio. */
const WATCHDOG_INTERVAL_MS = 2000;
/** No audio for this long, on two checks in a row, counts as stalled. */
const STALL_MS = 3000;
/** Tries to get audio flowing again before giving up and reporting it. */
const MAX_RECOVERIES = 2;
/** A microphone lost this often within the window is not coming back. */
const MAX_REOPENS = 3;
const REOPEN_WINDOW_MS = 30000;

const PERMISSION_ERRORS = new Set([
  "NotAllowedError",
  "SecurityError",
  "PermissionDeniedError",
]);
const MICROPHONE_ERRORS = new Set([
  "NotFoundError",
  "DevicesNotFoundError",
  "NotReadableError",
  "TrackStartError",
  "OverconstrainedError",
  "AbortError",
]);

/** Turn whatever `start()` threw into a code and a message an app can show. */
export function describeVadFailure(error: unknown): VadFailure {
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { name: unknown }).name)
      : "";
  if (PERMISSION_ERRORS.has(name)) {
    return { code: "not-allowed", message: "Microphone permission was denied." };
  }
  if (MICROPHONE_ERRORS.has(name)) {
    return { code: "audio-capture", message: "No working microphone was found." };
  }
  const detail = error instanceof Error ? error.message : String(error ?? "");
  return {
    code: "vad-failed",
    message: detail
      ? `Voice detection could not start: ${detail}`
      : "Voice detection could not start.",
  };
}

/** One vad-web detector with the microphone and audio graph it uses. */
type VadSession = {
  vad: MicVAD | null;
  stream: MediaStream | null;
  audioContext: AudioContext | null;
  /** The controller has let go of this detector; late work must stop. */
  disposed: boolean;
  /** The microphone of this detector is being brought back. */
  recovering: boolean;
};

function stopTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

/**
 * vad-web 0.0.30 `destroy()` throws before it frees its model when the
 * detector never got as far as opening the microphone. Free it here.
 */
function releaseModelQuietly(vad: MicVAD): void {
  const model = (
    vad as unknown as { model?: { release?: () => Promise<void> | void } }
  ).model;
  try {
    void Promise.resolve(model?.release?.()).catch(() => {});
  } catch {
    // ignore
  }
}

/**
 * Neural mic VAD (@ricky0123/vad-web). Framework-agnostic; used by STS when
 * `enableVAD` is true to gate Web Speech start/stop on real human speech.
 *
 * `start()`, `stop()` and `destroy()` may be called in any order and at any
 * moment, including while the browser is still asking for the microphone:
 * the last call wins, and the microphone is never left open after `stop()`.
 */
export class VADController {
  private session: VadSession | null = null;
  private sessionReady: Promise<VadSession> | null = null;
  /** The start in flight, shared by every `start()` call made meanwhile. */
  private starting: Promise<void> | null = null;
  /** A pause in flight; a new start waits for it. */
  private pausing: Promise<void> | null = null;
  /** What the caller last asked for. */
  private wantRunning = false;
  private running = false;
  /** Bumped by `destroy()` so that work started before it can tell. */
  private epoch = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  /** Last time audio arrived, or the detector was (re)started or hidden. */
  private lastAliveAt = 0;
  private framesSinceRecovery = false;
  private staleChecks = 0;
  private recoveries = 0;
  private lastCheckAt = 0;
  /** When the microphone was last reopened after going away. */
  private reopenedAt: number[] = [];
  /** The last second of microphone frames: when, how loud, speech or not. */
  private recentFrames: Array<{ at: number; ms: number; rms: number; speech: boolean }> = [];
  private voiceStartListeners = new Set<() => void>();
  private voiceStopListeners = new Set<() => void>();
  private voiceMisfireListeners = new Set<() => void>();
  private turnCheckListeners = new Set<(event: TurnCheckEvent) => void>();
  private turnModel: SmartTurnModel | null = null;
  private turnDetector: TurnEndDetector | null = null;
  private transcriptProbe: (() => number | null) | null = null;
  private soundStartListeners = new Set<() => void>();
  private errorListeners = new Set<(failure: VadFailure) => void>();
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
    live: () => boolean,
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
        // A detector that was replaced or shut down reports nothing more.
        onTurnStart: () => {
          if (live()) this.emitVoiceStart();
        },
        // After an early end the VAD is still inside its stretch of speech
        // and reports neither of these for a new sound.
        onSoundStart: () => {
          if (live()) this.emitSoundStart();
        },
        onMisfire: () => {
          if (live()) this.emitVoiceMisfire();
        },
        onTurnEnd: () => {
          if (live()) this.emitVoiceStop();
        },
        onEvent: (event) => {
          if (live()) this.emitTurnCheck(event);
        },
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

  private buildVadOptions(session: VadSession): RealTimeVADOptions {
    const defaults = getDefaultRealTimeVADOptions("v5");
    const baseAssetPath = this.options?.assetPaths?.baseAssetPath ?? "/vad/";
    const onnxWASMBasePath = this.getOnnxWasmBasePath();
    const live = () => !session.disposed && this.session === session;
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
          live,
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
      // The controller opens and closes the microphone itself, so that it
      // can always release it and can notice when it goes away.
      getStream: () => this.openStream(session),
      resumeStream: () => this.openStream(session),
      pauseStream: async (stream) => this.closeStream(session, stream),
      onFrameProcessed: (probabilities, frame) => {
        if (!live()) return;
        this.lastAliveAt = Date.now();
        this.framesSinceRecovery = true;
        smart?.detector.frame(probabilities.isSpeech, frame);
        this.noteFrame(
          frame,
          (probabilities?.isSpeech ?? 0) >= (positiveSpeechThreshold ?? 0.3),
        );
      },
      onSpeechStart: () => {
        // Early hint only — STT gating uses onSpeechRealStart (validated speech).
        if (live()) this.emitSoundStart();
      },
      onSpeechRealStart: () => {
        if (!live()) return;
        if (smart) smart.detector.segmentRealStart();
        else this.emitVoiceStart();
      },
      onSpeechEnd: () => {
        if (!live()) return;
        if (smart) smart.detector.segmentEnd();
        else this.emitVoiceStop();
      },
      // A misfire can only happen before real speech, when no turn is open.
      onVADMisfire: () => {
        if (live()) this.emitVoiceMisfire();
      },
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
    await this.getOrCreateSession();
  }

  private getOrCreateSession(): Promise<VadSession> {
    if (this.session && this.sessionReady) return this.sessionReady;
    const session: VadSession = {
      vad: null,
      stream: null,
      audioContext: null,
      disposed: false,
      recovering: false,
    };
    this.configureOrt();
    const ready = MicVAD.new(this.buildVadOptions(session)).then(
      (vad) => {
        session.vad = vad;
        // destroy() was called while the model was loading.
        if (session.disposed) {
          this.releaseDetector(session);
          return session;
        }
        // The turn model is about 8.7 MB on first use. Do not hold
        // start-up for it: until it is ready, turns end on plain silence
        // timing. It loads after the VAD so ONNX Runtime is set up once.
        void this.turnModel?.load();
        return session;
      },
      (error) => {
        if (this.session === session) {
          this.session = null;
          this.sessionReady = null;
        }
        throw error;
      },
    );
    this.session = session;
    this.sessionReady = ready;
    return ready;
  }

  private async openStream(session: VadSession): Promise<MediaStream> {
    const stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
    if (session.disposed) {
      stopTracks(stream);
      throw new Error(
        "Voice detection was shut down while the microphone was opening.",
      );
    }
    if (session.stream && session.stream !== stream) stopTracks(session.stream);
    session.stream = stream;
    for (const track of stream.getAudioTracks()) {
      track.addEventListener(
        "ended",
        () => this.handleTrackEnded(session, stream),
        { once: true },
      );
    }
    this.ensureAudioContext(session);
    return stream;
  }

  private closeStream(session: VadSession, stream: MediaStream): void {
    stopTracks(stream);
    if (session.stream === stream) session.stream = null;
  }

  /**
   * Give vad-web an audio context the controller owns, so that it can be
   * woken when the browser suspends it and closed when the detector goes.
   * Created where vad-web would create its own: after the microphone opens.
   */
  private ensureAudioContext(session: VadSession): void {
    if (session.audioContext || !session.vad) return;
    const Ctor =
      typeof window === "undefined"
        ? undefined
        : (window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext);
    if (!Ctor) return; // vad-web makes its own
    try {
      const context = new Ctor();
      context.addEventListener("statechange", () => {
        if (session.disposed || this.session !== session || !this.running) {
          return;
        }
        this.wakeAudioContext(session);
      });
      session.audioContext = context;
      session.vad.options.audioContext = context;
    } catch (error) {
      logger.warn("[VAD] Could not create an audio context:", error);
    }
  }

  /** Returns true when the context was not running and was asked to resume. */
  private wakeAudioContext(session: VadSession): boolean {
    const context = session.audioContext;
    if (!context || context.state === "running" || context.state === "closed") {
      return false;
    }
    // Not awaited: without a user gesture this may stay pending for ever.
    void context.resume().catch(() => {});
    return true;
  }

  /**
   * Start listening. Resolves once the microphone is open, or straight away
   * if `stop()` or `destroy()` was called meanwhile (check `isActive()`).
   * Rejects when the detector or the microphone could not be started; the
   * next call starts afresh.
   */
  public start(): Promise<void> {
    this.wantRunning = true;
    if (!this.starting) {
      const run: Promise<void> = this.runStart().finally(() => {
        if (this.starting === run) this.starting = null;
      });
      this.starting = run;
    }
    return this.starting;
  }

  private async runStart(): Promise<void> {
    const epoch = this.epoch;
    let session: VadSession;
    try {
      session = await this.getOrCreateSession();
    } catch (error) {
      if (epoch === this.epoch) this.wantRunning = false;
      throw error;
    }
    const vad = session.vad;
    if (session.disposed || !vad) return; // destroyed while loading
    // If the turn model could not be downloaded earlier, try again now.
    void this.turnModel?.load();
    if (!this.wantRunning) {
      // Stopped while loading, or straight after a start on a detector that
      // was already listening: stop() left the pausing to this start.
      await this.pauseDetector(session);
      return;
    }
    // vad-web's pause finishes a moment after it is called; starting before
    // that would leave the detector ignoring every frame.
    if (this.pausing) await this.pausing;
    if (!vad.listening) {
      try {
        await vad.start();
      } catch (error) {
        if (session.disposed) return; // destroyed while the prompt was open
        const stopped = !this.wantRunning;
        this.wantRunning = false;
        this.abandon(session);
        // Nobody is waiting for a microphone they already gave up on.
        if (stopped) return;
        throw error;
      }
      if (session.disposed) return;
      if (!vad.listening) {
        // vad-web only logs when it is in a state it cannot start from.
        this.wantRunning = false;
        this.abandon(session);
        throw new Error("The detector did not start.");
      }
    }
    if (!this.wantRunning) {
      // stop() arrived while the microphone was opening.
      await this.pauseDetector(session);
      return;
    }
    this.running = true;
    this.lastAliveAt = Date.now();
    this.framesSinceRecovery = false;
    this.staleChecks = 0;
    this.recoveries = 0;
    this.reopenedAt = [];
    this.wakeAudioContext(session);
    this.startWatchdog();
  }

  private pauseDetector(session: VadSession): Promise<void> {
    const vad = session.vad;
    if (!vad || !vad.listening) return this.pausing ?? Promise.resolve();
    const pausing: Promise<void> = Promise.resolve()
      .then(() => vad.pause())
      .catch((error) => {
        logger.warn("[VAD] Could not pause cleanly:", error);
      })
      .then(() => {
        // Whatever happened above, the microphone must not stay open.
        if (!vad.listening) {
          stopTracks(session.stream);
          session.stream = null;
        }
        if (this.pausing === pausing) this.pausing = null;
      });
    this.pausing = pausing;
    return pausing;
  }

  private noteFrame(frame: Float32Array | undefined, speech: boolean): void {
    if (!frame || frame.length === 0) return;
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const at = Date.now();
    this.recentFrames.push({
      at,
      ms: frame.length / 16, // frames are 16 kHz
      rms: Math.sqrt(sum / frame.length),
      speech,
    });
    while (this.recentFrames.length > 0 && this.recentFrames[0].at < at - 1000) {
      this.recentFrames.shift();
    }
  }

  /**
   * How loud the microphone has been over the last `windowMs` (RMS, full
   * scale 1). `null` when no frames arrived in that time: the microphone
   * is not open, or has stalled. That is not the same as silence.
   */
  public getInputLevel(windowMs = 100): number | null {
    const since = Date.now() - windowMs;
    let sum = 0;
    let count = 0;
    for (const frame of this.recentFrames) {
      if (frame.at < since) continue;
      sum += frame.rms * frame.rms;
      count += 1;
    }
    return count === 0 ? null : Math.sqrt(sum / count);
  }

  /**
   * The audio track of the microphone stream the detector is listening to
   * (echo cancellation, noise suppression and gain control on), or null
   * while the microphone is closed. The caller must not stop it: clone it
   * to keep audio beyond the detector's own use.
   */
  public getAudioTrack(): MediaStreamTrack | null {
    const track = this.session?.stream?.getAudioTracks()[0];
    return track && track.readyState === "live" ? track : null;
  }

  /** Milliseconds of speech the detector has heard since `time` (at most the last second). */
  public getSpeechMsSince(time: number): number {
    let total = 0;
    for (const frame of this.recentFrames) {
      if (frame.at >= time && frame.speech) total += frame.ms;
    }
    return total;
  }

  public stop(): void {
    // Whatever turn was open is abandoned; nothing is reported for it.
    this.turnDetector?.reset();
    this.wantRunning = false;
    this.running = false;
    this.recentFrames = [];
    this.stopWatchdog();
    // A start or a recovery in flight pauses itself once the microphone is
    // open. Pausing here would race with it and could leave the mic on.
    if (this.starting || this.session?.recovering) return;
    if (this.session) void this.pauseDetector(this.session);
  }

  public destroy(): void {
    this.epoch += 1;
    this.wantRunning = false;
    this.running = false;
    this.stopWatchdog();
    this.starting = null;
    const session = this.session;
    this.session = null;
    this.sessionReady = null;
    if (session) this.releaseDetector(session);
    this.turnDetector?.reset();
    this.turnDetector = null;
    this.turnModel?.dispose();
    this.turnModel = null;
    this.transcriptProbe = null;
    this.voiceStartListeners.clear();
    this.voiceStopListeners.clear();
    this.voiceMisfireListeners.clear();
    this.turnCheckListeners.clear();
    this.soundStartListeners.clear();
    this.errorListeners.clear();
  }

  /** Drop a detector that failed to start, so the next start builds a new one. */
  private abandon(session: VadSession): void {
    if (this.session === session) {
      this.session = null;
      this.sessionReady = null;
    }
    this.releaseDetector(session);
  }

  /** Free the microphone, the model and the audio context of one detector. */
  private releaseDetector(session: VadSession): void {
    session.disposed = true;
    stopTracks(session.stream);
    session.stream = null;
    const vad = session.vad;
    const context = session.audioContext;
    session.audioContext = null;
    const closeContext = () => {
      if (context && context.state !== "closed") {
        void context.close().catch(() => {});
      }
    };
    if (!vad) {
      // Still loading: released when the load finishes.
      closeContext();
      return;
    }
    session.vad = null;
    void Promise.resolve()
      .then(() => vad.destroy())
      .catch(() => releaseModelQuietly(vad))
      .then(closeContext);
  }

  public isActive(): boolean {
    return this.running && this.session?.vad?.listening === true;
  }

  private handleTrackEnded(session: VadSession, stream: MediaStream): void {
    if (session.disposed || this.session !== session) return;
    if (session.stream !== stream || !this.running) return;
    const now = Date.now();
    this.reopenedAt = this.reopenedAt.filter(
      (at) => now - at < REOPEN_WINDOW_MS,
    );
    if (this.reopenedAt.length >= MAX_REOPENS) {
      // Something keeps taking it. Reopening for ever would fight it.
      this.fail(session, {
        code: "audio-capture",
        message: "The microphone keeps going away.",
      });
      return;
    }
    this.reopenedAt.push(now);
    logger.warn(
      "[VAD] The microphone went away (unplugged, or taken by another app) — opening it again",
    );
    void this.recover(session, true);
  }

  /**
   * Get audio flowing again: wake the audio context, or failing that open
   * the microphone afresh (which picks up a newly plugged-in device).
   */
  private async recover(session: VadSession, reopen: boolean): Promise<void> {
    const vad = session.vad;
    if (session.recovering || !vad) return;
    session.recovering = true;
    try {
      const woke = this.wakeAudioContext(session);
      if (woke && !reopen) return;
      await this.pauseDetector(session);
      if (session.disposed || !this.wantRunning) return;
      await vad.start();
      if (session.disposed) return;
      if (!this.wantRunning) {
        await this.pauseDetector(session);
        return;
      }
    } catch (error) {
      // After stop() there is nobody to tell; the finally below cleans up.
      if (this.wantRunning) {
        this.fail(session, {
          code:
            describeVadFailure(error).code === "not-allowed"
              ? "not-allowed"
              : "audio-capture",
          message: "The microphone stopped and could not be opened again.",
        });
      }
    } finally {
      session.recovering = false;
      this.lastAliveAt = Date.now();
      this.framesSinceRecovery = false;
      // stop() during the recovery left the pausing to it.
      if (!this.wantRunning && !session.disposed) {
        void this.pauseDetector(session);
      }
    }
  }

  /**
   * Stop listening and tell the app why. The detector is thrown away, so
   * that the next start does not inherit whatever broke.
   */
  private fail(session: VadSession, failure: VadFailure): void {
    if (session.disposed || this.session !== session) return;
    this.wantRunning = false;
    this.running = false;
    this.stopWatchdog();
    this.abandon(session);
    // A turn that was open cannot end any more: the app is told below.
    this.turnDetector?.reset();
    logger.error(`[VAD] ${failure.message}`);
    for (const listener of this.errorListeners) {
      try {
        listener(failure);
      } catch (error) {
        logger.error("Error in VAD error listener:", error);
      }
    }
  }

  private startWatchdog(): void {
    if (this.watchdog !== null) return;
    this.lastCheckAt = Date.now();
    this.watchdog = setInterval(
      () => this.checkAudioFlow(),
      WATCHDOG_INTERVAL_MS,
    );
  }

  private stopWatchdog(): void {
    if (this.watchdog === null) return;
    clearInterval(this.watchdog);
    this.watchdog = null;
  }

  /**
   * A running detector processes a frame every 32 ms, silence included. If
   * none arrive, the audio context or the audio pipeline has stopped
   * without telling anyone. (A muted microphone still delivers frames, so
   * it is not seen here; a lost one is reported by its track instead.)
   */
  private checkAudioFlow(): void {
    const session = this.session;
    const now = Date.now();
    const sinceLastCheck = now - this.lastCheckAt;
    this.lastCheckAt = now;
    if (!this.running || !session || session.recovering) return;
    if (sinceLastCheck > WATCHDOG_INTERVAL_MS * 1.5) {
      // The page itself was held up (heavy work, a sleeping laptop). The
      // audio was held up with it; judge from now.
      this.lastAliveAt = now;
      this.staleChecks = 0;
      return;
    }
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      // Browsers may hold audio back for a hidden page. Judge once it is back.
      this.lastAliveAt = now;
      this.staleChecks = 0;
      return;
    }
    if (now - this.lastAliveAt < STALL_MS) {
      this.staleChecks = 0;
      if (this.framesSinceRecovery) this.recoveries = 0;
      return;
    }
    this.staleChecks += 1;
    // Twice in a row: a busy page can delay audio past one check.
    if (this.staleChecks < 2) return;
    this.staleChecks = 0;
    if (this.recoveries >= MAX_RECOVERIES) {
      this.fail(session, {
        code: "audio-capture",
        message: "No audio is arriving from the microphone.",
      });
      return;
    }
    this.recoveries += 1;
    logger.warn(
      `[VAD] No audio from the microphone — trying to get it back (${this.recoveries}/${MAX_RECOVERIES})`,
    );
    // The first try only wakes a suspended audio context, if that is the
    // cause. Otherwise, and on the second try, the microphone is reopened.
    void this.recover(session, this.recoveries > 1);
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
   * The first frame that sounds like speech, before it is known whether
   * the sound will last long enough to count. It is followed by exactly
   * one of: a voice start and then a voice stop, or a misfire.
   */
  public onSoundStart(listener: () => void): () => void {
    this.soundStartListeners.add(listener);
    return () => this.soundStartListeners.delete(listener);
  }

  /**
   * Listening stopped by itself: the microphone went away or stopped
   * sending audio, and could not be brought back. Failures of `start()`
   * are reported by its rejection instead.
   */
  public onError(listener: (failure: VadFailure) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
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

  private emitSoundStart(): void {
    for (const listener of this.soundStartListeners) {
      try {
        listener();
      } catch (error) {
        logger.error("Error in sound start listener:", error);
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
