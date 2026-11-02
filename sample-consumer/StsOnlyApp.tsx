import { useCallback, useEffect, useRef, useState } from "react";
import { useSpeechToSpeech } from "speech-to-speech";
import { LogProvider, useLog } from "./context/LogContext";
import { StsPanel, runInterviewStart } from "./components/StsPanel";
import { LogPanel } from "./components/LogPanel";
import { runStsAgentTurn, type ChatTurn } from "./lib/stsAgentTurn";
import {
  probeLlmProxy,
  toSpeechToSpeechInitConfig,
  type StsInitForm,
} from "./lib/stsForm";
import "./styles/app.css";

const AGENT_STATUS: Record<string, string> = {
  idle: "Idle",
  listening: "🎤 Listening...",
  speaking: "🔊 Speaking...",
};

/**
 * STS-only consumer demo: a single import from `speech-to-speech` —
 * `useSpeechToSpeech`. VAD/STT, fillers, TTS, and shared audio queue are
 * wired inside the hook (no `useSpeechToText`, `useTextToSpeech`, or
 * `useSharedAudioPlayer` in this file).
 */
function StsOnlyDemo() {
  const { log } = useLog();
  const chatHistoryRef = useRef<ChatTurn[]>([]);
  const llmRef = useRef({ apiEndpoint: "", apiKey: "", model: "" });
  const speakRef = useRef<
    (text: string, signal?: AbortSignal) => Promise<void>
  >(async () => {});
  const ttsReadyRef = useRef<() => boolean>(() => false);
  const agentAbortRef = useRef<AbortController | null>(null);
  const interviewGenRef = useRef(0);

  const [finalTranscript, setFinalTranscript] = useState("");
  const [aiResponse, setAiResponse] = useState("");
  const [statusLine, setStatusLine] = useState("Not initialized");
  const [queueSize, setQueueSize] = useState(0);

  const sts = useSpeechToSpeech({
    getConversationHistory: () => chatHistoryRef.current,
    onLog: (msg, level) => log(`[STS] ${msg}`, level || "info"),
    onFillerGenerated: (type, text) => {
      log(`💬 Filler (${type}): "${text}"`, "info");
    },
    onBargeIn: () => {
      agentAbortRef.current?.abort();
      log("Barge-in — aborted the agent reply", "info");
    },
    onInterimTranscript: (text) => {
      log(`🎤 Interim: "${text}"`, "info");
    },
    onFinalTranscript: (text) => {
      log(`🎤 Final: "${text}"`, "info");
      setFinalTranscript(text);
      agentAbortRef.current?.abort();
      const controller = new AbortController();
      agentAbortRef.current = controller;
      const { apiEndpoint, apiKey, model } = llmRef.current;
      void runStsAgentTurn({
        userText: text,
        apiEndpoint,
        apiKey,
        model,
        chatHistory: chatHistoryRef.current,
        isReady: () => ttsReadyRef.current(),
        speakSentences: (t, signal) => speakRef.current(t, signal),
        log,
        onReply: setAiResponse,
        signal: controller.signal,
      });
    },
    onAgentStateChange: (state) => {
      if (sts.ready) {
        setStatusLine(AGENT_STATUS[state] ?? state);
      }
    },
    onSpeakingChange: (speaking) => {
      if (speaking) setStatusLine("🎤 Listening...");
    },
  });

  speakRef.current = sts.speakSentences;
  ttsReadyRef.current = sts.isTtsReady;

  useEffect(() => {
    if (!sts.ready) return;
    const id = window.setInterval(() => {
      setQueueSize(sts.player.getQueueSize());
    }, 200);
    return () => window.clearInterval(id);
  }, [sts.ready, sts.player]);

  useEffect(() => {
    log(
      "STS-only page: only useSpeechToSpeech from speech-to-speech is imported",
      "success",
    );
  }, [log]);

  const init = useCallback(
    async (form: StsInitForm) => {
      setStatusLine("Initializing...");
      log("🚀 initialize() on useSpeechToSpeech…", "info");
      llmRef.current = {
        apiEndpoint: form.apiEndpoint.trim(),
        apiKey: form.apiKey,
        model: form.model.trim(),
      };
      try {
        await sts.initialize(toSpeechToSpeechInitConfig(form));
        setStatusLine("Ready! Click Start to begin.");
        log("✅ ready — STT/VAD/TTS/queue inside one hook", "success");

        const health = await probeLlmProxy(llmRef.current.apiEndpoint);
        if (health.ok) {
          log(
            health.nvidiaKeyConfigured
              ? "✓ LLM proxy OK"
              : "⚠ Proxy up; set NVIDIA_API_KEY in server/.env",
            health.nvidiaKeyConfigured ? "success" : "warning",
          );
        } else {
          log("⚠ Start server/ and use /llm/v1/chat/completions", "warning");
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ initialize failed: ${message}`, "error");
        setStatusLine(`Init failed: ${message}`);
      }
    },
    [log, sts.initialize],
  );

  const start = useCallback(
    async (aiStartsIntro: boolean) => {
      if (!sts.ready) {
        log("✗ Call Initialize first", "error");
        return;
      }
      setFinalTranscript("");
      setAiResponse("");
      chatHistoryRef.current = [];
      const generation = ++interviewGenRef.current;
      try {
        await runInterviewStart({
          aiStartsIntro,
          startConversation: sts.startConversation,
          pauseMicrophone: sts.pauseMicrophone,
          resumeMicrophone: sts.resumeMicrophone,
          speakSentences: (text) => sts.speakSentences(text),
          waitUntilIdle: () => sts.player.waitUntilIdle(),
          onIntroDisplayed: setAiResponse,
          recordAssistantIntro: (text) => {
            chatHistoryRef.current.push({ role: "assistant", content: text });
          },
          log,
          isConversationActive: () => generation === interviewGenRef.current,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ startConversation: ${message}`, "error");
      }
    },
    [
      log,
      sts.pauseMicrophone,
      sts.player,
      sts.ready,
      sts.resumeMicrophone,
      sts.speakSentences,
      sts.startConversation,
    ],
  );

  const stop = useCallback(() => {
    interviewGenRef.current += 1;
    sts.stopConversation();
    setStatusLine("Stopped");
    log("⏹️ stopConversation()", "info");
  }, [log, sts.stopConversation]);

  return (
    <div className="container">
      <h1>🗣️ STS-only demo</h1>
      <p className="subtitle">
        One hook: <code>useSpeechToSpeech</code> from{" "}
        <code>speech-to-speech</code> — includes VAD/STT, filler TTS, agent{" "}
        <code>speakSentences</code>, and auto-play queue.{" "}
        <a href="/" className="link-light">
          ← Full sample (STT / TTS tabs)
        </a>
      </p>

      <div className="card sts-only-meta">
        <p className="hint" style={{ margin: 0 }}>
          Hook state: ready={String(sts.ready)} · conversation=
          {String(sts.conversationActive)} · agentState={sts.agentState} ·
          isPlaying={String(sts.isPlaying)} · queue={queueSize} · ttsReady=
          {String(sts.isTtsReady())}
        </p>
      </div>

      <StsPanel
        ready={sts.ready}
        initLoading={sts.initializing}
        conversationActive={sts.conversationActive}
        status={statusLine}
        finalTranscript={finalTranscript}
        interimTranscript={sts.interimTranscript}
        aiResponse={aiResponse}
        locked={sts.ready || sts.initializing}
        onInit={(form) => void init(form)}
        onStart={(aiStartsIntro) => void start(aiStartsIntro)}
        onStop={stop}
        micPaused={sts.micPaused}
        onPauseMic={sts.pauseMicrophone}
        onResumeMic={() => void sts.resumeMicrophone()}
      />

      <LogPanel />
    </div>
  );
}

export default function StsOnlyApp() {
  return (
    <LogProvider>
      <StsOnlyDemo />
    </LogProvider>
  );
}
