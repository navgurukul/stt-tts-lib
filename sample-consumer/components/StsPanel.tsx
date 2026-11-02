import { useMemo, useState } from "react";
import { parsePositiveInt } from "../lib/parsePositiveInt";
import type { WasmFormConfig } from "../lib/wasmPaths";
import type { StsInitForm } from "../lib/stsForm";

/** Spoken by TTS when “AI starts the introduction” is selected. */
export const INTERVIEW_INTRO =
  "Hi, thanks so much for joining me today. I'm a software engineer and I'm here to help you with your questions.";

type LogLevel = "info" | "success" | "error" | "warning";

/** Sample-only helper — uses existing STS hook methods, no SDK changes. */
export async function runInterviewStart(deps: {
  aiStartsIntro: boolean;
  startConversation: () => Promise<void>;
  pauseMicrophone: () => void;
  resumeMicrophone: () => Promise<void>;
  speakSentences: (text: string) => Promise<void>;
  waitUntilIdle: () => Promise<void>;
  onIntroDisplayed: (text: string) => void;
  recordAssistantIntro: (text: string) => void;
  log: (message: string, level?: LogLevel) => void;
  isConversationActive: () => boolean;
}): Promise<void> {
  const {
    aiStartsIntro,
    startConversation,
    pauseMicrophone,
    resumeMicrophone,
    speakSentences,
    waitUntilIdle,
    onIntroDisplayed,
    recordAssistantIntro,
    log,
    isConversationActive,
  } = deps;

  await startConversation();

  if (!aiStartsIntro) {
    log(
      "🎤 You start the interview — introduce yourself when you're ready",
      "success",
    );
    return;
  }

  // pauseMicrophone();
  onIntroDisplayed(INTERVIEW_INTRO);
  log("🎤 AI interviewer — intro playing (mic hold)", "info");
  try {
    await speakSentences(INTERVIEW_INTRO);
    await waitUntilIdle();
    if (!isConversationActive()) return;
    recordAssistantIntro(INTERVIEW_INTRO);
    log("Intro finished — respond when you're ready", "info");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`✗ Intro playback failed: ${message}`, "error");
  } finally {
    if (isConversationActive()) {
      await resumeMicrophone();
    }
  }
}

const defaultWasm: WasmFormConfig = {
  enableWasmCache: true,
  wasmBaseUrl: "",
  onnxWasmUrl: "",
};

