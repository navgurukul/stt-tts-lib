import { useMemo, useState } from "react";
import { parsePositiveInt } from "../lib/parsePositiveInt";
import type { WasmFormConfig } from "../lib/wasmPaths";
import type { StsInitForm } from "../lib/stsForm";
import {
  DEFAULT_NVIDIA_CHAT_MODEL,
  defaultNvidiaApiKey,
  NVIDIA_CHAT_COMPLETIONS_URL,
} from "../lib/stsAgentTurn";

/** Spoken by TTS when “AI starts the introduction” is selected. */
export const INTERVIEW_INTRO =
  "Hi, thanks so much for joining me today. I'm a software engineer and I'm here to help you with your questions.";

type LogLevel = "info" | "success" | "error" | "warning";

/** Sample-only helper — uses existing STS hook methods, no SDK changes. */
export async function runInterviewStart(deps: {
  aiStartsIntro: boolean;
  manualMode?: boolean;
  startConversation: () => Promise<void>;
  speakSentences: (text: string) => Promise<void>;
  waitUntilIdle: () => Promise<void>;
  onIntroDisplayed: (text: string) => void;
  recordAssistantIntro: (text: string) => void;
  log: (message: string, level?: LogLevel) => void;
  isConversationActive: () => boolean;
}): Promise<void> {
  const {
    aiStartsIntro,
    manualMode = false,
    startConversation,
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
      manualMode
        ? "🎤 Session open — click Start transcription when ready to speak"
        : "🎤 Session open — click Start transcription (VAD) when ready to speak",
      "success",
    );
    return;
  }

  onIntroDisplayed(INTERVIEW_INTRO);
  log(
    manualMode
      ? "🎤 AI intro playing (no mic yet — Start transcription after)"
      : "🎤 AI intro playing",
    "info",
  );
  try {
    await speakSentences(INTERVIEW_INTRO);
    await waitUntilIdle();
    if (!isConversationActive()) return;
    recordAssistantIntro(INTERVIEW_INTRO);
    log(
      manualMode
        ? "Intro finished — click Start transcription when ready"
        : "Intro finished — respond when you're ready",
      "info",
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`✗ Intro playback failed: ${message}`, "error");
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
  activeSttMode = "vad",
  manualAwaitingResume = false,
  transcriptionActive = false,
  onStartTranscription,
  onPauseTranscription,
  onResumeTranscription,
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
  /** Set after Initialize from {@link StsInitForm.sttMode}. */
  activeSttMode?: "vad" | "manual";
  /** Manual mode: utterance finalized; waiting for Resume transcription. */
  manualAwaitingResume?: boolean;
  /** From {@link useSpeechToSpeech} — Web Speech capturing an open manual utterance. */
  transcriptionActive?: boolean;
  onStartTranscription?: () => void;
  onPauseTranscription?: () => void;
  onResumeTranscription?: () => void;
}) {
  const [aiStartsIntro, setAiStartsIntro] = useState(true);
  const [manualSttMode, setManualSttMode] = useState(false);
  const [smartEndOfTurn, setSmartEndOfTurn] = useState(false);
  const [voiceId, setVoiceId] = useState("en_US-hfc_female-medium");
  const [apiEndpoint, setApiEndpoint] = useState(NVIDIA_CHAT_COMPLETIONS_URL);
  const [apiKey, setApiKey] = useState(defaultNvidiaApiKey);
  const [model, setModel] = useState(DEFAULT_NVIDIA_CHAT_MODEL);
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
      sttMode: manualSttMode ? "manual" : "vad",
      endOfTurn: smartEndOfTurn && !manualSttMode ? "smart" : "silence",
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
      manualSttMode,
      smartEndOfTurn,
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
        Speak → LLM (your server) → AI voice. SDK handles fillers and TTS queue.
        {activeSttMode === "manual"
          ? " Manual mode: use Pause transcription when done speaking."
          : " VAD mode: utterance ends automatically on silence."}
      </p>

      <label className="toggle-row">
        <input
          type="checkbox"
          disabled={fieldDisabled}
          checked={manualSttMode}
          onChange={(e) => setManualSttMode(e.target.checked)}
        />
        Manual STT mode (no VAD — pause transcription to finalize)
      </label>
      <label className="toggle-row">
        <input
          type="checkbox"
          disabled={fieldDisabled || manualSttMode}
          checked={smartEndOfTurn && !manualSttMode}
          onChange={(e) => setSmartEndOfTurn(e.target.checked)}
        />
        Smart end of turn (experimental — a small model judges whether you
        have finished speaking; first use downloads about 9 MB)
      </label>
      {manualSttMode && !locked && (
        <p className="hint">
          Initialize, then Start conversation. Click{" "}
          <strong>Pause transcription</strong> to emit final text and run the
          agent; <strong>Resume transcription</strong> for the next turn.
        </p>
      )}
      {locked && activeSttMode === "manual" && (
        <p className="hint">
          Active mode: <strong>manual</strong> (re-initialize to switch).
        </p>
      )}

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
          placeholder="NVIDIA API key (nvapi-…)"
        />
        <input
          disabled={fieldDisabled}
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder="Model id"
        />
      </div>
      <p className="hint">
        POST with Bearer token. Default <code>/nvidia/*</code> is proxied to
        NVIDIA Integrate (dev/preview). Optional <code>/llm/*</code> → port 8787.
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

      {onStartTranscription && (
        <div className="config-panel manual-transcription-panel">
          <h3>🎙️ Listening</h3>
          <p className="hint">
            {activeSttMode === "manual"
              ? "Start transcription for Web Speech; Pause when done; Resume for the next turn."
              : "Start transcription enables VAD (Web Speech after you speak). Session alone does not open the mic."}
          </p>
          <div className="button-group">
            <button
              type="button"
              className="btn-primary"
              disabled={
                !conversationActive ||
                transcriptionActive ||
                micPaused ||
                (activeSttMode === "manual" && manualAwaitingResume)
              }
              onClick={() => void onStartTranscription()}
            >
              Start transcription
            </button>
            {activeSttMode === "manual" && onPauseTranscription && (
              <>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={
                    !conversationActive ||
                    (!transcriptionActive && !micPaused) ||
                    manualAwaitingResume
                  }
                  onClick={onPauseTranscription}
                >
                  Pause transcription
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!conversationActive || !manualAwaitingResume}
                  onClick={() => onResumeTranscription?.()}
                >
                  Resume transcription
                </button>
              </>
            )}
          </div>
        </div>
      )}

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
