"use client";

import { useEffect, useRef, useState } from "react";
import { useSharedAudioPlayer as getSharedAudioPlayer } from "../shared-audio-player.js";
import { addSynthesisChangeListener } from "../synthesis-state.js";
import type { SharedAudioPlayer, SharedAudioPlayerConfig } from "../types.js";

export type UseSharedAudioPlayerOptions = SharedAudioPlayerConfig;

export interface UseSharedAudioPlayerResult {
  player: SharedAudioPlayer;
  isPlaying: boolean;
  queueSize: number;
  isSynthesizing: boolean;
}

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

  useEffect(
    () => () => {
      player.stopAndClear();
    },
    [player],
  );

  return { player, isPlaying, queueSize, isSynthesizing };
}
