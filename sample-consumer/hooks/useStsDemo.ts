import { useCallback, useEffect, useRef, useState } from "react";
import {
  initializeSpeechToSpeech,
  useSpeechToSpeech,
  useTextToSpeech,
  useSharedAudioPlayer,
  type SharedAudioPlayer,
  type SpeechToSpeechAgentState,
  type SpeechToSpeechControls,
  type TextToSpeechControls,
} from "speech-to-speech";
import type { LogLevel } from "../context/LogContext";
import { runStsAgentTurn, type ChatTurn } from "../lib/stsAgentTurn";
import { wasmConfigFromForm, type WasmFormConfig } from "../lib/wasmPaths";

export type StsHeuristicsForm = {
  shortFillerWords: boolean;
  longFillerWords: boolean;
  shortFillerDelayMs: number;
  longFillerDelayMs: number;
  fillerRequestTimeoutMs: number;
  languageHint: string;
};

export type StsInitForm = {
  voiceId: string;
  apiEndpoint: string;
  apiKey: string;
  model: string;
  heuristics: StsHeuristicsForm;
  wasm: WasmFormConfig;
};

/**
 * Demo-only React hook. Calls SDK factories (`useSpeechToSpeech`, `useTextToSpeech`)
 * once after `initializeSpeechToSpeech` — same pattern as your interview hook.
 * Do not call those SDK functions on every render; they are not React hooks.
 */
