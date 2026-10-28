import { useCallback, useEffect, useRef, useState } from "react";
import {
  initializeSpeechToText,
  useSpeechToText,
  type SpeechToTextControls,
} from "speech-to-speech";
import type { LogLevel } from "../context/LogContext";

/**
 * React lifecycle wrapper only. SDK `useSpeechToText` is an imperative factory —
 * call once after `initializeSpeechToText`, store in a ref (not in render).
 */
export function useSttDemo(log: (msg: string, level?: LogLevel) => void) {
  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [heardWords, setHeardWords] = useState<string[]>([]);
  const controlsRef = useRef<SpeechToTextControls | null>(null);
  const mountedRef = useRef(true);

  const destroy = useCallback(() => {
    controlsRef.current?.destroyTranscription();
    controlsRef.current = null;
    if (mountedRef.current) {
      setListening(false);
      setTranscript("");
      setHeardWords([]);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      destroy();
    };
  }, [destroy]);

  const start = useCallback(async () => {
    try {
      log("Starting Speech-to-Text...", "info");
      initializeSpeechToText({
        continueOnSilence: true,
        silenceThresholdMs: 5000,
        preserveTranscriptOnStart: false,
      });

      controlsRef.current = useSpeechToText({
        onLog: (msg, level) => log(`[STT] ${msg}`, level || "info"),
        onInterimTranscript: (text) => {
          if (mountedRef.current) setTranscript(text);
        },
        onFinalTranscript: (text) => {
          if (mountedRef.current) setTranscript(text);
        },
        onWordsUpdate: (words) => {
          if (mountedRef.current) setHeardWords(words);
        },
      });

      controlsRef.current.startTranscript();
      setListening(true);
      log("✓ Listening started", "success");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`✗ Failed to start STT: ${message}`, "error");
    }
  }, [log]);

  const stop = useCallback(() => {
    controlsRef.current?.stopTranscript();
    setListening(false);
    log("✓ Listening stopped", "info");
  }, [log]);

  return { listening, transcript, heardWords, start, stop, destroy };
}
