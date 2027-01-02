import { useMemo, useState } from "react";
import { parsePositiveInt } from "../lib/parsePositiveInt";
import { DEFAULT_DEMO_VOICE } from "../lib/voices";
import { VoicePicker } from "./VoicePicker";
import type { WasmFormConfig } from "../lib/wasmPaths";
import {
  DEMO_STOP_WORD_MODEL_URLS,
  defaultTryForm,
  type StsInitForm,
  type StsTryForm,
} from "../lib/stsForm";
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
  onChangeSettings,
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
  stopWordModelStatus = "",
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
  /** Ends the session so that the settings can be changed and tried again. */
  onChangeSettings?: () => void;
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
  /** What the stop-word model last reported: loading, ready, failed, what it heard. */
  stopWordModelStatus?: string;
}) {
  const [aiStartsIntro, setAiStartsIntro] = useState(true);
  const [manualSttMode, setManualSttMode] = useState(false);
  const [voiceId, setVoiceId] = useState(DEFAULT_DEMO_VOICE);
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
  const [tryOut, setTryOut] = useState<StsTryForm>(defaultTryForm);

  const fillersOn = shortFiller || longFiller;

  const form: StsInitForm = useMemo(
    () => ({
      voiceId,
      apiEndpoint,
      apiKey,
      model,
      sttMode: manualSttMode ? "manual" : "vad",
      wasm,
      // These three only exist in VAD mode.
      tryOut: manualSttMode ? defaultTryForm : tryOut,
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
      wasm,
      tryOut,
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

      <VoicePicker voiceId={voiceId} disabled={fieldDisabled} onChange={setVoiceId} />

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
        <h3>🧪 Try it on and off</h3>
        <p className="hint">
          Each of these changes how a conversation feels. Pick a setting,
          Initialize STS and talk; then press Change settings, pick the
          other setting and do the same again. The log says which settings a
          conversation started with.
          “Library default” is what an app gets when it sets nothing.
          {manualSttMode ? " Not used in manual STT mode." : ""}
        </p>
        <div className="config-grid">
          <div>
            <label htmlFor="try-listen-ahead">
              Listen before you speak (<code>listenAhead</code>)
            </label>
            <select
              id="try-listen-ahead"
              disabled={fieldDisabled || manualSttMode}
              value={tryOut.listenAhead}
              onChange={(e) =>
                setTryOut((t) => ({
                  ...t,
                  listenAhead: e.target.value as StsTryForm["listenAhead"],
                }))
              }
            >
              <option value="default">
                Library default (on on a laptop, off on a phone)
              </option>
              <option value="off">Off</option>
              <option value="on">On</option>
              <option value="always">
                Always (also while the assistant speaks)
              </option>
            </select>
            <p className="hint">
              Off: the first words of a turn can be lost. Always: one word
              such as “stop” can interrupt; best with headphones.
            </p>
          </div>
          <div>
            <label htmlFor="try-shared-microphone">
              One microphone for both (<code>sharedMicrophone</code>)
            </label>
            <select
              id="try-shared-microphone"
              disabled={fieldDisabled || manualSttMode}
              value={tryOut.sharedMicrophone}
              onChange={(e) =>
                setTryOut((t) => ({
                  ...t,
                  sharedMicrophone: e.target
                    .value as StsTryForm["sharedMicrophone"],
                }))
              }
            >
              <option value="default">
                Library default (on on a laptop, off on a phone)
              </option>
              <option value="off">Off</option>
              <option value="on">On</option>
            </select>
            <p className="hint">
              On: speech recognition hears the echo-cancelled microphone, so
              it does not write down the assistant’s own words.
            </p>
          </div>
          <div>
            <label htmlFor="try-echo-guard">
              Echo guard (<code>echoGuard</code>)
            </label>
            <select
              id="try-echo-guard"
              disabled={fieldDisabled || manualSttMode}
              value={tryOut.echoGuard}
              onChange={(e) =>
                setTryOut((t) => ({
                  ...t,
                  echoGuard: e.target.value as StsTryForm["echoGuard"],
                }))
              }
            >
              <option value="default">Library default (on)</option>
              <option value="off">Off</option>
              <option value="on">On</option>
            </select>
            <p className="hint">
              Off: on loudspeakers the assistant can interrupt itself. On: a
              quiet voice may not interrupt it.
            </p>
          </div>
          <div>
            <label htmlFor="try-stop-word-model">
              Stop-word model, an experiment (<code>stopWordModel</code>)
            </label>
            <select
              id="try-stop-word-model"
              disabled={fieldDisabled || manualSttMode}
              value={tryOut.stopWordModel ?? "off"}
              onChange={(e) =>
                setTryOut((t) => ({
                  ...t,
                  stopWordModel: e.target
                    .value as StsTryForm["stopWordModel"],
                }))
              }
            >
              <option value="off">Off (library default)</option>
              <option value="listen">
                Listening only (reports what it hears, stops nothing)
              </option>
              <option value="on">On (a lone “stop” stops the reply)</option>
            </select>
            <p className="hint">
              A small speech model in this page listens for “stop”, “wait”
              and “no”, which Chrome seldom writes when they are said alone
              over the assistant. On: say one of them while the assistant
              speaks. The first time, about 35 MB is downloaded from the
              address below; the browser keeps it.
            </p>
            <select
              id="try-stop-word-language"
              aria-label="Stop-word model language"
              disabled={
                fieldDisabled ||
                manualSttMode ||
                (tryOut.stopWordModel ?? "off") === "off"
              }
              value={tryOut.stopWordLanguage ?? "en"}
              onChange={(e) =>
                setTryOut((t) => ({
                  ...t,
                  stopWordLanguage: e.target
                    .value as StsTryForm["stopWordLanguage"],
                }))
              }
            >
              <option value="en">English words: stop, wait, no</option>
              <option value="hi">
                Hindi words: रुको, रुकिए, बस, नहीं (tried with computer voices
                only)
              </option>
            </select>
            <input
              aria-label="Stop-word model address"
              disabled={
                fieldDisabled ||
                manualSttMode ||
                (tryOut.stopWordModel ?? "off") === "off"
              }
              value={tryOut.stopWordModelUrl ?? ""}
              placeholder={
                DEMO_STOP_WORD_MODEL_URLS[tryOut.stopWordLanguage ?? "en"]
              }
              onChange={(e) =>
                setTryOut((t) => ({ ...t, stopWordModelUrl: e.target.value }))
              }
            />
            <label htmlFor="try-stop-word-quiet">
              <input
                id="try-stop-word-quiet"
                type="checkbox"
                disabled={
                  fieldDisabled ||
                  manualSttMode ||
                  (tryOut.stopWordModel ?? "off") === "off"
                }
                checked={tryOut.stopWordQuietMoment === true}
                onChange={(e) =>
                  setTryOut((t) => ({
                    ...t,
                    stopWordQuietMoment: e.target.checked,
                  }))
                }
              />{" "}
              Also in a quiet moment (<code>quietMoment</code>, off by default)
            </label>
            <p className="hint">
              Ticked: say one of the words while the assistant is silent. If
              Chrome writes nothing for the word, the model’s word is your
              turn. Unticked: such a word is lost when Chrome misses it. With
              “Listening only” it is reported and not taken.
            </p>
            <p className="hint" id="stop-word-model-status" aria-live="polite">
              {(tryOut.stopWordModel ?? "off") === "off"
                ? "Model: off. Nothing is downloaded."
                : `Model: ${stopWordModelStatus || "not started yet. It loads when a conversation starts."}`}
            </p>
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
        {onChangeSettings && (
          <button
            type="button"
            className="btn-primary"
            disabled={!ready}
            onClick={onChangeSettings}
          >
            Change settings
          </button>
        )}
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
