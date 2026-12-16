/**
 * Consumer-facing public API for `speech-to-speech`.
 *
 * Import hooks, init helpers, and types from the package root:
 *
 * @example
 * import { useSpeechToSpeech, type SpeechToSpeechInitConfig } from "speech-to-speech";
 *
 * Next.js App Router: use these exports only in Client Components (`"use client"`).
 *
 * This entry needs React. Apps without React import the same helpers (minus
 * the hooks) from `speech-to-speech/core`.
 */

export { useSpeechToText } from "./consumer/react/use-speech-to-text.js";
export { useTextToSpeech } from "./consumer/react/use-text-to-speech.js";
export { useSpeechToSpeech } from "./consumer/react/use-speech-to-speech.js";
export {
  useSharedAudioPlayer,
  type UseSharedAudioPlayerOptions,
  type UseSharedAudioPlayerResult,
} from "./consumer/react/use-shared-audio-player.js";

export * from "./core.js";
