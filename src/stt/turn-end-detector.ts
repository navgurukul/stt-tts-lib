/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import { SMART_TURN_SAMPLE_RATE, SMART_TURN_WINDOW_SAMPLES } from "./smart-turn.js";

/**
 * What the end-of-turn detector did. `check`: the model was asked at a
 * pause. `end`: the user's turn was ended, and why.
 */
export type TurnCheckEvent =
  | {
      type: "check";
      /** Probability (0 to 1) that the speaker has finished; null if the model could not answer. */
      probability: number | null;
      /** The model's answer was at or above the threshold. */
      complete: boolean;
      /** Time the check took (features and inference), in milliseconds. */
      checkMs: number;
      /** How much of the turn the model heard, in milliseconds (8000 at most). */
      audioMs: number;
    }
  | {
      type: "end";
      /**
       * `model`: the model said the speaker had finished.
       * `timeout`: the speaker stayed silent for `maxWaitMs`.
       * `fallback`: the model was not available, so plain silence timing was used.
       */
      reason: "model" | "timeout" | "fallback";
      /** Silence between the last speech and the end of the turn, in milliseconds. */
      silenceMs: number;
    };

export interface TurnEndDetectorOptions {
  /** Silence that counts as a pause worth asking the model about. */
  pauseMs: number;
  /** Silence that ends the turn when the model cannot answer. */
  fallbackSilenceMs: number;
  /** The turn is complete at or above this probability. */
  threshold: number;
  /** Speech needed to open a new turn (same meaning as the VAD's). */
  minSpeechMs: number;
  /** A frame at or above this is speech. */
  positiveSpeechThreshold: number;
  /** A frame below this is silence. */
  negativeSpeechThreshold: number;
  /** Length of one VAD frame. */
  frameMs: number;
}

export interface TurnEndDetectorDeps {
  /** Ask the model about the turn so far. Null when it cannot answer. */
  check: (audio: Float32Array) => Promise<{ probability: number; ms: number } | null>;
  /**
   * Milliseconds since speech recognition last returned text for this turn,
   * or null if it has returned nothing yet. Leave out when there is no
   * recogniser to wait for.
   */
  transcriptQuietMs?: () => number | null;
  now: () => number;
  onTurnStart: () => void;
  onTurnEnd: () => void;
  /**
   * After an early end the VAD is still inside its stretch of speech and
   * does not report a new sound. This does: a sound has begun...
   */
  onSoundStart?: () => void;
  /** ...and it was too short to open a turn. */
  onMisfire?: () => void;
  onEvent?: (event: TurnCheckEvent) => void;
}

/**
 * After the model says "finished", wait for this many frames without speech
 * on top of the frames that built up while the model was running.
 */
const CONFIRM_FRAMES = 3;
/** ...and for speech recognition to have been quiet this long, */
const TRANSCRIPT_QUIET_MS = 350;
/** ...but never longer than this after the model's answer. */
const SETTLE_CAP_MS = 900;
/**
 * Frames that built up during a check arrive within a few milliseconds. If
 * this long has passed since the answer, they have all arrived (or the
 * browser dropped them), so stop waiting for their number.
 */
const BACKLOG_WAIT_MS = 300;
/** A pause this long between noises starts the count towards a new turn again. */
const MIN_NOISE_RESET_MS = 500;
/** Audio kept from before the moment a turn is recognised as started. */
const PRE_TURN_MS = 300;

type State = "idle" | "talking" | "settling" | "closed";

/**
 * Decides when the user's turn has ended, using the Smart Turn model.
 *
 * It is driven entirely by the VAD: every audio frame with its speech
 * probability, plus the VAD's own segment start and end. The VAD is set up
 * with a long silence window, so its segment end is the backstop
 * ("timeout"); this class ends the turn earlier when the model says the
 * speaker has finished.
 *
 *   idle      -- VAD says real speech -->                talking   (turn starts)
 *   talking   -- pause, model says finished -->          settling
 *   talking   -- pause, model unavailable, long silence --> closed (turn ends, "fallback")
 *   settling  -- speech again -->                        talking
 *   settling  -- a few quiet frames and recogniser quiet --> closed (turn ends, "model")
 *   closed    -- enough new speech -->                   talking   (turn starts)
 *   talking / settling -- VAD segment ends -->           idle      (turn ends, "timeout")
 *   closed    -- VAD segment ends -->                    idle
 *
 * A turn is only ever ended from a frame or a VAD event, never from the
 * model's answer directly. The model runs on the main thread and audio is
 * not processed while it does; the frames from that time arrive afterwards.
 * Waiting for them, and a few more, means speech that resumed during a
 * check is seen before the turn is ended.
 */
