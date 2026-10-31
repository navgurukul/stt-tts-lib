"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSharedAudioPlayer as getSharedAudioPlayer } from "../shared-audio-player.js";
import type { SharedAudioPlayer, SharedAudioPlayerConfig } from "../types.js";

export type UseSharedAudioPlayerOptions = SharedAudioPlayerConfig;

export interface UseSharedAudioPlayerResult {
  player: SharedAudioPlayer;
  isPlaying: boolean;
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

  useEffect(() => {
    if (config) {
      player.configure(config);
    }
  }, [player, config?.autoPlay, config?.sampleRate, config?.volume]);

  useEffect(() => {
    setIsPlaying(player.isPlaying());
    return player.addPlayingChangeListener((playing) => {
      setIsPlaying(playing);
    });
  }, [player]);

  useEffect(
    () => () => {
      player.stopAndClear();
    },
    [player],
  );

  return { player, isPlaying };
}
