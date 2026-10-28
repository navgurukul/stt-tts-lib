import { useCallback, useEffect, useRef, useState } from "react";
import {
  initializeTextToSpeech,
  prefetchTextToSpeechAssets,
  useTextToSpeech,
  useSharedAudioPlayer,
  type SharedAudioPlayer,
  type TextToSpeechControls,
} from "speech-to-speech";
import type { LogLevel } from "../context/LogContext";
import { wasmConfigFromForm, type WasmFormConfig } from "../lib/wasmPaths";

export function useTtsDemo(log: (msg: string, level?: LogLevel) => void) {
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const ttsRef = useRef<TextToSpeechControls | null>(null);
  const playerRef = useRef<SharedAudioPlayer | null>(null);
  const mountedRef = useRef(true);

  const destroy = useCallback(() => {
    ttsRef.current?.stopSpeaking();
    playerRef.current?.stopAndClear();
    ttsRef.current = null;
    if (mountedRef.current) {
      setReady(false);
      setLoading(false);
      setPlaying(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const player = useSharedAudioPlayer();
    playerRef.current = player;
    return () => {
      mountedRef.current = false;
      destroy();
    };
  }, [destroy]);

  const prefetch = useCallback(
    async (wasm: WasmFormConfig) => {
      const { enableWasmCache, wasmPaths } = wasmConfigFromForm(wasm);
      if (enableWasmCache === false) {
        log("WASM cache is disabled. Enable it to prefetch.", "info");
        return;
      }
      try {
        log("Prefetching TTS WASM assets...", "info");
        await prefetchTextToSpeechAssets({ wasmPaths });
        log("✓ WASM assets cached", "success");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ Prefetch failed: ${message}`, "error");
      }
    },
    [log],
  );

  const init = useCallback(
    async (voiceId: string, wasm: WasmFormConfig) => {
      setLoading(true);
      try {
        log(`Initializing TTS (voice: ${voiceId})...`, "info");
        const player = playerRef.current ?? useSharedAudioPlayer();
        playerRef.current = player;
        await initializeTextToSpeech({
          voiceId,
          ...wasmConfigFromForm(wasm),
          autoPlay: true,
        });
        player.setStatusCallback((status) => log(status, "info"));
        player.setPlayingChangeCallback((p) => {
          if (mountedRef.current) setPlaying(p);
        });
        ttsRef.current = useTextToSpeech({ player });
        setReady(true);
        log("✓ TTS ready", "success");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ TTS init failed: ${message}`, "error");
        setReady(false);
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [log],
  );

  const speak = useCallback(
    async (text: string) => {
      const tts = ttsRef.current;
      const player = playerRef.current;
      if (!tts?.isReady()) {
        log("✗ Initialize TTS first", "error");
        return;
      }
      if (!text.trim()) {
        log("✗ Enter text to synthesize", "error");
        return;
      }
      try {
        const start = performance.now();
        await tts.speakSentences(text);
        await player?.waitUntilIdle();
        log(
          `✅ Playback complete (${(performance.now() - start).toFixed(0)}ms)`,
          "success",
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ Synthesis failed: ${message}`, "error");
      }
    },
    [log],
  );

  const stopAudio = useCallback(() => {
    playerRef.current?.stopAndClear();
    ttsRef.current?.stopSpeaking();
    log("Audio stopped", "info");
  }, [log]);

  return {
    ready,
    loading,
    playing,
    prefetch,
    init,
    speak,
    stopAudio,
    destroy,
    getPlayer: () => playerRef.current,
  };
}