export class TurnEndDetector {
  private state: State = "idle";
  private readonly ring = new Float32Array(SMART_TURN_WINDOW_SAMPLES);
  /** Samples written since the start; the ring holds the latest of them. */
  private written = 0;
  /** Position (in samples written) where the current turn's audio starts. */
  private turnStart = 0;
  private silenceMs = 0;
  /** The model has already been asked about the current pause. */
  private pauseChecked = false;
  /** The model could not answer at the current pause. */
  private pauseUnanswered = false;
  /** Bumped whenever a running check must be ignored. */
  private generation = 0;
  private settleStartedAt = 0;
  private settleFrames = 0;
  private settleFramesNeeded = CONFIRM_FRAMES;
  /** Frames received since the running check was started. */
  private framesSinceCheck = 0;
  /** Speech heard since the turn was ended early, towards opening the next. */
  private closedSpeechMs = 0;
  private closedSpeechStart = 0;
  private closedQuietMs = 0;

  constructor(
    private readonly deps: TurnEndDetectorDeps,
    private readonly options: TurnEndDetectorOptions,
  ) {}

  /** The VAD has confirmed real speech at the start of a segment. */
  public segmentRealStart(): void {
    if (this.state !== "idle") return;
    const backdate = this.options.minSpeechMs + PRE_TURN_MS;
    this.openTurn(this.written - this.samples(backdate));
  }

  /** The VAD's segment ended: the speaker was silent for its whole window. */
  public segmentEnd(): void {
    const turnOpen = this.state === "talking" || this.state === "settling";
    const silenceMs = this.silenceMs;
    if (this.state === "closed") this.dropClosedSound();
    this.toIdle();
    if (turnOpen) this.endTurn("timeout", silenceMs);
  }

  /** One VAD frame: its speech probability and its samples (16 kHz). */
  public frame(speechProbability: number, samples: Float32Array): void {
    this.append(samples);
    this.framesSinceCheck++;
    const { frameMs, positiveSpeechThreshold, negativeSpeechThreshold } = this.options;
    const isSpeech = speechProbability >= positiveSpeechThreshold;
    const isSilence = speechProbability < negativeSpeechThreshold;

    if (this.state === "closed") {
      if (isSpeech) {
        if (this.closedSpeechMs === 0) {
          this.closedSpeechStart = this.written - samples.length;
          this.deps.onSoundStart?.();
        }
        this.closedSpeechMs += frameMs;
        this.closedQuietMs = 0;
        if (this.closedSpeechMs >= this.options.minSpeechMs) {
          this.openTurn(this.closedSpeechStart - this.samples(PRE_TURN_MS));
        }
      } else if (isSilence) {
        // Scattered noises must not add up to a turn: after a silence as
        // long as the plain timer's, start counting again.
        this.closedQuietMs += frameMs;
        if (
          this.closedQuietMs >=
          Math.max(this.options.fallbackSilenceMs, MIN_NOISE_RESET_MS)
        ) {
          this.dropClosedSound();
        }
      }
      return;
    }
    if (this.state === "idle") return;

    if (isSpeech) {
      // Still talking: forget the pause and anything decided about it.
      this.silenceMs = 0;
      this.pauseChecked = false;
      this.pauseUnanswered = false;
      this.generation++;
      this.state = "talking";
      return;
    }
    if (isSilence) this.silenceMs += frameMs;

    if (this.state === "settling") {
      this.settleFrames++;
      const backlogHeard =
        this.settleFrames >= this.settleFramesNeeded ||
        (this.settleFrames >= CONFIRM_FRAMES &&
          this.deps.now() - this.settleStartedAt >= BACKLOG_WAIT_MS);
      if (backlogHeard && this.transcriptSettled()) {
        this.toClosed();
        this.endTurn("model", this.silenceMs);
      }
      return;
    }

    // talking
    if (!this.pauseChecked && this.silenceMs >= this.options.pauseMs) {
      this.pauseChecked = true;
      this.runCheck();
      return;
    }
    if (this.pauseUnanswered && this.silenceMs >= this.options.fallbackSilenceMs) {
      this.toClosed();
      this.endTurn("fallback", this.silenceMs);
    }
  }

