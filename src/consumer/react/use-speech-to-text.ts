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
  // True once the browser reports that it is really listening. `listening`
  // turns true as soon as a start is asked for, which can be seconds earlier.
  const [listeningReady, setListeningReady] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [words, setWords] = useState<string[]>([]);

  const wireControls = useCallback(
    (init?: SpeechToTextInitConfig) => {
      if (init) {
        initializeSpeechToText(init);
        if (controlsRef.current) {
          controlsRef.current.destroyTranscription();
          controlsRef.current = null;
        }
      }
      // With no settings given here, the ones stored by
      // `initializeSpeechToText()` stay as they are; if there are none,
      // `createSpeechToTextControls` falls back to the defaults.

      const wired: SpeechToTextHandlers = {
        onLog: (...args) => handlersRef.current.onLog?.(...args),
        onInterimTranscript: (text) => {
          setTranscript(text);
          handlersRef.current.onInterimTranscript?.(text);
        },
        onFinalTranscript: (text) => {
          setTranscript(text);
          // A final transcript means listening has stopped, including when
          // the library stopped it itself after a silence. Without this the
          // hook kept saying `listening: true` after a silence-triggered stop.
          setListening(false);
          setListeningReady(false);
          handlersRef.current.onFinalTranscript?.(text);
        },
        onSpeakingChange: (speaking) => {
          handlersRef.current.onSpeakingChange?.(speaking);
        },
        onWordsUpdate: (w) => {
          setWords(w);
          handlersRef.current.onWordsUpdate?.(w);
        },
        onError: (error) => {
          // Recognition has stopped for good, so the hook must not keep
          // reporting `listening: true`.
          setListening(false);
          setListeningReady(false);
          handlersRef.current.onError?.(error);
        },
        onRecognitionSetup: (setup) => {
          handlersRef.current.onRecognitionSetup?.(setup);
        },
        onListeningReady: (info) => {
          setListeningReady(true);
          handlersRef.current.onListeningReady?.(info);
        },
        onListeningInterrupted: () => {
          setListeningReady(false);
          handlersRef.current.onListeningInterrupted?.();
        },
      };

      if (!controlsRef.current) {
        controlsRef.current = createSpeechToTextControls(wired);
      }
      return controlsRef.current;
    },
    [handlersRef],
  );

  const startTranscription = useCallback(
    (init?: SpeechToTextInitConfig) => {
      const controls = wireControls(init);
      // A second start while already listening does nothing in the library,
      // so it must not clear the flag either.
      if (!controls.isListening()) setListeningReady(false);
      controls.startTranscription();
      setListening(true);
    },
    [wireControls],
  );

  const stopTranscription = useCallback(() => {
    const text = (controlsRef.current ?? wireControls()).stopTranscription();
    setListening(false);
    setListeningReady(false);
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
    setListeningReady(false);
  }, [wireControls]);

  const resumeMicrophone = useCallback(() => {
    (controlsRef.current ?? wireControls()).resumeMicrophone();
  }, [wireControls]);

  const destroyTranscription = useCallback(() => {
    controlsRef.current?.destroyTranscription();
    controlsRef.current = null;
    setListening(false);
    setListeningReady(false);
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
    listeningReady,
    transcript,
    words,
    startTranscription,
    stopTranscription,
    pauseMicrophone,
    resumeMicrophone,
    clearTranscription,
    destroyTranscription,
  };
}
