"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  createSpeechToTextControls,
  initializeSpeechToText,
} from "../speech-to-text.js";
import type {
  SpeechToTextControls,
  SpeechToTextHandlers,
  SpeechToTextInitConfig,
} from "../types.js";
import { useLatestRef } from "./internal.js";

export function useSpeechToText(handlers: SpeechToTextHandlers = {}) {
  const handlersRef = useLatestRef(handlers);
  const controlsRef = useRef<SpeechToTextControls | null>(null);

  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [words, setWords] = useState<string[]>([]);

  const wireControls = useCallback(
    (init?: SpeechToTextInitConfig) => {
      if (init) {
        initializeSpeechToText(init);
      } else if (!controlsRef.current) {
        initializeSpeechToText({});
      }

      const wired: SpeechToTextHandlers = {
        onLog: (...args) => handlersRef.current.onLog?.(...args),
        onInterimTranscript: (text) => {
          setTranscript(text);
          handlersRef.current.onInterimTranscript?.(text);
        },
        onFinalTranscript: (text) => {
          setTranscript(text);
          handlersRef.current.onFinalTranscript?.(text);
        },
        onSpeakingChange: (speaking) => {
          handlersRef.current.onSpeakingChange?.(speaking);
        },
        onWordsUpdate: (w) => {
          setWords(w);
          handlersRef.current.onWordsUpdate?.(w);
        },
      };

      controlsRef.current = createSpeechToTextControls(wired);
      return controlsRef.current;
    },
    [handlersRef],
  );

  const startTranscript = useCallback(
    (init?: SpeechToTextInitConfig) => {
      wireControls(init).startTranscript();
      setListening(true);
    },
    [wireControls],
  );

  const stopTranscript = useCallback(() => {
    const text = (controlsRef.current ?? wireControls()).stopTranscript();
    setListening(false);
    setTranscript(text);
    return text;
  }, [wireControls]);

  const clearTranscription = useCallback(() => {
    (controlsRef.current ?? wireControls()).clearTranscription();
    setTranscript("");
    setWords([]);
  }, [wireControls]);

  const pauseMicrophone = useCallback(() => {
    (controlsRef.current ?? wireControls()).pauseMicrophone();
  }, [wireControls]);

  const resumeMicrophone = useCallback(() => {
    (controlsRef.current ?? wireControls()).resumeMicrophone();
  }, [wireControls]);

  const destroyTranscription = useCallback(() => {
    controlsRef.current?.destroyTranscription();
    controlsRef.current = null;
    setListening(false);
    setTranscript("");
    setWords([]);
  }, []);

  useEffect(
    () => () => {
      controlsRef.current?.destroyTranscription();
      controlsRef.current = null;
    },
    [],
  );

  return {
    listening,
    transcript,
    words,
    startTranscript,
    stopTranscript,
    pauseMicrophone,
    resumeMicrophone,
    clearTranscription,
    destroyTranscription,
  };
}
