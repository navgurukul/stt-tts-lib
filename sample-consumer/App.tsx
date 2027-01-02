import { useCallback, useEffect, useRef, useState } from "react";
import {
  getOnDeviceRecognitionStatus,
  useSpeechToSpeech,
  useSpeechToText,
  useTextToSpeech,
} from "speech-to-speech";
import { LogProvider, useLog } from "./context/LogContext";
import { SttPanel } from "./components/SttPanel";
import { TtsPanel } from "./components/TtsPanel";
import { StsPanel, runInterviewStart } from "./components/StsPanel";
import { InfoPanel } from "./components/InfoPanel";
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
import { wasmConfigFromForm, type WasmFormConfig } from "./lib/wasmPaths";
import { explainStartFailure } from "./lib/micHelp";
import "./styles/app.css";

type Tab = "sts" | "stt" | "tts" | "info";

const AGENT_STATUS: Record<string, string> = {
  idle: "Idle",
  listening: "🎤 Listening...",
  speaking: "🔊 Speaking...",
};

function DemoApp() {
  const { log } = useLog();
  const [tab, setTab] = useState<Tab>("sts");

  const chatHistoryRef = useRef<ChatTurn[]>([]);
  const llmRef = useRef({ apiEndpoint: "", apiKey: "", model: "" });
  const stsSpeakRef = useRef<
    (text: string, signal?: AbortSignal) => Promise<void>
  >(async () => {});
  const stsReadyRef = useRef<() => boolean>(() => false);
  const agentAbortRef = useRef<AbortController | null>(null);
  const interviewGenRef = useRef(0);

  const [finalTranscript, setFinalTranscript] = useState("");
  const [aiResponse, setAiResponse] = useState("");
  const [stsStatus, setStsStatus] = useState("Not initialized");
  const [stopWordModelStatus, setStopWordModelStatus] = useState("");
  const [activeSttMode, setActiveSttMode] = useState<"vad" | "manual">("vad");
  const [manualAwaitingResume, setManualAwaitingResume] = useState(false);

  const [sttOnDevice, setSttOnDevice] = useState<"off" | "prefer" | "require">("off");
  const [sttMicrophone, setSttMicrophone] = useState<"browser" | "managed">("browser");
  const [sttSetup, setSttSetup] = useState("");
  const [sttPaused, setSttPaused] = useState(false);
  const [sttLanguage, setSttLanguage] = useState("en-US");
  const [sttPackStatus, setSttPackStatus] = useState("");

  // Language packs differ by browser and operating system, so ask this one.
  useEffect(() => {
    let cancelled = false;
    setSttPackStatus("");
    void getOnDeviceRecognitionStatus(sttLanguage).then((status) => {
      if (!cancelled) setSttPackStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, [sttLanguage]);

  const stt = useSpeechToText({
    onLog: (msg, level) => log(`[STT] ${msg}`, level || "info"),
    onFinalTranscript: (text) => {
      log(`[STT] Final transcript: "${text}"`, "success");
    },
    onError: (error) => {
      setSttPaused(false);
      setSttSetup(`Stopped: ${error.message}`);
      log(`[STT] ${error.code}: ${error.message}`, "error");
    },
    onRecognitionSetup: (setup) => {
      const where = setup.onDevice
        ? "on this device"
        : `browser default (language pack: ${setup.onDeviceStatus})`;
      setSttSetup(`Processing: ${where} · Microphone: ${setup.microphone}`);
    },
    onListeningReady: (info) => {
      log(
        `[STT] Browser is listening: ${info.delayMs} ms after ${
          info.restart ? "a silent restart" : "start"
        }${info.onDevice ? " (on-device)" : ""}`,
        "success",
      );
    },
    onListeningInterrupted: () => {
      log("[STT] Browser stopped listening; reopening", "info");
    },
  });

  const tts = useTextToSpeech();

  /** The failure reported while the last startTranscription() was running. */
  const startFailureRef = useRef<{ code: string; message: string } | null>(null);

  const sts = useSpeechToSpeech({
    getConversationHistory: () => chatHistoryRef.current,
    onLog: (msg, level) => log(`[STT] ${msg}`, level || "info"),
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
        isReady: () => stsReadyRef.current(),
        speakSentences: (t, signal) => stsSpeakRef.current(t, signal),
        log,
        onReply: setAiResponse,
        signal: controller.signal,
      });
    },
    onAgentStateChange: (state) => {
      if (sts.ready) {
        setStsStatus(AGENT_STATUS[state] ?? state);
      }
    },
    onSpeakingChange: (speaking) => {
      if (speaking) setStsStatus("🎤 Listening...");
    },
  });

  stsSpeakRef.current = sts.speakSentences;
  stsReadyRef.current = sts.isTtsReady;

  useEffect(() => {
    tts.player.setStatusCallback((s) => log(`[Audio] ${s}`, "info"));
  }, [log, tts.player]);

  useEffect(() => {
    log("Consumer sample loaded (SDK React hooks from speech-to-speech/react)", "success");
  }, [log]);

  const initSts = useCallback(
    async (form: StsInitForm) => {
      setStsStatus("Initializing...");
      log("🚀 Initializing Speech-to-Speech...", "info");
      log("Loading VAD model (ORT + Silero)…", "info");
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
        sts.destroy();
        const mode = form.sttMode ?? "vad";
        setActiveSttMode(mode);
        await sts.initialize(toSpeechToSpeechInitConfig(form));
        setManualAwaitingResume(false);
        setStsStatus(
          mode === "manual"
            ? "Ready (manual mode)! Start, speak, then Pause transcription."
            : "Ready! Click Start to begin.",
        );
        log(
          `✅ Speech-to-Speech ready (mode=${mode}${
            mode === "vad" ? ", VAD loaded" : ""
          })`,
          "success",
        );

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
              ? "✓ LLM proxy reachable (NVIDIA key configured)"
              : "⚠ LLM proxy reachable but NVIDIA_API_KEY missing in server/.env",
            health.nvidiaKeyConfigured ? "success" : "warning",
          );
        } else if (health.status) {
          log(
            `⚠ LLM proxy health check failed (${health.status}). Run: cd server && npm start`,
            "warning",
          );
        } else {
          log(
            "⚠ Cannot reach LLM proxy. Start server (port 8787) and use /llm/v1/chat/completions",
            "warning",
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ STS init failed: ${message}`, "error");
        setStsStatus(`Init failed: ${message}`);
      }
    },
    [log, sts.destroy, sts.initialize],
  );

  const startSts = useCallback(
    async (aiStartsIntro: boolean) => {
      if (!sts.ready) {
        log("✗ Please initialize STS first", "error");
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
        log(`✗ Could not start conversation: ${message}`, "error");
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

  const pauseStsTranscription = useCallback(() => {
    const ok = sts.pauseTranscription();
    if (ok) {
      setManualAwaitingResume(true);
      log("⏸️ pauseTranscription() — final + fillers + agent turn", "info");
    } else {
      log("pauseTranscription() — nothing to finalize", "warning");
    }
  }, [log, sts.pauseTranscription]);

  const resumeStsTranscription = useCallback(() => {
    const ok = sts.resumeTranscription();
    if (ok) {
      setManualAwaitingResume(false);
      log("▶️ resumeTranscription() — listening for next utterance", "info");
    } else {
      log("resumeTranscription() — could not resume", "warning");
    }
  }, [log, sts.resumeTranscription]);

  const startStsTranscription = useCallback(async () => {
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

  const stopSts = useCallback(() => {
    interviewGenRef.current += 1;
    sts.stopConversation();
    setManualAwaitingResume(false);
    setStsStatus("Stopped");
    log("⏹️ Conversation stopped", "info");
  }, [log, sts.stopConversation]);

  /** End the session, so the settings unlock and another one can be tried. */
  const changeStsSettings = useCallback(() => {
    interviewGenRef.current += 1;
    agentAbortRef.current?.abort();
    sts.destroy();
    setManualAwaitingResume(false);
    setStopWordModelStatus("");
    setStsStatus("Not initialized");
    log("🧪 Session ended. Change a setting, then Initialize STS again", "info");
  }, [log, sts.destroy]);

  const startStt = useCallback(() => {
    log("Starting Speech-to-Text...", "info");
    setSttSetup("");
    stt.startTranscription({
      continueOnSilence: true,
      silenceThresholdMs: 5000,
      preserveTranscriptOnStart: false,
      language: sttLanguage,
      onDeviceRecognition: sttOnDevice,
      microphone: sttMicrophone,
    });
    log(`Start asked for (${sttLanguage}); waiting for the browser`, "info");
  }, [log, stt.startTranscription, sttLanguage, sttOnDevice, sttMicrophone]);

  const pauseStt = useCallback(() => {
    stt.pauseMicrophone();
    setSttPaused(true);
  }, [stt.pauseMicrophone]);

  const resumeStt = useCallback(() => {
    setSttPaused(false);
    stt.resumeMicrophone();
  }, [stt.resumeMicrophone]);

  const clearStt = useCallback(() => {
    stt.clearTranscription();
    log("Transcript cleared", "info");
  }, [log, stt.clearTranscription]);

  const stopStt = useCallback(() => {
    setSttPaused(false);
    stt.stopTranscription();
    log("✓ Listening stopped", "info");
  }, [log, stt.stopTranscription]);

  const prefetchTts = useCallback(
    async (wasm: WasmFormConfig) => {
      const { enableWasmCache, wasmPaths } = wasmConfigFromForm(wasm);
      if (enableWasmCache === false) {
        log("WASM cache is disabled. Enable it to prefetch.", "info");
        return;
      }
      try {
        log("Prefetching TTS WASM assets...", "info");
        await tts.prefetchAssets({ wasmPaths });
        log("✓ WASM assets cached", "success");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ Prefetch failed: ${message}`, "error");
      }
    },
    [log, tts.prefetchAssets],
  );

  const initTts = useCallback(
    async (voiceId: string, wasm: WasmFormConfig) => {
      try {
        log(`Initializing TTS (voice: ${voiceId})...`, "info");
        await tts.initialize({
          voiceId,
          ...wasmConfigFromForm(wasm),
          autoPlay: true,
        });
        log("✓ TTS ready", "success");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ TTS init failed: ${message}`, "error");
      }
    },
    [log, tts.initialize],
  );

  const speakTts = useCallback(
    async (text: string) => {
      if (!tts.isReady()) {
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
        await tts.player.waitUntilIdle();
        log(
          `✅ Playback complete (${(performance.now() - start).toFixed(0)}ms)`,
          "success",
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`✗ Synthesis failed: ${message}`, "error");
      }
    },
    [log, tts.isReady, tts.speakSentences, tts.player],
  );

  const stopTts = useCallback(() => {
    tts.stopSpeaking();
    log("Audio stopped", "info");
  }, [log, tts.stopSpeaking]);

  const switchTab = (next: Tab) => {
    if (next === tab) return;
    if (tab === "stt") stopStt();
    if (tab === "tts") stopTts();
    if (tab === "sts") stopSts();
    setTab(next);
  };

  return (
    <div className="container">
      <h1>📦 STT-TTS Library Consumer Sample</h1>
      <p className="subtitle">
        React demo — SDK hooks from <code>speech-to-speech</code> (see Info tab).{" "}
        <a href="/sts-only.html" className="link-light">
          STS-only page →
        </a>
      </p>

      <div className="tabs">
        <button
          type="button"
          className={`tab-btn ${tab === "sts" ? "active" : ""}`}
          onClick={() => switchTab("sts")}
        >
          🗣️ Speech-to-Speech
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "stt" ? "active" : ""}`}
          onClick={() => switchTab("stt")}
        >
          Speech-to-Text
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "tts" ? "active" : ""}`}
          onClick={() => switchTab("tts")}
        >
          Text-to-Speech
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "info" ? "active" : ""}`}
          onClick={() => switchTab("info")}
        >
          Library Info
        </button>
      </div>

      {tab === "sts" && (
        <StsPanel
          ready={sts.ready}
          initLoading={sts.initializing}
          conversationActive={sts.conversationActive}
          status={stsStatus}
          finalTranscript={finalTranscript}
          interimTranscript={sts.interimTranscript}
          aiResponse={aiResponse}
          locked={sts.ready || sts.initializing}
          onInit={(form) => void initSts(form)}
          onStart={(aiStartsIntro) => void startSts(aiStartsIntro)}
          onStop={stopSts}
          onChangeSettings={changeStsSettings}
          micPaused={sts.micPaused}
          onPauseMic={sts.pauseMicrophone}
          onResumeMic={() => void sts.resumeMicrophone()}
          activeSttMode={activeSttMode}
          manualAwaitingResume={manualAwaitingResume}
          transcriptionActive={sts.transcriptionActive}
          onStartTranscription={startStsTranscription}
          onPauseTranscription={pauseStsTranscription}
          onResumeTranscription={resumeStsTranscription}
          stopWordModelStatus={stopWordModelStatus}
        />
      )}
      {tab === "stt" && (
        <SttPanel
          listening={stt.listening}
          ready={stt.listeningReady}
          paused={sttPaused}
          language={sttLanguage}
          packStatus={sttPackStatus}
          onLanguageChange={setSttLanguage}
          transcript={stt.transcript}
          heardWords={stt.words}
          onDevice={sttOnDevice}
          microphone={sttMicrophone}
          setup={sttSetup}
          onOnDeviceChange={setSttOnDevice}
          onMicrophoneChange={setSttMicrophone}
          onStart={startStt}
          onStop={stopStt}
          onPause={pauseStt}
          onResume={resumeStt}
          onClear={clearStt}
        />
      )}
      {tab === "tts" && (
        <TtsPanel
          ready={tts.ready}
          loading={tts.initializing}
          playing={tts.isPlaying}
          onPrefetch={(w) => void prefetchTts(w)}
          onInit={(v, w) => void initTts(v, w)}
          onSpeak={(t) => void speakTts(t)}
          onStopAudio={stopTts}
        />
      )}
      {tab === "info" && <InfoPanel />}

      <LogPanel />
    </div>
  );
}

export default function App() {
  return (
    <LogProvider>
      <DemoApp />
    </LogProvider>
  );
}