export function useStsDemo(log: (msg: string, level?: LogLevel) => void) {
  const [ready, setReady] = useState(false);
  const [initLoading, setInitLoading] = useState(false);
  const [conversationActive, setConversationActive] = useState(false);
  const [status, setStatus] = useState("Not initialized");
  const [userTranscript, setUserTranscript] = useState("");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [aiResponse, setAiResponse] = useState("");

  const agentRef = useRef<SpeechToSpeechControls | null>(null);
  const ttsRef = useRef<TextToSpeechControls | null>(null);
  const playerRef = useRef<SharedAudioPlayer | null>(null);
  const chatHistoryRef = useRef<ChatTurn[]>([]);
  const llmRef = useRef({ apiEndpoint: "", apiKey: "", model: "" });
  const mountedRef = useRef(true);

  const destroy = useCallback(() => {
    agentRef.current?.destroy();
    agentRef.current = null;
    ttsRef.current = null;
    chatHistoryRef.current = [];
    if (mountedRef.current) {
      setReady(false);
      setInitLoading(false);
      setConversationActive(false);
      setStatus("Not initialized");
      setUserTranscript("");
      setInterimTranscript("");
      setAiResponse("");
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    playerRef.current = useSharedAudioPlayer();
    return () => {
      mountedRef.current = false;
      destroy();
    };
  }, [destroy]);

  const init = useCallback(
    async (form: StsInitForm) => {
      setInitLoading(true);
      setStatus("Initializing...");
      log("🚀 Initializing Speech-to-Speech...", "info");
      log("Loading VAD model (ORT + Silero)…", "info");
      log(
        `Filler config: short=${form.heuristics.shortFillerWords} (${form.heuristics.shortFillerDelayMs}ms), long=${form.heuristics.longFillerWords} (${form.heuristics.longFillerDelayMs}ms)`,
        "info",
      );

      llmRef.current = {
        apiEndpoint: form.apiEndpoint.trim(),
        apiKey: form.apiKey,
        model: form.model.trim(),
      };

      try {
        agentRef.current?.destroy();
        agentRef.current = null;

        await initializeSpeechToSpeech({
          stt: {
            preserveTranscriptOnStart: false,
            heuristics: {
              apiEndpoint: llmRef.current.apiEndpoint,
              apiKey: llmRef.current.apiKey,
              model: llmRef.current.model,
              shortFillerWords: form.heuristics.shortFillerWords,
              longFillerWords: form.heuristics.longFillerWords,
              shortFillerDelayMs: form.heuristics.shortFillerDelayMs,
              longFillerDelayMs: form.heuristics.longFillerDelayMs,
              fillerRequestTimeoutMs: form.heuristics.fillerRequestTimeoutMs,
              languageHint: form.heuristics.languageHint,
            },
          },
          tts: {
            voiceId: form.voiceId,
            ...wasmConfigFromForm(form.wasm),
            autoPlay: true,
          },
          bargeIn: true,
        });

        const player = playerRef.current ?? useSharedAudioPlayer();
        playerRef.current = player;
        player.setStatusCallback((s) => log(`[Audio] ${s}`, "info"));
        ttsRef.current = useTextToSpeech({ player });

        const controls = useSpeechToSpeech({
          getConversationHistory: () => chatHistoryRef.current,
          onLog: (msg, level) => log(`[STT] ${msg}`, level || "info"),
          onInterimTranscript: (text) => {
            if (mountedRef.current) setInterimTranscript(text);
          },
          onFillerGenerated: (type, text) => {
            log(`💬 Filler (${type}): "${text}"`, "info");
          },
          onFinalTranscript: (text) => {
            if (!mountedRef.current) return;
            log(`🎤 Final: "${text}"`, "info");
            setUserTranscript(text);
            setInterimTranscript("");
            const { apiEndpoint, apiKey, model } = llmRef.current;
            void runStsAgentTurn({
              userText: text,
              apiEndpoint,
              apiKey,
              model,
              chatHistory: chatHistoryRef.current,
              tts: ttsRef.current!,
              log,
              onReply: setAiResponse,
            });
          },
          onAgentStateChange: (state: SpeechToSpeechAgentState) => {
            const labels: Record<string, string> = {
              idle: "Idle",
              listening: "🎤 Listening...",
              speaking: "🔊 Speaking...",
            };
            if (mountedRef.current) {
              setStatus(labels[state] ?? state);
            }
          },
          onSpeakingChange: (speaking) => {
            if (speaking && mountedRef.current) {
              setStatus("🎤 Listening...");
            }
          },
        });

        agentRef.current = controls;
        setReady(true);
        setStatus("Ready! Click Start to begin.");
        log("✅ Speech-to-Speech ready (VAD loaded)", "success");

        try {
          const { apiEndpoint } = llmRef.current;
          const probe = apiEndpoint.startsWith("/llm/")
            ? "/llm/health"
            : apiEndpoint.replace(/\/v1\/chat\/completions\/?$/, "/health");
          const healthRes = await fetch(probe);
          if (healthRes.ok) {
            const body = (await healthRes.json()) as {
              nvidiaKeyConfigured?: boolean;
            };
            log(
              body.nvidiaKeyConfigured
                ? "✓ LLM proxy reachable (NVIDIA key configured)"
                : "⚠ LLM proxy reachable but NVIDIA_API_KEY missing in server/.env",
              body.nvidiaKeyConfigured ? "success" : "warning",
            );
          } else {
            log(
              `⚠ LLM proxy health check failed (${healthRes.status}). Run: cd server && npm start`,
              "warning",
            );
          }
        } catch {
          log(
            "⚠ Cannot reach LLM proxy. Start server (port 8787) and use /llm/v1/chat/completions",
            "warning",
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ STS init failed: ${message}`, "error");
        setStatus(`Init failed: ${message}`);
        setReady(false);
      } finally {
        if (mountedRef.current) setInitLoading(false);
      }
    },
    [log],
  );

  const start = useCallback(async () => {
    const agent = agentRef.current;
    if (!agent || !ready) {
      log("✗ Please initialize STS first", "error");
      return;
    }
    setUserTranscript("");
    setInterimTranscript("");
    setAiResponse("");
    chatHistoryRef.current = [];
    try {
      await agent.startConversation();
      setConversationActive(true);
      log("🎤 Conversation started — microphone active", "success");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`✗ Could not start conversation: ${message}`, "error");
    }
  }, [log, ready]);

  const stop = useCallback(() => {
    agentRef.current?.stopConversation();
    setConversationActive(false);
    setStatus("Stopped");
    log("⏹️ Conversation stopped", "info");
  }, [log]);

  return {
    ready,
    initLoading,
    conversationActive,
    status,
    userTranscript: interimTranscript || userTranscript,
    aiResponse,
    init,
    start,
    stop,
    destroy,
  };
}
