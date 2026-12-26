"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  createSpeechToSpeechControls,
  loadSpeechToSpeech,
} from "../speech-to-speech.js";
import { createTextToSpeechControls } from "../text-to-speech.js";
import type {
  SpeechConversationTurn,
  SpeechToSpeechAgentState,
  SpeechToSpeechControls,
  SpeechToSpeechHandlers,
  SpeechToSpeechInitConfig,
  TextToSpeechControls,
} from "../types.js";
import { useLatestRef } from "./internal.js";
import { useSharedAudioPlayer } from "./use-shared-audio-player.js";

export function useSpeechToSpeech(handlers: SpeechToSpeechHandlers = {}) {
  const handlersRef = useLatestRef(handlers);
  const { player, isPlaying, queueSize, isSynthesizing } =
    useSharedAudioPlayer();

  const stsRef = useRef<SpeechToSpeechControls | null>(null);
  const ttsRef = useRef<TextToSpeechControls | null>(null);
  /**
   * Counts `initialize()` calls and teardowns. An `initialize()` that finds
   * it moved on while loading is no longer wanted and changes nothing.
   */
  const initRunRef = useRef(0);

  const [ready, setReady] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [conversationActive, setConversationActive] = useState(false);
  const [agentState, setAgentState] =
    useState<SpeechToSpeechAgentState>("idle");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [micPaused, setMicPaused] = useState(false);
  const [transcriptionActive, setTranscriptionActive] = useState(false);

  const syncTranscriptionActive = useCallback(() => {
    setTranscriptionActive(stsRef.current?.isTranscriptionActive() ?? false);
  }, []);

  const buildHandlers = useCallback((): SpeechToSpeechHandlers => {
    return {
      onLog: (...args) => handlersRef.current.onLog?.(...args),
      onInterimTranscript: (text) => {
        setInterimTranscript(text);
        handlersRef.current.onInterimTranscript?.(text);
      },
      onFinalTranscript: (text) => {
        handlersRef.current.onFinalTranscript?.(text);
      },
      onFillerGenerated: (...args) =>
        handlersRef.current.onFillerGenerated?.(...args),
      onSpeakingChange: (...args) =>
        handlersRef.current.onSpeakingChange?.(...args),
      onAgentStateChange: (state) => {
        setAgentState(state);
        handlersRef.current.onAgentStateChange?.(state);
      },
      onBargeIn: () => handlersRef.current.onBargeIn?.(),
      onError: (error) => {
        syncTranscriptionActive();
        handlersRef.current.onError?.(error);
      },
      onRecognitionSetup: (setup) =>
        handlersRef.current.onRecognitionSetup?.(setup),
      onListeningReady: (info) =>
        handlersRef.current.onListeningReady?.(info),
      onListeningInterrupted: () =>
        handlersRef.current.onListeningInterrupted?.(),
      onMicrophonePauseChange: (paused) => {
        setMicPaused(paused);
        handlersRef.current.onMicrophonePauseChange?.(paused);
        setTranscriptionActive(stsRef.current?.isTranscriptionActive() ?? false);
      },
      ...(handlersRef.current.getConversationHistory
        ? {
            getConversationHistory: () =>
              handlersRef.current.getConversationHistory!(),
          }
        : {}),
    };
  }, [handlersRef]);

  const initialize = useCallback(
    async (config: SpeechToSpeechInitConfig) => {
      const run = ++initRunRef.current;
      const wanted = () => initRunRef.current === run;
      setInitializing(true);
      try {
        stsRef.current?.destroy();
        stsRef.current = null;
        ttsRef.current = null;
        // Destroying the old controls ended any conversation they were in.
        setConversationActive(false);
        setTranscriptionActive(false);

        player.configure({
          autoPlay: config.tts.autoPlay ?? true,
          sampleRate: config.tts.sampleRate,
          volume: config.tts.volume,
        });

        await loadSpeechToSpeech(config, wanted);
        if (!wanted()) return;
        ttsRef.current = createTextToSpeechControls({ player });
        stsRef.current = createSpeechToSpeechControls(buildHandlers(), {
          player,
        });
        setReady(true);
        setAgentState("idle");
        setInterimTranscript("");
        setMicPaused(false);
      } catch (error) {
        // Nobody is waiting for a load they already gave up on.
        if (!wanted()) return;
        setReady(false);
        throw error;
      } finally {
        if (wanted()) setInitializing(false);
      }
    },
    [buildHandlers, player],
  );

  const startConversation = useCallback(async () => {
    if (!stsRef.current) {
      throw new Error(
        "Speech-to-speech is not ready. Call initialize() on useSpeechToSpeech first.",
      );
    }
    await stsRef.current.startConversation();
    setConversationActive(true);
    syncTranscriptionActive();
  }, [syncTranscriptionActive]);

  const stopConversation = useCallback(() => {
    stsRef.current?.stopConversation();
    setConversationActive(false);
    setAgentState("idle");
    setMicPaused(false);
    setTranscriptionActive(false);
  }, []);

  const pauseMicrophone = useCallback(() => {
    const paused = stsRef.current?.pauseMicrophone() ?? false;
    if (paused) {
      setMicPaused(true);
      syncTranscriptionActive();
    }
  }, [syncTranscriptionActive]);

  const resumeMicrophone = useCallback(async () => {
    const resumed = (await stsRef.current?.resumeMicrophone()) ?? false;
    if (resumed) setMicPaused(false);
    syncTranscriptionActive();
  }, [syncTranscriptionActive]);

  const startTranscription = useCallback(async () => {
    const ok = (await stsRef.current?.startTranscription()) ?? false;
    syncTranscriptionActive();
    return ok;
  }, [syncTranscriptionActive]);

  const pauseTranscription = useCallback(() => {
    const ok = stsRef.current?.pauseTranscription() ?? false;
    syncTranscriptionActive();
    return ok;
  }, [syncTranscriptionActive]);

  const resumeTranscription = useCallback(() => {
    const ok = stsRef.current?.resumeTranscription() ?? false;
    syncTranscriptionActive();
    return ok;
  }, [syncTranscriptionActive]);
  const stopTranscription = useCallback(
    () => stsRef.current?.stopTranscription() ?? false,
    [],
  );

  const speak = useCallback(async (text: string) => {
    const tts = ttsRef.current;
    if (!tts?.isReady()) {
      throw new Error("TTS is not ready. Call initialize() first.");
    }
    await tts.speak(text);
  }, []);

  const speakSentences = useCallback(
    async (text: string, signal?: AbortSignal) => {
      const tts = ttsRef.current;
      if (!tts?.isReady()) {
        throw new Error("TTS is not ready. Call initialize() first.");
      }
      await tts.speakSentences(text, signal);
    },
    [],
  );

  const destroy = useCallback(() => {
    initRunRef.current += 1;
    setInitializing(false);
    stsRef.current?.destroy();
    stsRef.current = null;
    ttsRef.current = null;
    setReady(false);
    setConversationActive(false);
    setAgentState("idle");
    setInterimTranscript("");
    setMicPaused(false);
    setTranscriptionActive(false);
  }, []);

  useEffect(() => {
    if (!conversationActive) return;
    const id = window.setInterval(() => syncTranscriptionActive(), 400);
    return () => window.clearInterval(id);
  }, [conversationActive, syncTranscriptionActive]);

  useEffect(
    () => () => {
      initRunRef.current += 1;
      stsRef.current?.destroy();
      stsRef.current = null;
      ttsRef.current = null;
    },
    [],
  );

  return {
    ready,
    initializing,
    conversationActive,
    agentState,
    interimTranscript,
    isPlaying,
    queueSize,
    isSynthesizing,
    player,
    initialize,
    startConversation,
    stopConversation,
    micPaused,
    transcriptionActive,
    pauseMicrophone,
    resumeMicrophone,
    startTranscription,
    pauseTranscription,
    resumeTranscription,
    stopTranscription,
    clearTranscription: () => stsRef.current?.clearTranscription(),
    setConversationHistory: (turns: SpeechConversationTurn[]) =>
      stsRef.current?.setConversationHistory(turns),
    appendConversationTurn: (turn: SpeechConversationTurn) =>
      stsRef.current?.appendConversationTurn(turn),
    enqueueAudioIntoPlayer: (audio: Float32Array, sampleRate?: number) =>
      stsRef.current?.enqueueAudioIntoPlayer(audio, sampleRate),
    startSpeaking: () => stsRef.current?.startSpeaking(),
    stopSpeaking: () => stsRef.current?.stopSpeaking(),
    resumeSpeaking: () => stsRef.current?.resumeSpeaking(),
    clearSpeaking: () => stsRef.current?.clearSpeaking(),
    speak,
    speakSentences,
    stopAgentSpeech: () => ttsRef.current?.stopSpeaking(),
    destroy,
    isTtsReady: () => ttsRef.current?.isReady() ?? false,
  };
}
