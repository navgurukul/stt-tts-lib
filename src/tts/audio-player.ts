/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import { logger } from "../internal/logger.js";
import { globalSingleton } from "../internal/global-singleton.js";
import { internalSpeechState } from "../internal/speech-state";

/**
 * Web Audio API Player with Singleton Support
 *
 * Can be used as:
 * 1. Singleton (recommended): sharedAudioPlayer - same queue across entire app
 * 2. Custom instance: new AudioPlayer(config) - separate queue
 *
 * Speech-aware: Automatically pauses queue when user is speaking (via STTLogic).
 */

export interface AudioPlayerConfig {
  sampleRate?: number;
  volume?: number;
  autoPlay?: boolean;
}

export interface QueuedAudio {
  audioData: Float32Array;
  sampleRate: number;
  /**
   * `"filler"` for the short "hmm, let me think" clips the library makes
   * while the user is speaking. Everything else is the assistant's reply.
   */
  kind?: QueuedAudioKind;
  /** The words spoken in this clip, where whoever queued it said so. */
  text?: string;
}

export type QueuedAudioKind = "filler";

/** How many clips' words are remembered after they have sounded. */
const SOUNDED_TEXTS_KEPT = 12;

export type AudioPlayerStatusCallback = (status: string) => void;
export type PlayingStateCallback = (playing: boolean) => void;
export type QueueSizeChangeCallback = (queueSize: number) => void;

const DEFAULT_SAMPLE_RATE = 22050;
const DEFAULT_VOLUME = 1.0;

function normalizeAudioPlayerConfig(
  config: AudioPlayerConfig,
): Required<AudioPlayerConfig> {
  const sampleRate = config.sampleRate;
  const volume = config.volume;
  return {
    sampleRate:
      typeof sampleRate === "number" && Number.isFinite(sampleRate)
        ? sampleRate
        : DEFAULT_SAMPLE_RATE,
    volume:
      typeof volume === "number" && Number.isFinite(volume)
        ? Math.max(0, Math.min(1, volume))
        : DEFAULT_VOLUME,
    autoPlay: config.autoPlay ?? true,
  };
}

function mergeAudioPlayerConfig(
  base: AudioPlayerConfig,
  patch: AudioPlayerConfig,
): AudioPlayerConfig {
  const merged: AudioPlayerConfig = { ...base };
  if (patch.sampleRate !== undefined) merged.sampleRate = patch.sampleRate;
  if (patch.volume !== undefined) merged.volume = patch.volume;
  if (patch.autoPlay !== undefined) merged.autoPlay = patch.autoPlay;
  return merged;
}

/**
 * The shared player and its config live in the page-wide registry so every
 * entry point of the package (and both the ESM and CJS builds) plays through
 * one queue.
 */
const sharedPlayerState = globalSingleton<{
  instance: AudioPlayer | null;
  config: Required<AudioPlayerConfig>;
}>("audio-player", () => ({
  instance: null,
  config: normalizeAudioPlayerConfig({
    sampleRate: DEFAULT_SAMPLE_RATE,
    volume: DEFAULT_VOLUME,
    autoPlay: true,
  }),
}));

/**
 * Audio Player for Web Audio API
 * Supports queue-based playback with autoPlay
 */
export class AudioPlayer {
  public configure(config: AudioPlayerConfig): void {
    this.config = normalizeAudioPlayerConfig(
      mergeAudioPlayerConfig(this.config, config),
    );
  }

  public getInstance(): AudioPlayer {
    return AudioPlayer.getInstance();
  }

  public reset(): Promise<void> {
    return AudioPlayer.reset();
  }

  private static get instance(): AudioPlayer | null {
    return sharedPlayerState.instance;
  }

  private static set instance(player: AudioPlayer | null) {
    sharedPlayerState.instance = player;
  }

  private static get sharedConfig(): Required<AudioPlayerConfig> {
    return sharedPlayerState.config;
  }

  private static set sharedConfig(config: Required<AudioPlayerConfig>) {
    sharedPlayerState.config = config;
  }

