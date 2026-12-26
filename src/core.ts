/**
 * Framework-free API for `speech-to-speech`.
 *
 * Everything here works without React. Vanilla, Vue, Svelte and other apps
 * import from `speech-to-speech/core`:
 *
 * @example
 * import { initializeTextToSpeech, setSpeechLogLevel } from "speech-to-speech/core";
 *
 * React apps keep importing from `speech-to-speech`, which re-exports all of
 * this plus the hooks.
 */

export {
  initializeSpeechToText,
  createSpeechToTextControls,
} from "./consumer/speech-to-text.js";
export {
  initializeTextToSpeech,
  prefetchTextToSpeechAssets,
  createTextToSpeechControls,
} from "./consumer/text-to-speech.js";
export {
  initializeSpeechToSpeech,
  createSpeechToSpeechControls,
} from "./consumer/speech-to-speech.js";
// The `initialize*` functions only store settings and load files. These
// `create*` functions are what listens, speaks and holds a conversation:
// the hooks are thin wrappers around them, and an app without React calls
// them itself.
export { createSharedAudioPlayer } from "./consumer/shared-audio-player.js";

export {
  createFillerCompletionFromServer,
  resolveFillerCompletion,
  assertFillerLlmConfigured,
  partialTranscriptHasSpeech,
  buildFillerLlmUserMessage,
  DEFAULT_SHORT_FILLER_SYSTEM_PROMPT,
  DEFAULT_LONG_FILLER_SYSTEM_PROMPT,
} from "./consumer/filler-llm.js";

export { getCompatibilityInfo } from "./stt/stt-logic.js";
export {
  supportsOnDeviceRecognition,
  getOnDeviceRecognitionStatus,
  installOnDeviceRecognition,
  supportsRecognitionAudioTrack,
} from "./stt/recognition-capabilities.js";

export {
  setSpeechLogLevel,
  getSpeechLogLevel,
  type SpeechConsoleLogLevel,
} from "./internal/logger.js";

export {
  getSpeechAudioState,
  addSpeechAudioStateListener,
} from "./consumer/speech-audio-state.js";

export type {
  LogLevel,
  SpeechLogHandler,
  SpeechToTextInitConfig,
  SpeechToTextHandlers,
  SpeechToTextControls,
  TextToSpeechControls,
  SpeechToSpeechControls,
  TextToSpeechInitConfig,
  SpeechToSpeechInitConfig,
  SpeechToSpeechSttConfig,
  SpeechToSpeechSttMode,
  SpeechToSpeechVadConfig,
  SpeechToSpeechHandlers,
  SpeechToSpeechHeuristics,
  SpeechToSpeechAgentState,
  StopWordModelConfig,
  StopWordModelEvent,
  SpeechConversationTurn,
  CompleteFillerFn,
  FillerLlmRequest,
  FillerChatCompletionRequest,
  FillerLlmPurpose,
  FillerLlmMessage,
  SharedAudioPlayer,
  SharedAudioPlayerConfig,
  SpeechAudioState,
  SpeechRecognitionFailure,
  TranscriptDedupeMode,
  VoiceDownloadProgress,
  OnDeviceRecognitionMode,
  OnDeviceRecognitionQuality,
  OnDeviceRecognitionStatus,
  RecognitionMicrophone,
  RecognitionSetup,
  ListeningReadyInfo,
} from "./consumer/types.js";

export type { CompatibilityInfo } from "./stt/stt-logic.js";
export type { StopWordModel } from "./stt/stop-word-model.js";
export type { WasmPaths } from "./tts/wasm-cache.js";
