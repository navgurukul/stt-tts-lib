export function InfoPanel() {
  return (
    <div className="card">
      <h2>📚 Library Information</h2>
      <h3>Consumer hooks (main export)</h3>
      <ul>
        <li>
          <code>initializeSpeechToText</code> / <code>useSpeechToText</code>
        </li>
        <li>
          <code>initializeTextToSpeech</code> / <code>useTextToSpeech</code>
        </li>
        <li>
          <code>initializeSpeechToSpeech</code> /{" "}
          <code>useSpeechToSpeech</code>
        </li>
        <li>
          <code>useSharedAudioPlayer</code> /{" "}
          <code>prefetchTextToSpeechAssets</code>
        </li>
      </ul>

      <h3>React apps: use SDK factories in refs</h3>
      <p>
        Names like <code>useSpeechToSpeech</code> are <strong>not</strong> React
        hooks. Call them once after <code>await initializeSpeechToSpeech(...)</code>
        , store controls in a <code>useRef</code>, and wire callbacks to{" "}
        <code>useState</code>. Each demo hook exposes <code>destroy()</code> for
        unmount cleanup (STS → <code>agent.destroy()</code>, STT →{" "}
        <code>destroyTranscription()</code>, TTS → stop + clear queue).
      </p>
      <p>
        See <code>sample-consumer/hooks/useStsDemo.ts</code> and README.md.
      </p>
    </div>
  );
}
