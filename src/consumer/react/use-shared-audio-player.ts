"use client";

import { useEffect, useRef, useState } from "react";
import { useSharedAudioPlayer as getSharedAudioPlayer } from "../shared-audio-player.js";
import { addSynthesisChangeListener } from "../synthesis-state.js";
import { globalSingleton } from "../../internal/global-singleton.js";
import type { SharedAudioPlayer, SharedAudioPlayerConfig } from "../types.js";

export type UseSharedAudioPlayerOptions = SharedAudioPlayerConfig;

export interface UseSharedAudioPlayerResult {
  player: SharedAudioPlayer;
  isPlaying: boolean;
  queueSize: number;
  isSynthesizing: boolean;
}

/**
 * How many mounted components use the shared queue through this hook.
 * Page-wide, like the queue itself.
 */
const hookUsers = globalSingleton("shared-audio-player-hook-users", () => ({
  count: 0,
}));

/**
 * React hook around the app-wide shared audio queue.
 */
export function useSharedAudioPlayer(
  config?: UseSharedAudioPlayerOptions,
): UseSharedAudioPlayerResult {
  const playerRef = useRef<SharedAudioPlayer | null>(null);
  if (!playerRef.current) {
    playerRef.current = getSharedAudioPlayer(config);
  }
  const player = playerRef.current;

  const [isPlaying, setIsPlaying] = useState(false);
  const [queueSize, setQueueSize] = useState(0);
  const [isSynthesizing, setIsSynthesizing] = useState(false);

  useEffect(() => {
    if (config) {
      player.configure(config);
    }
  }, [player, config?.autoPlay, config?.sampleRate, config?.volume]);

  useEffect(() => {
    setIsPlaying(player.isPlaying());
    setQueueSize(player.getQueueSize());
    const unsubPlay = player.addPlayingChangeListener(setIsPlaying);
    const unsubQueue = player.addQueueChangeListener(setQueueSize);
    const unsubSynth = addSynthesisChangeListener(setIsSynthesizing);
    return () => {
      unsubPlay();
      unsubQueue();
      unsubSynth();
    };
  }, [player]);

  useEffect(() => {
    hookUsers.count += 1;
    return () => {
      hookUsers.count -= 1;
      // The queue belongs to the whole page. A component that only shows
      // whether audio is playing must not cut another component's speech
      // when it goes away. When the last one goes, nobody is left to hear
      // the queue or to stop it, so it is cleared.
      if (hookUsers.count <= 0) {
        hookUsers.count = 0;
        player.stopAndClear();
      }
    };
  }, [player]);

  return { player, isPlaying, queueSize, isSynthesizing };
}