  private audioContext: AudioContext | null = null;
  private config: Required<AudioPlayerConfig>;
  private currentSource: AudioBufferSourceNode | null = null;
  /** Clip currently in `play()`, so a pause can put the unplayed tail back. */
  private activeClip: QueuedAudio | null = null;
  private activeClipStartedAt = 0;
  /**
   * The words of the clips that have sounded lately, oldest first.
   * `until` is when a clip stopped sounding; null while it sounds.
   */
  private sounded: Array<{ text: string; until: number | null }> = [];

  // Queue-related properties
  private audioQueue: QueuedAudio[] = [];
  private isPlaying = false;
  private outputAnalyser: AnalyserNode | null = null;
  private outputSamples: Float32Array<ArrayBuffer> | null = null;
  private isQueueProcessing = false;
  /** When true, queue drain is paused (manual stop); queue contents are kept. */
  private queuePlaybackHalted = false;
  private onStatusCallback?: AudioPlayerStatusCallback;
  private onPlayingChangeCallback?: PlayingStateCallback;
  private playingChangeListeners = new Set<PlayingStateCallback>();
  private queueChangeListeners = new Set<QueueSizeChangeCallback>();

  // Speech-aware playback: pause queue while user is speaking
  private userSpeaking = false;
  private onUserSpeakingChangeCallback?: (speaking: boolean) => void;
  private speechStateUnsubscribe?: () => void;

  constructor(config: AudioPlayerConfig = {}) {
    this.config = normalizeAudioPlayerConfig({
      sampleRate: DEFAULT_SAMPLE_RATE,
      volume: DEFAULT_VOLUME,
      autoPlay: false,
      ...config,
    });

    // Auto-subscribe to internal speech state (from STTLogic)
    this.speechStateUnsubscribe = internalSpeechState.onSpeakingChange(
      (speaking) => {
        this.setUserSpeaking(speaking);
      },
    );
  }

  // ==========================================================================
  // Singleton Methods (Static)
  // ==========================================================================

  /**
   * Configure the shared singleton (call before first use)
   */
  static configure(config: AudioPlayerConfig): void {
    if (AudioPlayer.instance) {
      logger.debug(
        "[AudioPlayer] Singleton already initialized. Call reset() first to reconfigure.",
      );
      return;
    }
    AudioPlayer.sharedConfig = normalizeAudioPlayerConfig(
      mergeAudioPlayerConfig(AudioPlayer.sharedConfig, config),
    );
  }

  /**
   * Get the singleton instance (creates if not exists)
   */
  static getInstance(): AudioPlayer {
    if (!AudioPlayer.instance) {
      AudioPlayer.instance = new AudioPlayer(AudioPlayer.sharedConfig);
      logger.debug(
        "[AudioPlayer] Singleton initialized with config:",
        AudioPlayer.sharedConfig,
      );
    }
    return AudioPlayer.instance;
  }

  /**
   * Reset the singleton (for reconfiguration)
   */
  static async reset(): Promise<void> {
    if (AudioPlayer.instance) {
      await AudioPlayer.instance.close();
      AudioPlayer.instance = null;
    }
  }

  // ==========================================================================
  // Instance Methods
  // ==========================================================================

  /**
   * Set status callback for logging
   */
  setStatusCallback(callback: AudioPlayerStatusCallback): void {
    this.onStatusCallback = callback;
  }

  /**
   * Set callback for playing state changes (single slot; last writer wins).
   * Prefer {@link addPlayingChangeListener} when multiple subscribers need updates.
   */
  setPlayingChangeCallback(callback: PlayingStateCallback): void {
    this.onPlayingChangeCallback = callback;
  }

  /**
   * Subscribe to playing state changes without replacing other subscribers.
   * @returns unsubscribe function
   */
  addPlayingChangeListener(listener: PlayingStateCallback): () => void {
    this.playingChangeListeners.add(listener);
    return () => {
      this.playingChangeListeners.delete(listener);
    };
  }