export function StsPanel({
  ready,
  initLoading,
  conversationActive,
  status,
  finalTranscript,
  interimTranscript,
  aiResponse,
  locked,
  onInit,
  onStart,
  onStop,
  micPaused = false,
  onPauseMic,
  onResumeMic,
}: {
  ready: boolean;
  initLoading: boolean;
  conversationActive: boolean;
  status: string;
  finalTranscript: string;
  interimTranscript: string;
  aiResponse: string;
  locked: boolean;
  onInit: (form: StsInitForm) => void;
  onStart: (aiStartsIntro: boolean) => void;
  onStop: () => void;
  micPaused?: boolean;
  onPauseMic?: () => void;
  onResumeMic?: () => void;
}) {
  const [aiStartsIntro, setAiStartsIntro] = useState(true);
  const [voiceId, setVoiceId] = useState("en_US-hfc_female-medium");
  const [apiEndpoint, setApiEndpoint] = useState("/llm/v1/chat/completions");
  const [apiKey, setApiKey] = useState("dev-local");
  const [model, setModel] = useState("openai/gpt-oss-20b");
  const [shortFiller, setShortFiller] = useState(true);
  const [longFiller, setLongFiller] = useState(true);
  const [shortDelay, setShortDelay] = useState("5000");
  const [longDelay, setLongDelay] = useState("10000");
  const [fillerTimeout, setFillerTimeout] = useState("15000");
  const [languageHint, setLanguageHint] = useState("English");
  const [wasm, setWasm] = useState<WasmFormConfig>(defaultWasm);

  const fillersOn = shortFiller || longFiller;

  const form: StsInitForm = useMemo(
    () => ({
      voiceId,
      apiEndpoint,
      apiKey,
      model,
      wasm,
      heuristics: {
        shortFillerWords: shortFiller,
        longFillerWords: longFiller,
        shortFillerDelayMs: parsePositiveInt(shortDelay, 5000),
        longFillerDelayMs: parsePositiveInt(longDelay, 10000),
        fillerRequestTimeoutMs: parsePositiveInt(fillerTimeout, 15000),
        languageHint: languageHint.trim() || "English",
      },
    }),
    [
      voiceId,
      apiEndpoint,
      apiKey,
      model,
      wasm,
      shortFiller,
      longFiller,
      shortDelay,
      longDelay,
      fillerTimeout,
      languageHint,
    ],
  );

  const fieldDisabled = locked || initLoading;

  return (
    <div className="card">
      <h2>🗣️ Speech-to-Speech Demo</h2>
      <p className="hint">
        Speak → LLM (your server) → AI voice. SDK handles VAD, fillers, and TTS
        queue.
      </p>

      <label>Heuristics API (OpenAI-compatible chat):</label>
      <input
        disabled={fieldDisabled}
        value={apiEndpoint}
        onChange={(e) => setApiEndpoint(e.target.value)}
      />
      <div className="config-grid">
        <input
          type="password"
          disabled={fieldDisabled}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="API key (your server)"
        />
        <input
          disabled={fieldDisabled}
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder="Model id"
        />
      </div>
      <p className="hint">
        POST <code>{`{ model, messages, stream: false }`}</code> with Bearer
        token. Use <code>/llm/*</code> proxy → <code>server/</code> on 8787.
      </p>

      <label>Voice ID:</label>
      <input
        disabled={fieldDisabled}
        value={voiceId}
        onChange={(e) => setVoiceId(e.target.value)}
      />

      <div className="config-panel">
        <h3>⚙️ Listening &amp; filler settings</h3>
        <label className="toggle-row">
          <input
            type="checkbox"
            disabled={fieldDisabled}
            checked={shortFiller}
            onChange={(e) => setShortFiller(e.target.checked)}
          />
          Short filler words
        </label>
        <label className="toggle-row">
          <input
            type="checkbox"
            disabled={fieldDisabled}
            checked={longFiller}
            onChange={(e) => setLongFiller(e.target.checked)}
          />
          Long filler words
        </label>
        <div className="config-grid">
          <div>
            <label>Short filler delay (ms)</label>
            <input
              type="number"
              disabled={fieldDisabled || !fillersOn}
              value={shortDelay}
              onChange={(e) => setShortDelay(e.target.value)}
            />
          </div>
          <div>
            <label>Long filler delay (ms)</label>
            <input
              type="number"
              disabled={fieldDisabled || !fillersOn}
              value={longDelay}
              onChange={(e) => setLongDelay(e.target.value)}
            />
          </div>
          <div>
            <label>Filler LLM timeout (ms, 15000 = 15s)</label>
            <input
              type="number"
              disabled={fieldDisabled || !fillersOn}
              value={fillerTimeout}
              onChange={(e) => setFillerTimeout(e.target.value)}
            />
          </div>
          <div>
            <label>Filler language hint</label>
            <input
              disabled={fieldDisabled || !fillersOn}
              value={languageHint}
              onChange={(e) => setLanguageHint(e.target.value)}
            />
          </div>
        </div>
      </div>

      <div className="config-panel">
        <h3>🎙️ Interview start (demo)</h3>
        <p className="hint">
          Two flows: the AI can open with the scripted intro below, or you speak
          first and introduce yourself after the mic is live.
        </p>
        <label className="toggle-row">
          <input
            type="checkbox"
            disabled={fieldDisabled || conversationActive}
            checked={aiStartsIntro}
            onChange={(e) => setAiStartsIntro(e.target.checked)}
          />
          AI starts the introduction
        </label>
        {aiStartsIntro && (
          <>
            <label>Introduction script (TTS):</label>
            <textarea readOnly value={INTERVIEW_INTRO} rows={4} />
          </>
        )}
      </div>

      <p className="status-line">Status: {status}</p>

      <div className="button-group">
        <button
          type="button"
          className="btn-primary"
          disabled={fieldDisabled || ready}
          onClick={() => onInit(form)}
        >
          Initialize STS
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={!ready || conversationActive}
          onClick={() => onStart(aiStartsIntro)}
        >
          Start conversation
        </button>
        <button
          type="button"
          className="btn-danger"
          disabled={!conversationActive}
          onClick={onStop}
        >
          Stop
        </button>
        {onPauseMic && onResumeMic && (
          <>
            <button
              type="button"
              disabled={!conversationActive || micPaused}
              onClick={onPauseMic}
            >
              Pause mic
            </button>
            <button
              type="button"
              disabled={!conversationActive || !micPaused}
              onClick={onResumeMic}
            >
              Resume mic
            </button>
          </>
        )}
      </div>

      <label>🎤 Final transcript:</label>
      <textarea readOnly value={finalTranscript} rows={3} />
      <label>🎤 Your speech:</label>
      <textarea readOnly value={interimTranscript} rows={3} />
      <label>🤖 AI response:</label>
      <textarea readOnly value={aiResponse} rows={3} />
    </div>
  );
}
