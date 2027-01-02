/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import {
  AudioPlayer,
  createAudioPlayer,
  sharedAudioPlayer,
} from "../tts/audio-player.js";
import type { SharedAudioPlayer, SharedAudioPlayerConfig } from "./types.js";

function applyPlayerConfig(
  configure: (config: SharedAudioPlayerConfig) => void,
  setVolume: (volume: number) => void,
  config: SharedAudioPlayerConfig,
): void {
  configure(config);
  if (config.volume !== undefined) {
    setVolume(config.volume);
  }
}

function wrapPlayer(player: AudioPlayer): SharedAudioPlayer {
  return {
    configure: (config) =>
      applyPlayerConfig(
        (c) => player.configure(c),
        (v) => player.setVolume(v),
        config,
      ),
    enqueue: (audio, sampleRate, text) =>
      player.addAudioIntoQueue(audio, sampleRate, undefined, text),
    playAudiosFromQueue: () => player.playAudiosFromQueue(),
    stop: () => player.stop(),
    pauseKeepingPosition: () => player.pauseKeepingPosition(),
    resume: () => player.resume(),
    clearQueue: () => player.clearQueue(),
    stopAndClear: () => player.stopAndClearQueue(),
    discardQueuedBefore: (count: number) => player.discardQueuedBefore(count),
    discardAgentAudio: (queuedBefore?: number) =>
      player.discardAgentAudio(queuedBefore),
    discardFillers: (queuedBefore?: number) =>
      player.discardFillers(queuedBefore),
    getAgentQueueSize: () => player.getAgentQueueSize(),
    getOutputLevel: () => player.getOutputLevel(),
    getRecentlySpokenText: (withinMs) => player.getRecentlySpokenText(withinMs),
    waitUntilIdle: () => player.waitForQueueCompletion(),
    setVolume: (volume) => player.setVolume(volume),
    setStatusCallback: (cb) => player.setStatusCallback(cb),
    setPlayingChangeCallback: (cb) => player.setPlayingChangeCallback(cb),
    addPlayingChangeListener: (cb) => player.addPlayingChangeListener(cb),
    addQueueChangeListener: (cb) => player.addQueueChangeListener(cb),
    getQueueSize: () => player.getQueueSize(),
    isPlaying: () => player.isAudioPlaying(),
  } satisfies SharedAudioPlayer;
}

const sharedSingletonWrapper: SharedAudioPlayer = {
  configure: (config) =>
    applyPlayerConfig(
      (c) => sharedAudioPlayer.configure(c),
      (v) => sharedAudioPlayer.setVolume(v),
      config,
    ),
  enqueue: (audio, sampleRate, text) =>
    sharedAudioPlayer.addAudioIntoQueue(audio, sampleRate, undefined, text),
  playAudiosFromQueue: () => sharedAudioPlayer.playAudiosFromQueue(),
  stop: () => sharedAudioPlayer.stop(),
  pauseKeepingPosition: () => sharedAudioPlayer.pauseKeepingPosition(),
  resume: () => sharedAudioPlayer.resume(),
  clearQueue: () => sharedAudioPlayer.clearQueue(),
  stopAndClear: () => sharedAudioPlayer.stopAndClearQueue(),
  discardQueuedBefore: (count: number) =>
    AudioPlayer.getInstance().discardQueuedBefore(count),
  discardAgentAudio: (queuedBefore?: number) =>
    AudioPlayer.getInstance().discardAgentAudio(queuedBefore),
  discardFillers: (queuedBefore?: number) =>
    AudioPlayer.getInstance().discardFillers(queuedBefore),
  getAgentQueueSize: () => AudioPlayer.getInstance().getAgentQueueSize(),
  getOutputLevel: () => AudioPlayer.getInstance().getOutputLevel(),
  getRecentlySpokenText: (withinMs) =>
    AudioPlayer.getInstance().getRecentlySpokenText(withinMs),
  waitUntilIdle: () => sharedAudioPlayer.waitForQueueCompletion(),
  setVolume: (volume) => sharedAudioPlayer.setVolume(volume),
  setStatusCallback: (cb) => sharedAudioPlayer.setStatusCallback(cb),
  setPlayingChangeCallback: (cb) =>
    sharedAudioPlayer.setPlayingChangeCallback(cb),
  addPlayingChangeListener: (cb) =>
    sharedAudioPlayer.addPlayingChangeListener(cb),
  addQueueChangeListener: (cb) =>
    sharedAudioPlayer.addQueueChangeListener(cb),
  getQueueSize: () => sharedAudioPlayer.getQueueSize(),
  isPlaying: () => sharedAudioPlayer.isAudioPlaying(),
} satisfies SharedAudioPlayer;

/**
 * App-wide shared queue (singleton). Used by default for TTS playback.
 */
export function useSharedAudioPlayer(
  config?: SharedAudioPlayerConfig,
): SharedAudioPlayer {
  if (config) {
    applyPlayerConfig(
      (c) => sharedAudioPlayer.configure(c),
      (v) => sharedAudioPlayer.setVolume(v),
      config,
    );
  }
  return sharedSingletonWrapper;
}

/** Standalone player instance with its own queue. */
export function createSharedAudioPlayer(
  config?: SharedAudioPlayerConfig,
): SharedAudioPlayer {
  const player = createAudioPlayer(config ?? {});
  if (config) {
    player.configure(config);
  }
  return wrapPlayer(player);
}