  /**
   * Subscribe to queue length changes (enqueue, dequeue, clear).
   * @returns unsubscribe function
   */
  addQueueChangeListener(listener: QueueSizeChangeCallback): () => void {
    this.queueChangeListeners.add(listener);
    listener(this.audioQueue.length);
    return () => {
      this.queueChangeListeners.delete(listener);
    };
  }

  /**
   * Check if audio is currently playing
   */
  isAudioPlaying(): boolean {
    return this.isPlaying;
  }

  /**
   * Get current queue size
   */
  getQueueSize(): number {
    return this.audioQueue.length;
  }

  // ==========================================================================
  // Speech-Aware Playback
  // ==========================================================================

  /**
   * Set user speaking state
   * When user is speaking, queue playback is paused
   * When user stops speaking, queue playback resumes (if autoPlay enabled)
   */
  setUserSpeaking(speaking: boolean): void {
    if (this.userSpeaking === speaking) return;

    this.userSpeaking = speaking;
    this.log(`[AudioPlayer] User speaking: ${speaking}`);
    this.onUserSpeakingChangeCallback?.(speaking);

    // When user stops speaking, resume queue playback if autoPlay is enabled
    if (
      !speaking &&
      this.config.autoPlay &&
      this.audioQueue.length > 0
    ) {
      if (this.queuePlaybackHalted) {
        this.queuePlaybackHalted = false;
      }
      this.log("[AudioPlayer] User stopped speaking, resuming queue playback");
      this.playAudiosFromQueue();
    }
  }

  /**
   * Check if user is currently speaking
   */
  isUserSpeaking(): boolean {
    return this.userSpeaking;
  }

  /**
   * Set callback for user speaking state changes
   */
  setUserSpeakingChangeCallback(callback: (speaking: boolean) => void): void {
    this.onUserSpeakingChangeCallback = callback;
  }

  /**
   * Add audio to the queue
   * Note: If user is speaking, audio is queued but NOT played until user stops
   */
  addAudioIntoQueue(
    audioData: Float32Array,
    sampleRate?: number,
    kind?: QueuedAudioKind,
    text?: string,
  ): void {
    const rate =
      typeof sampleRate === "number" && Number.isFinite(sampleRate)
        ? sampleRate
        : this.config.sampleRate;
    const audio: QueuedAudio = {
      audioData,
      sampleRate: rate,
    };
    if (kind) audio.kind = kind;
    if (typeof text === "string" && text.trim()) audio.text = text;
    this.audioQueue.push(audio);
    this.notifyQueueChange();
    this.log(
      `[AudioPlayer] Added audio to queue (samples: ${audioData.length}, queue size: ${this.audioQueue.length}, userSpeaking: ${this.userSpeaking})`,
    );

    // Don't start playback if already processing
    if (this.isQueueProcessing) {
      return;
    }

    // Don't start playback if user is speaking - wait until they stop
    if (this.userSpeaking) {
      this.log(
        "[AudioPlayer] User is speaking, audio queued but playback paused",
      );
      return;
    }

    if (this.queuePlaybackHalted) {
      return;
    }

    // Start playback if autoPlay enabled
    if (this.config.autoPlay) {
      this.playAudiosFromQueue();
    }
  }

  /**
   * Start playing audios from the queue sequentially
   * Pauses if user starts speaking, resumes when they stop
   */
  async playAudiosFromQueue(): Promise<void> {
    if (this.audioQueue.length === 0) {
      return;
    }

    // Don't start if user is speaking
    if (this.userSpeaking) {
      this.log("[AudioPlayer] Cannot start queue playback - user is speaking");
      return;
    }

    if (this.isQueueProcessing) {
      this.log("[AudioPlayer] Queue drain already active — skipping duplicate start");
      return;
    }

    this.queuePlaybackHalted = false;
    this.isQueueProcessing = true;
    this.log("[AudioPlayer] Starting queue playback");

    try {
      while (this.audioQueue.length > 0) {
        // Pause playback if user starts speaking mid-queue
        if (this.userSpeaking) {
          this.log(
            "[AudioPlayer] User started speaking, pausing queue playback",
          );
          break;
        }

        if (this.queuePlaybackHalted) {
          break;
        }

        const audio = this.audioQueue.shift();
        if (audio) {
          this.notifyQueueChange();
          this.setPlayingState(true);
          await this.play(
            audio.audioData,
            audio.sampleRate,
            audio.kind,
            audio.text,
          );
        }
      }
    } catch (error) {
      this.log(`[AudioPlayer] Queue playback error: ${error}`);
    } finally {
      this.isQueueProcessing = false;
      this.setPlayingState(false);
      this.log("[AudioPlayer] Queue playback finished");
    }
  }