  /** Forget everything (listening stopped). Nothing is reported. */
  public reset(): void {
    this.toIdle();
    this.written = 0;
    this.turnStart = 0;
    this.ring.fill(0);
  }

  private samples(ms: number): number {
    return Math.round((ms * SMART_TURN_SAMPLE_RATE) / 1000);
  }

  private append(samples: Float32Array): void {
    const size = this.ring.length;
    // Only the last `size` samples can matter.
    const from = Math.max(0, samples.length - size);
    for (let i = from; i < samples.length; i++) {
      this.ring[(this.written + i) % size] = samples[i];
    }
    this.written += samples.length;
  }

  /** The current turn's audio, at most the last 8 seconds of it. */
  private turnAudio(): Float32Array {
    const size = this.ring.length;
    const start = Math.max(this.turnStart, this.written - size, 0);
    const length = Math.max(0, this.written - start);
    const audio = new Float32Array(length);
    for (let i = 0; i < length; i++) audio[i] = this.ring[(start + i) % size];
    return audio;
  }

  private openTurn(startSample: number): void {
    this.state = "talking";
    this.turnStart = Math.max(0, startSample);
    this.silenceMs = 0;
    this.pauseChecked = false;
    this.pauseUnanswered = false;
    this.closedSpeechMs = 0;
    this.generation++;
    this.deps.onTurnStart();
  }

  private runCheck(): void {
    const generation = ++this.generation;
    const audio = this.turnAudio();
    const audioMs = (audio.length * 1000) / SMART_TURN_SAMPLE_RATE;
    const started = this.deps.now();
    this.framesSinceCheck = 0;
    const finish = (result: { probability: number; ms: number } | null) => {
      // The speaker carried on, or listening stopped, while the model ran.
      if (generation !== this.generation || this.state !== "talking") return;
      const complete =
        result !== null && result.probability >= this.options.threshold;
      this.deps.onEvent?.({
        type: "check",
        probability: result ? result.probability : null,
        complete,
        checkMs: result ? result.ms : this.deps.now() - started,
        audioMs,
      });
      if (!result) {
        this.pauseUnanswered = true;
      } else if (complete) {
        this.state = "settling";
        this.settleStartedAt = this.deps.now();
        this.settleFrames = 0;
        // Audio is not looked at while the model holds the main thread.
        // Those frames arrive now, in a burst: wait for all of them and a
        // few more, so speech that resumed during the check is heard before
        // the turn is ended.
        const framesDue = Math.ceil(
          (this.settleStartedAt - started) / this.options.frameMs,
        );
        const missedFrames = Math.max(0, framesDue - this.framesSinceCheck);
        this.settleFramesNeeded = CONFIRM_FRAMES + missedFrames;
      }
      // Not finished: keep waiting. The VAD ends the turn if the silence lasts.
    };
    this.deps.check(audio).then(finish, () => finish(null));
  }

  /** Has speech recognition had time to deliver the last words? */
  private transcriptSettled(): boolean {
    if (this.deps.now() - this.settleStartedAt >= SETTLE_CAP_MS) return true;
    if (!this.deps.transcriptQuietMs) return true;
    const quiet = this.deps.transcriptQuietMs();
    return quiet !== null && quiet >= TRANSCRIPT_QUIET_MS;
  }

  /** Report the end of the turn. The state has already moved on. */
  private endTurn(
    reason: "model" | "timeout" | "fallback",
    silenceMs: number,
  ): void {
    this.deps.onEvent?.({ type: "end", reason, silenceMs });
    this.deps.onTurnEnd();
  }

  /** A sound since the early end of a turn came to nothing: too short for a turn. */
  private dropClosedSound(): void {
    if (this.closedSpeechMs === 0) return;
    this.closedSpeechMs = 0;
    this.deps.onMisfire?.();
  }

  private toClosed(): void {
    this.state = "closed";
    this.generation++;
    this.closedSpeechMs = 0;
    this.closedQuietMs = 0;
  }

  private toIdle(): void {
    this.state = "idle";
    this.generation++;
    this.silenceMs = 0;
    this.pauseChecked = false;
    this.pauseUnanswered = false;
    this.closedSpeechMs = 0;
  }
}
