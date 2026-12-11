/**
 * Consumer-facing public API for `speech-to-speech`.
 *
 * Import hooks, init helpers, and types from the package root:
 *
 * @example
 * import { useSpeechToSpeech, type SpeechToSpeechInitConfig } from "speech-to-speech";
 *
 * Next.js App Router: use these exports only in Client Components (`"use client"`).
 */

export { useSpeechToText } from "./consumer/react/use-speech-to-text.js";
export { useTextToSpeech } from "./consumer/react/use-text-to-speech.js";
export { useSpeechToSpeech } from "./consumer/react/use-speech-to-speech.js";
export {
  useSharedAudioPlayer,
  type UseSharedAudioPlayerOptions,
  type UseSharedAudioPlayerResult,
} from "./consumer/react/use-shared-audio-player.js";

export { initializeSpeechToText } from "./consumer/speech-to-text.js";
export {
  initializeTextToSpeech,
  prefetchTextToSpeechAssets,
} from "./consumer/text-to-speech.js";
export { initializeSpeechToSpeech } from "./consumer/speech-to-speech.js";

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
  getSpeechAudioState,
  addSpeechAudioStateListener,
} from "./consumer/speech-audio-state.js";

export type {
  LogLevel,
  SpeechLogHandler,
  SpeechToTextInitConfig,
  SpeechToTextHandlers,
  TextToSpeechInitConfig,
  SpeechToSpeechInitConfig,
  SpeechToSpeechSttConfig,
  SpeechToSpeechSttMode,
  SpeechToSpeechVadConfig,
  SpeechToSpeechHandlers,
  SpeechToSpeechHeuristics,
  SpeechToSpeechAgentState,
  SpeechConversationTurn,
  CompleteFillerFn,
  FillerLlmRequest,
  FillerChatCompletionRequest,
  FillerLlmPurpose,
  FillerLlmMessage,
  SharedAudioPlayer,
  SharedAudioPlayerConfig,
  SpeechAudioState,
} from "./consumer/types.js";

export type { CompatibilityInfo } from "./stt/stt-logic.js";
export type { WasmPaths } from "./tts/wasm-cache.js";