  /**
   * Play audio data directly
   */
  async play(
    audioData: Float32Array,
    sampleRate: number,
    kind?: QueuedAudioKind,
    text?: string,
  ): Promise<void> {
    const ctx = this.getAudioContext();

    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const rate =
      typeof sampleRate === "number" && Number.isFinite(sampleRate)
        ? sampleRate
        : this.config.sampleRate;

    if (!audioData?.length) {
      return;
    }

    // Only one clip at a time (guards against overlapping drain loops).
    if (this.currentSource) {
      try {
        this.currentSource.stop();
      } catch {
        // Already stopped.
      }
      this.currentSource = null;
      this.activeClip = null;
      this.endSounding();
    }

    const audioBuffer = ctx.createBuffer(1, audioData.length, rate);
    audioBuffer.getChannelData(0).set(audioData);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;

    const gainNode = ctx.createGain();
    gainNode.gain.value = this.config.volume;

    source.connect(gainNode);
    gainNode.connect(this.outputTap(ctx));

    this.activeClip = { audioData, sampleRate: rate };
    if (kind) this.activeClip.kind = kind;
    if (text) this.activeClip.text = text;
    this.activeClipStartedAt = ctx.currentTime;
    this.currentSource = source;
    const sounding = text ? this.noteSounding(text) : null;
    source.start(0);

    return new Promise<void>((resolve) => {
      source.onended = () => {
        this.currentSource = null;
        this.activeClip = null;
        if (sounding && sounding.until === null) sounding.until = Date.now();
        resolve();
      };
    });
  }

  /** A clip with known words starts to sound. */
  private noteSounding(text: string): { text: string; until: number | null } {
    this.endSounding();
    const entry = { text, until: null as number | null };
    this.sounded.push(entry);
    if (this.sounded.length > SOUNDED_TEXTS_KEPT) this.sounded.shift();
    return entry;
  }

  /** Whatever was sounding has stopped: paused, stopped or replaced. */
  private endSounding(): void {
    const now = Date.now();
    for (const entry of this.sounded) {
      if (entry.until === null) entry.until = now;
    }
  }

  /**
   * The words of the clips that are sounding now or stopped sounding within
   * the last `withinMs`, oldest first. Only clips that were queued with
   * their words are known. A clip that was paused part-way counts whole.
   */
  getRecentlySpokenText(withinMs: number): string[] {
    const since = Date.now() - (Number.isFinite(withinMs) ? withinMs : 0);
    return this.sounded
      .filter((entry) => entry.until === null || entry.until >= since)
      .map((entry) => entry.text);
  }

  /**
   * Stop the current clip and keep the queue, including the unplayed tail of
   * the clip that was sounding. `resume()` continues from that sample.
   */
  pauseKeepingPosition(): void {
    this.queuePlaybackHalted = true;
    const clip = this.activeClip;
    const ctx = this.audioContext;
    if (clip && ctx) {
      const elapsed = Math.max(0, ctx.currentTime - this.activeClipStartedAt);
      const played = Math.min(
        clip.audioData.length,
        Math.floor(elapsed * clip.sampleRate),
      );
      const rest = clip.audioData.subarray(played);
      if (rest.length > clip.sampleRate * 0.03) {
        const tail: QueuedAudio = {
          audioData: new Float32Array(rest),
          sampleRate: clip.sampleRate,
        };
        if (clip.kind) tail.kind = clip.kind;
        // The whole clip's words: where in them the pause fell is not known.
        if (clip.text) tail.text = clip.text;
        this.audioQueue.unshift(tail);
        this.notifyQueueChange();
      }
    }
    this.activeClip = null;
    this.endSounding();
    if (this.currentSource) {
      try {
        this.currentSource.stop();
      } catch {
        // Already stopped.
      } finally {
        this.currentSource = null;
      }
    }
    this.setPlayingState(false);
    this.log("[AudioPlayer] Paused playback, kept queue position");
  }

