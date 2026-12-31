import { useState } from "react";
import { DEFAULT_DEMO_VOICE } from "../lib/voices";
import type { WasmFormConfig } from "../lib/wasmPaths";
import { VoicePicker } from "./VoicePicker";

const defaultWasm: WasmFormConfig = {
  enableWasmCache: true,
  wasmBaseUrl: "",
  onnxWasmUrl: "",
};

export function TtsPanel({
  ready,
  loading,
  playing,
  onPrefetch,
  onInit,
  onSpeak,
  onStopAudio,
}: {
  ready: boolean;
  loading: boolean;
  playing: boolean;
  onPrefetch: (wasm: WasmFormConfig) => void;
  onInit: (voiceId: string, wasm: WasmFormConfig) => void;
  onSpeak: (text: string) => void;
  onStopAudio: () => void;
}) {
  const [voiceId, setVoiceId] = useState(DEFAULT_DEMO_VOICE);
  const [text, setText] = useState(
    "Hello from the consumer sample. नमस्ते, आप कैसे हैं? आज हम science का एक नया chapter पढ़ेंगे।",
  );
  const [wasm, setWasm] = useState<WasmFormConfig>(defaultWasm);

  return (
    <div className="card">
      <h2>🔊 Text-to-Speech Demo</h2>
      <VoicePicker voiceId={voiceId} onChange={setVoiceId} />
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={wasm.enableWasmCache}
          onChange={(e) =>
            setWasm((w) => ({ ...w, enableWasmCache: e.target.checked }))
          }
        />
        Enable WASM cache (recommended)
      </label>
      <label>Optional: Self-hosted WASM base URL (no extension)</label>
      <input
        value={wasm.wasmBaseUrl}
        onChange={(e) => setWasm((w) => ({ ...w, wasmBaseUrl: e.target.value }))}
        placeholder="https://cdn.example.com/piper/en_US-hfc_female-medium"
      />
      <label>Optional: ONNX Runtime WASM URL</label>
      <input
        value={wasm.onnxWasmUrl}
        onChange={(e) => setWasm((w) => ({ ...w, onnxWasmUrl: e.target.value }))}
      />
      <div className="button-group">
        <button
          type="button"
          className="btn-secondary"
          onClick={() => onPrefetch(wasm)}
        >
          Prefetch WASM
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={loading}
          onClick={() => onInit(voiceId, wasm)}
        >
          Initialize TTS
        </button>
      </div>
      <label>Text to synthesize:</label>
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} />
      <div className="button-group">
        <button
          type="button"
          className="btn-primary"
          disabled={!ready}
          onClick={() => onSpeak(text)}
        >
          Synthesize &amp; Play
        </button>
        <button type="button" className="btn-danger" onClick={onStopAudio}>
          Stop Audio
        </button>
      </div>
      {playing && <p className="hint">Playing…</p>}
    </div>
  );
}
