/** Languages offered in the picker. Any BCP-47 tag works in the library. */
export const STT_LANGUAGES: { tag: string; label: string }[] = [
  { tag: "en-US", label: "English (United States)" },
  { tag: "en-IN", label: "English (India)" },
  { tag: "en-GB", label: "English (United Kingdom)" },
  { tag: "hi-IN", label: "Hindi (India)" },
];

export function SttPanel({
  listening,
  ready,
  paused,
  language,
  packStatus,
  transcript,
  heardWords,
  onDevice,
  microphone,
  setup,
  onLanguageChange,
  onOnDeviceChange,
  onMicrophoneChange,
  onStart,
  onStop,
  onPause,
  onResume,
  onClear,
}: {
  listening: boolean;
  /** The browser has reported that it is really listening. */
  ready: boolean;
  /** The microphone is paused; the text heard so far is kept. */
  paused: boolean;
  language: string;
  /** On-device language pack state for `language` in this browser. */
  packStatus: string;
  onLanguageChange: (value: string) => void;
  transcript: string;
  heardWords: string[];
  onDevice: "off" | "prefer" | "require";
  microphone: "browser" | "managed";
  setup: string;
  onOnDeviceChange: (value: "off" | "prefer" | "require") => void;
  onMicrophoneChange: (value: "browser" | "managed") => void;
  onStart: () => void;
  onStop: () => void;
  onPause: () => void;
  onResume: () => void;
  onClear: () => void;
}) {
  return (
    <div className="card">
      <h2>🎤 Speech-to-Text Demo</h2>
      <label htmlFor="stt-language">Language:</label>
      <select
        id="stt-language"
        value={language}
        disabled={listening}
        onChange={(e) => onLanguageChange(e.target.value)}
      >
        {STT_LANGUAGES.map(({ tag, label }) => (
          <option key={tag} value={tag}>
            {label} — {tag}
          </option>
        ))}
      </select>
      <p id="stt-pack-status">
        On-device language pack, as this browser reports it:{" "}
        {packStatus || "checking…"}. An installed pack can show as
        "downloadable" until it is first used.
      </p>
      <label htmlFor="stt-on-device">Process speech on this device:</label>
      <select
        id="stt-on-device"
        value={onDevice}
        disabled={listening}
        onChange={(e) =>
          onOnDeviceChange(e.target.value as "off" | "prefer" | "require")
        }
      >
        <option value="off">Off — browser decides (default)</option>
        <option value="prefer">Prefer — on-device when possible</option>
        <option value="require">Require — never send audio out</option>
      </select>
      <label htmlFor="stt-microphone">Microphone feed:</label>
      <select
        id="stt-microphone"
        value={microphone}
        disabled={listening}
        onChange={(e) =>
          onMicrophoneChange(e.target.value as "browser" | "managed")
        }
      >
        <option value="browser">Browser's own (default)</option>
        <option value="managed">
          Managed — echo cancellation on (on-device only)
        </option>
      </select>
      {setup && <p id="stt-setup">{setup}</p>}
      {listening && (
        <p id="stt-ready">
          {paused
            ? "⏸️ Microphone paused — Resume to add more, or Stop to finish"
            : ready
              ? "🎤 Listening — speak now"
              : "⏳ Starting… the browser is not listening yet, wait before speaking"}
        </p>
      )}
      <div className="button-group">
        <button
          type="button"
          className="btn-primary"
          disabled={listening}
          onClick={onStart}
        >
          Start Listening
        </button>
        <button
          type="button"
          className="btn-danger"
          disabled={!listening}
          onClick={onStop}
        >
          Stop Listening
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={!listening}
          onClick={paused ? onResume : onPause}
        >
          {paused ? "Resume mic" : "Pause mic"}
        </button>
        <button type="button" className="btn-secondary" onClick={onClear}>
          Clear
        </button>
      </div>
      <label>Transcript:</label>
      <textarea
        readOnly
        value={transcript}
        placeholder="Your speech will appear here..."
      />
      <label>Heard Words:</label>
      <div className="heard-words">
        {heardWords.length === 0 ? (
          <em>No words yet</em>
        ) : (
          heardWords.map((w, i) => (
            <span key={`${w}-${i}`} className="word-chip">
              {w}
            </span>
          ))
        )}
      </div>
    </div>
  );
}
