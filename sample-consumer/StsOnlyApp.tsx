import { useCallback, useEffect, useRef, useState } from "react";
import { useSpeechToSpeech } from "speech-to-speech";
import { LogProvider, useLog } from "./context/LogContext";
import { StsPanel, runInterviewStart } from "./components/StsPanel";
import { LogPanel } from "./components/LogPanel";
import {
  normalizeNvidiaApiEndpoint,
  runStsAgentTurn,
  usesBuiltInPartner,
  type ChatTurn,
} from "./lib/stsAgentTurn";
import {
  probeLlmProxy,
  describeStopWordModel,
  describeTryForm,
  fillersOffForWantOfKey,
  toSpeechToSpeechInitConfig,
  type StsInitForm,
} from "./lib/stsForm";
import { explainStartFailure } from "./lib/micHelp";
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
  const [activeSttMode, setActiveSttMode] = useState<"vad" | "manual">("vad");
  const [finalTranscript, setFinalTranscript] = useState("");
  const [manualAwaitingResume, setManualAwaitingResume] = useState(false);
  const [aiResponse, setAiResponse] = useState("");
  const [statusLine, setStatusLine] = useState("Not initialized");
  const [stopWordModelStatus, setStopWordModelStatus] = useState("");
  const [queueSize, setQueueSize] = useState(0);

  /** The failure reported while the last startTranscription() was running. */
  const startFailureRef = useRef<{ code: string; message: string } | null>(null);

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
    onStopWordModel: (event) => {
      setStopWordModelStatus(describeStopWordModel(event));
    },
    onError: (error) => {
      // Kept for startStsTranscription, which explains it to the user.
      startFailureRef.current = error;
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
      if ((form.sttMode ?? "vad") === "vad") {
        log(`🧪 Started with ${describeTryForm(form.tryOut)}`, "info");
      }
      if (fillersOffForWantOfKey(form)) {
        log(
          "No API key: filler words are off for this conversation (they are made with an LLM)",
          "info",
        );
      }
      llmRef.current = {
        apiEndpoint: normalizeNvidiaApiEndpoint(form.apiEndpoint),
        apiKey: form.apiKey,
        model: form.model.trim(),
      };
      try {
        const mode = form.sttMode ?? "vad";
        setActiveSttMode(mode);
        await sts.initialize(toSpeechToSpeechInitConfig(form));
        setManualAwaitingResume(false);
        setStatusLine(
          mode === "manual"
            ? "Ready (manual mode)! Start, speak, then Pause transcription."
            : "Ready! Click Start to begin.",
        );
        log(`✅ ready — mode=${mode}; STT/TTS/queue in hook`, "success");

        if (usesBuiltInPartner(llmRef.current.apiEndpoint, llmRef.current.apiKey)) {
          log(
            "No API key: the demo's built-in partner will answer, and no LLM is asked",
            "info",
          );
          return;
        }

        const health = await probeLlmProxy(llmRef.current.apiEndpoint);
        if (health.ok) {
          log(
            health.nvidiaKeyConfigured
              ? "✓ LLM proxy OK"
              : "⚠ Proxy up; set NVIDIA_API_KEY in server/.env",
            health.nvidiaKeyConfigured ? "success" : "warning",
          );
        } else {
          log(
            "⚠ LLM probe failed — set NVIDIA URL, key, and model in the form",
            "warning",
          );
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
      setManualAwaitingResume(false);
      const generation = ++interviewGenRef.current;
      const manualMode = activeSttMode === "manual";
      try {
        await runInterviewStart({
          aiStartsIntro,
          manualMode,
          startConversation: sts.startConversation,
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
      if (manualMode && generation === interviewGenRef.current) {
        log(
          "Manual mode — Pause transcription when done speaking; Resume for next turn",
          "info",
        );
      }
    },
    [
      log,
      sts.player,
      sts.ready,
      sts.speakSentences,
      sts.startConversation,
      activeSttMode,
    ],
  );

  const stop = useCallback(() => {
    interviewGenRef.current += 1;
    sts.stopConversation();
    setManualAwaitingResume(false);
    setStatusLine("Stopped");
    log("⏹️ stopConversation()", "info");
  }, [log, sts.stopConversation]);

  /** End the session, so the settings unlock and another one can be tried. */
  const changeSettings = useCallback(() => {
    interviewGenRef.current += 1;
    agentAbortRef.current?.abort();
    sts.destroy();
    setManualAwaitingResume(false);
    setStopWordModelStatus("");
    setStatusLine("Not initialized");
    log("🧪 Session ended. Change a setting, then initialize again", "info");
  }, [log, sts.destroy]);

  const pauseTranscription = useCallback(() => {
    const ok = sts.pauseTranscription();
    if (ok) {
      setManualAwaitingResume(true);
      log("⏸️ pauseTranscription() — final + fillers + agent turn", "info");
    } else {
      log("pauseTranscription() — nothing to finalize", "warning");
    }
  }, [log, sts.pauseTranscription]);

  const resumeTranscription = useCallback(() => {
    const ok = sts.resumeTranscription();
    if (ok) {
      setManualAwaitingResume(false);
      log("▶️ resumeTranscription() — listening for next utterance", "info");
    } else {
      log("resumeTranscription() — could not resume", "warning");
    }
  }, [log, sts.resumeTranscription]);

  const startTranscription = useCallback(async () => {
    startFailureRef.current = null;
    const ok = await sts.startTranscription();
    if (ok) {
      setManualAwaitingResume(false);
      log(
        activeSttMode === "manual"
          ? "▶️ startTranscription() — Web Speech listening"
          : "▶️ startTranscription() — VAD mic active",
        "info",
      );
    } else {
      const failure = startFailureRef.current;
      if (failure) {
        log(await explainStartFailure(failure), "error");
      } else {
        log("startTranscription() — already active or conversation not open", "warning");
      }
    }
  }, [activeSttMode, log, sts.startTranscription]);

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
          Hook state: sttMode={activeSttMode} · ready=
          {String(sts.ready)} · conversation=
          {String(sts.conversationActive)} · transcriptionActive=
          {String(sts.transcriptionActive)} · manualAwaitingResume=
          {String(manualAwaitingResume)} · micPaused={String(sts.micPaused)} ·
          agentState={sts.agentState} ·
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
        onChangeSettings={changeSettings}
        micPaused={sts.micPaused}
        onPauseMic={sts.pauseMicrophone}
        onResumeMic={() => void sts.resumeMicrophone()}
        activeSttMode={activeSttMode}
        manualAwaitingResume={manualAwaitingResume}
        transcriptionActive={sts.transcriptionActive}
        onStartTranscription={startTranscription}
        onPauseTranscription={pauseTranscription}
        onResumeTranscription={resumeTranscription}
        stopWordModelStatus={stopWordModelStatus}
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