  /**
   * Stop current playback and pause the queue (does not clear queued audio).
   * Call {@link resume} or {@link playAudiosFromQueue} to continue.
   */
  stop(): void {
    this.queuePlaybackHalted = true;
    this.activeClip = null;
    this.endSounding();
    if (this.currentSource) {
      try {
        this.currentSource.stop();
      } catch {
        // Ignore errors if already stopped
      } finally {
        this.currentSource = null;
      }
    }
    this.setPlayingState(false);
  }

  /** Resume queue playback after {@link stop} or smart barge pause. */
  resume(): void {
    if (this.userSpeaking || this.audioQueue.length === 0) {
      return;
    }
    this.queuePlaybackHalted = false;
    if (this.isQueueProcessing) {
      return;
    }
    void this.playAudiosFromQueue();
  }

  /**
   * Drop the first `count` queued clips (agent audio before a smart barge-in).
   * Stops active playback; keeps the tail of the queue (e.g. fillers enqueued during the interrupt).
   */
  discardQueuedBefore(count: number): void {
    this.stop();
    const drop = Math.max(0, Math.min(count, this.audioQueue.length));
    if (drop > 0) {
      this.audioQueue = this.audioQueue.slice(drop);
      this.notifyQueueChange();
      this.log(
        `[AudioPlayer] Barge-in: removed ${drop} agent clip(s), ${this.audioQueue.length} remaining in queue`,
      );
    }
    this.queuePlaybackHalted = false;
  }

  /**
   * A false alarm: drop the fillers queued after the first `queuedBefore`
   * clips. They were made for a turn that did not happen.
   */
  discardFillers(queuedBefore = 0): void {
    const keep = Number.isFinite(queuedBefore) ? Math.max(0, queuedBefore) : 0;
    const before = this.audioQueue.length;
    this.audioQueue = this.audioQueue.filter(
      (clip, index) => index < keep || clip.kind !== "filler",
    );
    if (this.audioQueue.length !== before) this.notifyQueueChange();
  }

  /** How many queued clips belong to the assistant's reply (not fillers). */
  getAgentQueueSize(): number {
    let count = 0;
    for (const clip of this.audioQueue) {
      if (clip.kind !== "filler") count += 1;
    }
    return count;
  }

  /**
   * The user interrupted: stop what is sounding and drop every queued clip
   * of the assistant's reply, wherever it sits in the queue. Fillers made
   * for the user's new turn are kept.
   *
   * `queuedBefore` is how many clips were queued when the interruption
   * began. Those are dropped whatever they are: a filler among them
   * belongs to the turn before, not to the new one.
   */
  discardAgentAudio(queuedBefore = 0): void {
    this.stop();
    const before = this.audioQueue.length;
    const stale = Number.isFinite(queuedBefore) ? Math.max(0, queuedBefore) : 0;
    this.audioQueue = this.audioQueue.filter(
      (clip, index) => index >= stale && clip.kind === "filler",
    );
    const dropped = before - this.audioQueue.length;
    if (dropped > 0) {
      this.notifyQueueChange();
      this.log(
        `[AudioPlayer] Barge-in: removed ${dropped} agent clip(s), ${this.audioQueue.length} remaining in queue`,
      );
    }
    this.queuePlaybackHalted = false;
  }

  /**
   * Clear the audio queue
   */
  clearQueue(): void {
    this.audioQueue = [];
    this.notifyQueueChange();
    this.log("[AudioPlayer] Queue cleared");
  }

