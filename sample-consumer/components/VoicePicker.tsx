import { useState } from "react";
import { DEFAULT_DEMO_VOICE, DEMO_VOICES } from "../lib/voices";

const OTHER = "other";

export function VoicePicker({
  voiceId,
  disabled,
  onChange,
}: {
  voiceId: string;
  disabled?: boolean;
  onChange: (voiceId: string) => void;
}) {
  const [typing, setTyping] = useState(!DEMO_VOICES.some((voice) => voice.id === voiceId));

  return (
    <>
      <label htmlFor="voice">Voice:</label>
      <select
        id="voice"
        disabled={disabled}
        value={typing ? OTHER : voiceId}
        onChange={(e) => {
          const other = e.target.value === OTHER;
          setTyping(other);
          if (!other) onChange(e.target.value);
        }}
      >
        {DEMO_VOICES.map((voice) => (
          <option key={voice.id} value={voice.id}>
            {voice.label}
          </option>
        ))}
        <option value={OTHER}>Another Piper voice…</option>
      </select>
      {typing && (
        <input
          aria-label="Piper voice ID"
          disabled={disabled}
          value={voiceId}
          onChange={(e) => onChange(e.target.value)}
          placeholder="en_US-lessac-high"
        />
      )}
      {voiceId === DEFAULT_DEMO_VOICE && !typing && (
        <p className="hint">Write Hindi in Devanagari. Hindi in English letters is read as English.</p>
      )}
    </>
  );
}
