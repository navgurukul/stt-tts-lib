"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  createTextToSpeechControls,
  initializeTextToSpeech,
  prefetchTextToSpeechAssets,
} from "../text-to-speech.js";
import type {
  TextToSpeechControls,
  TextToSpeechInitConfig,
} from "../types.js";
import { useSharedAudioPlayer } from "./use-shared-audio-player.js";

export function useTextToSpeech() {
  const { player, isPlaying, queueSize, isSynthesizing } =
    useSharedAudioPlayer();
  const ttsRef = useRef<TextToSpeechControls | null>(null);

  const [ready, setReady] = useState(false);
  const [initializing, setInitializing] = useState(false);

  const initialize = useCallback(
    async (config: TextToSpeechInitConfig) => {
      setInitializing(true);
      try {
        player.configure({
          autoPlay: config.autoPlay ?? true,
          sampleRate: config.sampleRate,
          volume: config.volume,
        });
        await initializeTextToSpeech(config);
        ttsRef.current = createTextToSpeechControls({ player });
        setReady(true);
      } catch (error) {
        setReady(false);
        throw error;
      } finally {
        setInitializing(false);
      }
    },
    [player],
  );

  const speak = useCallback(async (text: string) => {
    const tts = ttsRef.current;
    if (!tts?.isReady()) {
      throw new Error(
        "Text-to-speech is not ready. Call initialize() on useTextToSpeech first.",
      );
    }
    await tts.speak(text);
  }, []);

  const speakSentences = useCallback(
    async (text: string, signal?: AbortSignal) => {
      const tts = ttsRef.current;
      if (!tts?.isReady()) {
        throw new Error(
          "Text-to-speech is not ready. Call initialize() on useTextToSpeech first.",
        );
      }
      await tts.speakSentences(text, signal);
    },
    [],
  );

  const stopSpeaking = useCallback(() => {
    ttsRef.current?.stopSpeaking();
  }, []);

  const prefetchAssets = useCallback(
    (
      config: Parameters<typeof prefetchTextToSpeechAssets>[0] = {},
    ) => prefetchTextToSpeechAssets(config),
    [],
  );

  useEffect(
    () => () => {
      ttsRef.current?.stopSpeaking();
      ttsRef.current = null;
    },
    [],
  );

  return {
    ready,
    initializing,
    isPlaying,
    queueSize,
    isSynthesizing,
    player,
    initialize,
    prefetchAssets,
    speak,
    speakSentences,
    stopSpeaking,
    isReady: () => ttsRef.current?.isReady() ?? false,
  };
}
