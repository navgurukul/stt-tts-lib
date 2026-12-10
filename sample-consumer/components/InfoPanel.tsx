export function InfoPanel() {
  return (
    <div className="card">
      <h2>📚 Library Information</h2>
      <h3>React hooks (<code>speech-to-speech/react</code>)</h3>
      <ul>
        <li>
          <code>useSpeechToText(handlers?)</code> —{" "}
          <code>listening</code>, <code>transcript</code>,{" "}
          <code>startTranscription</code> / <code>stopTranscription</code>
        </li>
        <li>
          <code>useTextToSpeech()</code> — <code>initialize(config)</code>,{" "}
          <code>speak</code>, <code>speakSentences</code>, <code>ready</code>,{" "}
          <code>isPlaying</code>
        </li>
        <li>
          <code>useSpeechToSpeech(handlers?)</code> —{" "}
          <code>initialize(config)</code>, <code>startConversation</code>,{" "}
          <code>speak</code>, <code>agentState</code>, <code>interimTranscript</code>
        </li>
        <li>
          <code>useSharedAudioPlayer(config?)</code> — shared queue +{" "}
          <code>isPlaying</code>
        </li>
      </ul>

      <h3>Non-React / advanced</h3>
      <p>
        Main export <code>speech-to-speech</code> still has{" "}
        <code>initialize*</code> and <code>create*Controls</code> for vanilla
        apps. Deprecated aliases <code>useSpeechToSpeech</code> on the main
        export are factories, not React hooks.
      </p>
      <p>
        <a href="/sts-only.html">STS-only demo</a> — imports only{" "}
        <code>useSpeechToSpeech</code> (no separate STT/TTS/player hooks in app
        code).
      </p>
      <p>
        This sample wires hooks in <code>App.tsx</code> and keeps demo-only LLM
        logic in <code>lib/stsAgentTurn.ts</code>.
      </p>
    </div>
  );
}
