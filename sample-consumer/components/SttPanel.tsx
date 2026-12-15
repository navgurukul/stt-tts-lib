export function SttPanel({
  listening,
  transcript,
  heardWords,
  onDevice,
  microphone,
  setup,
  onOnDeviceChange,
  onMicrophoneChange,
  onStart,
  onStop,
}: {
  listening: boolean;
  transcript: string;
  heardWords: string[];
  onDevice: "off" | "prefer" | "require";
  microphone: "browser" | "managed";
  setup: string;
  onOnDeviceChange: (value: "off" | "prefer" | "require") => void;
  onMicrophoneChange: (value: "browser" | "managed") => void;
  onStart: () => void;
  onStop: () => void;
}) {
  return (
    <div className="card">
      <h2>🎤 Speech-to-Text Demo</h2>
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
