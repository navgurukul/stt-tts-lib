/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

import {
  createAudioPlayer,
  sharedAudioPlayer,
} from "../tts/audio-player.js";
import type { AudioPlayer } from "../tts/audio-player.js";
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
    configure: (config) => player.configure(config),
    enqueue: (audio, sampleRate) =>
      player.addAudioIntoQueue(audio, sampleRate),
    playAudiosFromQueue: () => player.playAudiosFromQueue(),
    stop: () => player.stop(),
    pauseKeepingPosition: () => player.pauseKeepingPosition(),
    resume: () => player.resume(),
    clearQueue: () => player.clearQueue(),
    stopAndClear: () => player.stopAndClearQueue(),
    waitUntilIdle: () => player.waitForQueueCompletion(),
    setVolume: (volume) => player.setVolume(volume),
    setStatusCallback: (cb) => player.setStatusCallback(cb),
    setPlayingChangeCallback: (cb) => player.setPlayingChangeCallback(cb),
    addPlayingChangeListener: (cb) => player.addPlayingChangeListener(cb),
    getQueueSize: () => player.getQueueSize(),
    isPlaying: () => player.isAudioPlaying(),
  };
}

const sharedSingletonWrapper: SharedAudioPlayer = {
  configure: (config) =>
    applyPlayerConfig(
      (c) => sharedAudioPlayer.configure(c),
      (v) => sharedAudioPlayer.setVolume(v),
      config,
    ),
  enqueue: (audio, sampleRate) =>
    sharedAudioPlayer.addAudioIntoQueue(audio, sampleRate),
  playAudiosFromQueue: () => sharedAudioPlayer.playAudiosFromQueue(),
  stop: () => sharedAudioPlayer.stop(),
  pauseKeepingPosition: () => sharedAudioPlayer.pauseKeepingPosition(),
  resume: () => sharedAudioPlayer.resume(),
  clearQueue: () => sharedAudioPlayer.clearQueue(),
  stopAndClear: () => sharedAudioPlayer.stopAndClearQueue(),
  waitUntilIdle: () => sharedAudioPlayer.waitForQueueCompletion(),
  setVolume: (volume) => sharedAudioPlayer.setVolume(volume),
  setStatusCallback: (cb) => sharedAudioPlayer.setStatusCallback(cb),
  setPlayingChangeCallback: (cb) =>
    sharedAudioPlayer.setPlayingChangeCallback(cb),
  addPlayingChangeListener: (cb) =>
    sharedAudioPlayer.addPlayingChangeListener(cb),
  getQueueSize: () => sharedAudioPlayer.getQueueSize(),
  isPlaying: () => sharedAudioPlayer.isAudioPlaying(),
};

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
