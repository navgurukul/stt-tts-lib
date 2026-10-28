import { useEffect, useState } from "react";
import { LogProvider, useLog } from "./context/LogContext";
import { useSttDemo } from "./hooks/useSttDemo";
import { useTtsDemo } from "./hooks/useTtsDemo";
import { useStsDemo } from "./hooks/useStsDemo";
import { SttPanel } from "./components/SttPanel";
import { TtsPanel } from "./components/TtsPanel";
import { StsPanel } from "./components/StsPanel";
import { InfoPanel } from "./components/InfoPanel";
import { LogPanel } from "./components/LogPanel";
import "./styles/app.css";

type Tab = "sts" | "stt" | "tts" | "info";

function DemoApp() {
  const { log } = useLog();
  const [tab, setTab] = useState<Tab>("sts");
  const stt = useSttDemo(log);
  const tts = useTtsDemo(log);
  const sts = useStsDemo(log);

  useEffect(() => {
    log("Consumer sample loaded (React + SDK hook factories)", "success");
    return () => {
      sts.destroy();
      stt.destroy();
      tts.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount/unmount only
  }, []);

  const switchTab = (next: Tab) => {
    if (next === tab) return;
    if (tab === "stt") stt.stop();
    if (tab === "tts") tts.stopAudio();
    if (tab === "sts") sts.stop();
    setTab(next);
  };

  return (
    <div className="container">
      <h1>📦 STT-TTS Library Consumer Sample</h1>
      <p className="subtitle">
        React demo — SDK <code>initialize*</code> + <code>use*</code> factories
        (see Info tab)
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
          initLoading={sts.initLoading}
          conversationActive={sts.conversationActive}
          status={sts.status}
          userTranscript={sts.userTranscript}
          aiResponse={sts.aiResponse}
          locked={sts.ready || sts.initLoading}
          onInit={(form) => void sts.init(form)}
          onStart={() => void sts.start()}
          onStop={sts.stop}
        />
      )}
      {tab === "stt" && (
        <SttPanel
          listening={stt.listening}
          transcript={stt.transcript}
          heardWords={stt.heardWords}
          onStart={() => void stt.start()}
          onStop={stt.stop}
        />
      )}
      {tab === "tts" && (
        <TtsPanel
          ready={tts.ready}
          loading={tts.loading}
          playing={tts.playing}
          onPrefetch={(w) => void tts.prefetch(w)}
          onInit={(v, w) => void tts.init(v, w)}
          onSpeak={(t) => void tts.speak(t)}
          onStopAudio={tts.stopAudio}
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