  /**
   * Stop playback and clear the queue
   */
  stopAndClearQueue(): void {
    this.queuePlaybackHalted = true;
    this.stop();
    this.clearQueue();
    this.queuePlaybackHalted = false;
    this.setPlayingState(false);
    this.log("[AudioPlayer] Stopped playback and cleared queue");
  }

  /**
   * Wait until active playback / queue processing finishes (includes queued audio waiting to play).
   */
  async waitForQueueCompletion(): Promise<void> {
    while (
      this.isQueueProcessing ||
      this.isPlaying ||
      this.audioQueue.length > 0
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * Set volume (0.0 to 1.0)
   */
  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    this.config.volume = Math.max(0, Math.min(1, volume));
  }

  /**
   * Close the audio context and free resources
   */
  async close(): Promise<void> {
    this.stop();
    if (this.speechStateUnsubscribe) {
      this.speechStateUnsubscribe();
    }
    if (this.audioContext) {
      await this.audioContext.close();
      this.audioContext = null;
    }
  }

  // ==========================================================================
  // Private Methods
  // ==========================================================================

  private setPlayingState(playing: boolean): void {
    if (this.isPlaying !== playing) {
      this.isPlaying = playing;
      this.onPlayingChangeCallback?.(playing);
      for (const listener of this.playingChangeListeners) {
        listener(playing);
      }
    }
  }

  private notifyQueueChange(): void {
    const size = this.audioQueue.length;
    for (const listener of this.queueChangeListeners) {
      try {
        listener(size);
      } catch {
        /* ignore */
      }
    }
  }

  private log(message: string): void {
    logger.debug(message);
    this.onStatusCallback?.(message);
  }

  /**
   * Where clips are connected: a node that measures what is being played,
   * on its way to the loudspeaker.
   */
  private outputTap(ctx: AudioContext): AudioNode {
    if (this.outputAnalyser && this.outputAnalyser.context === ctx) {
      return this.outputAnalyser;
    }
    if (typeof ctx.createAnalyser !== "function") return ctx.destination;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.connect(ctx.destination);
    this.outputAnalyser = analyser;
    this.outputSamples = new Float32Array(analyser.fftSize);
    return analyser;
  }

  /**
   * How loud the audio being played is right now (RMS over about 45 ms,
   * full scale 1). 0 when nothing is playing.
   */
  getOutputLevel(): number {
    const analyser = this.outputAnalyser;
    if (!analyser || !this.outputSamples || !this.isPlaying) return 0;
    analyser.getFloatTimeDomainData(this.outputSamples);
    let sum = 0;
    for (let i = 0; i < this.outputSamples.length; i++) {
      sum += this.outputSamples[i] * this.outputSamples[i];
    }
    return Math.sqrt(sum / this.outputSamples.length);
  }

  private getAudioContext(): AudioContext {
    if (!this.audioContext) {
      const Ctx = window.AudioContext || (window as any).webkitAudioContext;
      this.audioContext = new Ctx({ sampleRate: this.config.sampleRate });
    }
    return this.audioContext;
  }
}

/**
 * Create a new AudioPlayer instance (separate queue)
 */
export function createAudioPlayer(config?: AudioPlayerConfig): AudioPlayer {
  return new AudioPlayer(config);
}

/**
 * Shared AudioPlayer singleton
 * Same queue across STTLogic, TTSLogic, and consumer code
 *
 * Usage:
 *   // Configure once (optional)
 *   AudioPlayer.configure({ autoPlay: true });
 *
 *   // Use anywhere - same queue everywhere
 *   sharedAudioPlayer.addAudioIntoQueue(audioData, sampleRate);
 */
export const sharedAudioPlayer = {
  /** Configure before first use */
  configure: (config: AudioPlayerConfig) => AudioPlayer.configure(config),

  /** Get the singleton instance */
  getInstance: () => AudioPlayer.getInstance(),

  /** Add audio to the shared queue */
  addAudioIntoQueue: (
    audioData: Float32Array,
    sampleRate?: number,
    kind?: QueuedAudioKind,
    text?: string,
  ) =>
    AudioPlayer.getInstance().addAudioIntoQueue(
      audioData,
      sampleRate,
      kind,
      text,
    ),

  /** Play audio directly */
  play: (audioData: Float32Array, sampleRate: number) =>
    AudioPlayer.getInstance().play(audioData, sampleRate),

  /** Start playing from queue */
  playAudiosFromQueue: () => AudioPlayer.getInstance().playAudiosFromQueue(),

  /** Check if playing */
  isAudioPlaying: () => AudioPlayer.getInstance().isAudioPlaying(),

  /** Get queue size */
  getQueueSize: () => AudioPlayer.getInstance().getQueueSize(),

  /** Stop playback */
  stop: () => AudioPlayer.getInstance().stop(),

  /** Pause and keep the unplayed tail of the current clip in the queue */
  pauseKeepingPosition: () => AudioPlayer.getInstance().pauseKeepingPosition(),

  /** Resume playback */
  resume: () => AudioPlayer.getInstance().resume(),

  /** Clear queue */
  clearQueue: () => AudioPlayer.getInstance().clearQueue(),

  /** Stop and clear */
  stopAndClearQueue: () => AudioPlayer.getInstance().stopAndClearQueue(),

  /** Remove first N queue items (smart barge-in agent discard) */
  discardQueuedBefore: (count: number) =>
    AudioPlayer.getInstance().discardQueuedBefore(count),

  /** Drop every queued clip of the assistant's reply; keep fillers */
  discardAgentAudio: (queuedBefore?: number) =>
    AudioPlayer.getInstance().discardAgentAudio(queuedBefore),

  /** Drop fillers queued after the first `queuedBefore` clips */
  discardFillers: (queuedBefore?: number) =>
    AudioPlayer.getInstance().discardFillers(queuedBefore),

  /** Queued clips of the assistant's reply (fillers not counted) */
  getAgentQueueSize: () => AudioPlayer.getInstance().getAgentQueueSize(),
  getOutputLevel: () => AudioPlayer.getInstance().getOutputLevel(),

  /** Words of the clips sounding now or within the last `withinMs` */
  getRecentlySpokenText: (withinMs: number) =>
    AudioPlayer.getInstance().getRecentlySpokenText(withinMs),

  /** Wait for completion */
  waitForQueueCompletion: () =>
    AudioPlayer.getInstance().waitForQueueCompletion(),

  /** Set volume */
  setVolume: (volume: number) => AudioPlayer.getInstance().setVolume(volume),

  /** Set status callback */
  setStatusCallback: (callback: AudioPlayerStatusCallback) =>
    AudioPlayer.getInstance().setStatusCallback(callback),

  /** Set playing state callback */
  setPlayingChangeCallback: (callback: PlayingStateCallback) =>
    AudioPlayer.getInstance().setPlayingChangeCallback(callback),

  /** Add playing state listener (does not replace STS / other callbacks) */
  addPlayingChangeListener: (listener: PlayingStateCallback) =>
    AudioPlayer.getInstance().addPlayingChangeListener(listener),

  addQueueChangeListener: (listener: QueueSizeChangeCallback) =>
    AudioPlayer.getInstance().addQueueChangeListener(listener),

  // Speech-aware playback (automatically managed by STTLogic)
  /** Check if user is speaking */
  isUserSpeaking: () => AudioPlayer.getInstance().isUserSpeaking(),

  /** Set callback for speaking state changes */
  setUserSpeakingChangeCallback: (callback: (speaking: boolean) => void) =>
    AudioPlayer.getInstance().setUserSpeakingChangeCallback(callback),

  /** Manual override for speaking state (usually not needed - handled by STTLogic) */
  setUserSpeaking: (speaking: boolean) =>
    AudioPlayer.getInstance().setUserSpeaking(speaking),

  /** Reset singleton */
  reset: () => AudioPlayer.reset(),

  /** Close */
  close: () => AudioPlayer.reset(),
};
