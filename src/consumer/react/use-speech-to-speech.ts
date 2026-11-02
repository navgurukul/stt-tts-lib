"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  createSpeechToSpeechControls,
  initializeSpeechToSpeech,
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
  const { player, isPlaying } = useSharedAudioPlayer();

  const stsRef = useRef<SpeechToSpeechControls | null>(null);
  const ttsRef = useRef<TextToSpeechControls | null>(null);

  const [ready, setReady] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [conversationActive, setConversationActive] = useState(false);
  const [agentState, setAgentState] =
    useState<SpeechToSpeechAgentState>("idle");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [micPaused, setMicPaused] = useState(false);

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
      onMicrophonePauseChange: (paused) => {
        setMicPaused(paused);
        handlersRef.current.onMicrophonePauseChange?.(paused);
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
      setInitializing(true);
      try {
        stsRef.current?.destroy();
        stsRef.current = null;
        ttsRef.current = null;

        player.configure({
          autoPlay: config.tts.autoPlay ?? true,
          sampleRate: config.tts.sampleRate,
          volume: config.tts.volume,
        });

        await initializeSpeechToSpeech(config);
        ttsRef.current = createTextToSpeechControls({ player });
        stsRef.current = createSpeechToSpeechControls(buildHandlers(), {
          player,
        });
        setReady(true);
        setAgentState("idle");
        setInterimTranscript("");
        setMicPaused(false);
      } catch (error) {
        setReady(false);
        throw error;
      } finally {
        setInitializing(false);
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
  }, []);

  const stopConversation = useCallback(() => {
    stsRef.current?.stopConversation();
    setConversationActive(false);
    setAgentState("idle");
    setMicPaused(false);
  }, []);

  const pauseMicrophone = useCallback(() => {
    const paused = stsRef.current?.pauseMicrophone() ?? false;
    if (paused) setMicPaused(true);
  }, []);

  const resumeMicrophone = useCallback(async () => {
    const resumed = (await stsRef.current?.resumeMicrophone()) ?? false;
    if (resumed) setMicPaused(false);
  }, []);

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
    stsRef.current?.destroy();
    stsRef.current = null;
    ttsRef.current = null;
    setReady(false);
    setConversationActive(false);
    setAgentState("idle");
    setInterimTranscript("");
    setMicPaused(false);
  }, []);

  useEffect(
    () => () => {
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
    player,
    initialize,
    startConversation,
    stopConversation,
    micPaused,
    pauseMicrophone,
    resumeMicrophone,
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
