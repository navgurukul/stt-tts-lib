export function SttPanel({
  listening,
  transcript,
  heardWords,
  onStart,
  onStop,
}: {
  listening: boolean;
  transcript: string;
  heardWords: string[];
  onStart: () => void;
  onStop: () => void;
}) {
  return (
    <div className="card">
      <h2>🎤 Speech-to-Text Demo</h2>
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
