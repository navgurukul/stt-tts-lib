/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

/**
 * Finds short sounds in the microphone's frames: a word such as "stop", a
 * cough, a knock. Plain arithmetic on frames, nothing of the browser.
 *
 * Why this exists. The voice detector hands over the audio of a stretch of
 * speech only after more than a second of quiet, and hands over nothing
 * for a sound it calls too short. Whatever is to judge a short word in
 * time has to cut the sound out itself. This keeps the last few seconds
 * of frames and reports a sound once a short pause follows it.
 *
 * It decides nothing: what a sound was, and what to do about it, is for
 * whoever listens.
 */

/** Frames are 16 kHz, as the voice detector gets them. */
const SAMPLE_RATE = 16000;

export interface ShortSoundOptions {
  /** How much sound is kept, in ms. */
  keepMs?: number;
  /** Quiet after the last speech frame that ends a sound, in ms. */
  quietMs?: number;
  /** Sound kept from before the first speech frame, in ms: a word's first consonant is often not called speech. */
  leadInMs?: number;
  /** Less speech than this is no sound, in ms. */
  minSpeechMs?: number;
  /** A sound longer than this is not a short one, in ms. */
  maxSoundMs?: number;
}

export interface ShortSound {
  /** 16 kHz samples: the lead-in, the sound, and the quiet that ended it. A copy; the caller may keep it. */
  audio: Float32Array;
  /** First speech frame to the end of the last one, in ms. */
  soundMs: number;
  /** How much of that the detector called speech, in ms. */
  speechMs: number;
  /** When the first speech frame arrived, on the clock the frames were given with. */
  startedAt: number;
  /** When the frame arrived that completed the quiet. */
  endedAt: number;
  /**
   * How long no frame had been called speech before this sound began, in
   * ms. null: nothing was called speech since the watcher began or was
   * cleared. A word said on its own has a long quiet before it; a piece of
   * somebody's running talk has a short one.
   */
  quietBeforeMs: number | null;
}

interface Kept {
  frame: Float32Array;
  speech: boolean;
  at: number;
}

export class ShortSoundWatcher {
  private readonly keep: number;
  private readonly quiet: number;
  private readonly leadIn: number;
  private readonly minSpeech: number;
  private readonly maxSound: number;
  private frames: Kept[] = [];
  /** Samples in `frames`. */
  private kept = 0;
  /** The sound now open: counted in samples from its first speech frame. null: none. */
  private open: { startedAt: number; samples: number; speech: number; sinceSpeech: number; quietBeforeMs: number | null } | null = null;
  /** When the last speech frame ended, on the frames' clock. null: none since the start or a clear. */
  private speechEndedAt: number | null = null;

  constructor(options: ShortSoundOptions = {}) {
    const samples = (ms: number) => Math.round((ms * SAMPLE_RATE) / 1000);
    this.keep = samples(options.keepMs ?? 2500);
    this.quiet = samples(options.quietMs ?? 256);
    this.leadIn = samples(options.leadInMs ?? 300);
    this.minSpeech = samples(options.minSpeechMs ?? 100);
    this.maxSound = samples(options.maxSoundMs ?? 1500);
  }

  /**
   * One frame from the microphone, with what the detector made of it.
   * Returns a sound when this frame completes the quiet after one. The
   * frame is kept as it is and must not be changed afterwards.
   */
  push(frame: Float32Array, speech: boolean, at: number): ShortSound | null {
    if (!frame || frame.length === 0) return null;
    this.frames.push({ frame, speech, at });
    this.kept += frame.length;
    // Whole frames only: a piece never starts or ends inside one.
    while (this.frames.length > 1 && this.kept - this.frames[0].frame.length >= this.keep) {
      this.kept -= this.frames.shift()!.frame.length;
    }

    // A frame arrives when it is complete, so `at` is where its sound ended.
    const frameMs = (frame.length * 1000) / SAMPLE_RATE;
    if (!this.open) {
      if (speech) {
        const quietBeforeMs = this.speechEndedAt === null ? null : Math.max(0, at - frameMs - this.speechEndedAt);
        this.open = { startedAt: at, samples: frame.length, speech: frame.length, sinceSpeech: 0, quietBeforeMs };
        this.speechEndedAt = at;
      }
      return null;
    }
    const sound = this.open;
    sound.samples += frame.length;
    if (speech) {
      sound.speech += frame.length;
      sound.sinceSpeech = 0;
      this.speechEndedAt = at;
      return null;
    }
    sound.sinceSpeech += frame.length;
    if (sound.sinceSpeech < this.quiet) return null;

    // The quiet is complete: the sound ended where its last speech frame did.
    this.open = null;
    const length = sound.samples - sound.sinceSpeech;
    if (sound.speech < this.minSpeech || length > this.maxSound) return null;
    const wanted = this.leadIn + sound.samples;
    return {
      audio: this.last(wanted),
      soundMs: (length * 1000) / SAMPLE_RATE,
      speechMs: (sound.speech * 1000) / SAMPLE_RATE,
      startedAt: sound.startedAt,
      endedAt: at,
      quietBeforeMs: sound.quietBeforeMs,
    };
  }

  /** The last `ms` of sound kept, or all of it when less is there. A copy. */
  recent(ms: number): Float32Array {
    return this.last(Math.round((ms * SAMPLE_RATE) / 1000));
  }

  /** Forget everything: the microphone was closed or paused, and what came before belongs to nothing after. */
  clear(): void {
    this.frames = [];
    this.kept = 0;
    this.open = null;
    this.speechEndedAt = null;
  }

  private last(samples: number): Float32Array {
    const take = Math.max(0, Math.min(samples, this.kept));
    const out = new Float32Array(take);
    let filled = take;
    for (let i = this.frames.length - 1; i >= 0 && filled > 0; i--) {
      const frame = this.frames[i].frame;
      const part = frame.length <= filled ? frame : frame.subarray(frame.length - filled);
      filled -= part.length;
      out.set(part, filled);
    }
    return out;
  }
}
