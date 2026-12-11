/**
 * Combined playback + synthesis snapshot for TTS / STS consumers.
 */

import {
  addSynthesisChangeListener,
  isSynthesizingActive,
} from "./synthesis-state.js";
import { useSharedAudioPlayer } from "./shared-audio-player.js";
import type { SharedAudioPlayer, SpeechAudioState } from "./types.js";

export type { SpeechAudioState };

export function getSpeechAudioState(
  player: SharedAudioPlayer = useSharedAudioPlayer(),
): SpeechAudioState {
  return {
    isPlaying: player.isPlaying(),
    queueSize: player.getQueueSize(),
    isSynthesizing: isSynthesizingActive(),
  };
}

export type SpeechAudioStateListener = (state: SpeechAudioState) => void;

/** Subscribe to `isPlaying`, `queueSize`, and `isSynthesizing` updates. */
export function addSpeechAudioStateListener(
  listener: SpeechAudioStateListener,
  player: SharedAudioPlayer = useSharedAudioPlayer(),
): () => void {
  const emit = () => listener(getSpeechAudioState(player));
  const unsubPlay = player.addPlayingChangeListener(() => emit());
  const unsubQueue = player.addQueueChangeListener(() => emit());
  const unsubSynth = addSynthesisChangeListener(() => emit());
  emit();
  return () => {
    unsubPlay();
    unsubQueue();
    unsubSynth();
  };
}