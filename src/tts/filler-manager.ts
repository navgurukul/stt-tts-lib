/**
 * stt-tts-lib - Filler Word Manager
 *
 * Generates contextual filler words using LLM at configurable intervals.
 * Audio is synthesized immediately but only plays when user stops speaking.
 */

import { globalSingleton } from "../internal/global-singleton.js";
import { logger } from "../internal/logger.js";
import {
  buildFillerLlmUserMessage,
  DEFAULT_LONG_FILLER_SYSTEM_PROMPT,
  DEFAULT_SHORT_FILLER_SYSTEM_PROMPT,
  partialTranscriptHasSpeech,
} from "../consumer/filler-llm.js";
import { sharedAudioPlayer } from "./audio-player";
import { internalSpeechState } from "../internal/speech-state";
import { TTSLogic } from "./piper-synthesizer";

const FILLER_RETRY_MS = 500;

export interface FillerConfig {
  /** Enable short filler (default: false) */
  enableShortFiller?: boolean;
  /** Enable long filler (default: false) */
  enableLongFiller?: boolean;
  /** Delay before short filler in ms (default: 5000) */
  shortFillerDelayMs?: number;
  /** Delay before long filler in ms (default: 10000) */
  longFillerDelayMs?: number;
  /** Fallback short filler text if LLM fails */
  shortFillerFallback?: string;
  /** Fallback long filler text if LLM fails */
  longFillerFallback?: string;

  // LLM Configuration
  /** LLM API URL (required for dynamic fillers) */
  llmApiUrl?: string;
  /** LLM API Key */
  llmApiKey?: string;
  /** LLM Model name (default: "deepseek-chat") */
  llmModel?: string;
  /** Custom system prompt for short filler */
  shortFillerPrompt?: string;
  /** Custom system prompt for long filler */
  longFillerPrompt?: string;
  /** LLM request timeout in ms (default: 3000) */
  llmTimeoutMs?: number;
  /** Language hint for LLM (e.g., "English", "Hindi") */
  languageHint?: string;

  // TTS Configuration
  /** TTS voice ID for filler synthesis (uses default if not set) */
  ttsVoice?: string;

  /** Callback when filler is generated */
  onFillerGenerated?: (type: "short" | "long", text: string) => void;
  /** Custom synthesizer function (overrides internal TTS if provided) */
  synthesize?: (
    text: string,
  ) => Promise<{ audio: Float32Array; sampleRate: number }>;
  /** Optional secret header for LLM requests */
  llmSecretKey?: string;
  /** Custom filler completion (overrides llmApiUrl fetch when set). */
  completeFiller?: (
    request: {
      purpose: "filler-short" | "filler-long";
      model?: string;
      messages: { role: "system" | "user" | "assistant"; content: string }[];
      partialTranscript: string;
      languageHint?: string;
    },
    context: { signal?: AbortSignal },
  ) => Promise<string>;
  /** Prior turns for filler context (consumer history preferred). */
  getConversationHistory?: () => {
    role: "user" | "assistant";
    content: string;
  }[];
  /** Max turns to include in filler LLM context (default 10). */
  maxHistoryTurns?: number;
  /**
   * `speechState` — start/stop timers from `internalSpeechState` (legacy STT).
   * `explicit` — call `beginUtteranceFillers()` when a Web Speech utterance starts (STS/VAD).
   */
  utteranceTimerMode?: "speechState" | "explicit";
}

const DEFAULT_CONFIG = {
  enableShortFiller: false,
  enableLongFiller: false,
  shortFillerDelayMs: 5000,
  longFillerDelayMs: 10000,
  shortFillerFallback: "Okay, I understand.",
  longFillerFallback: "Right, that makes sense.",
  llmModel: "deepseek-chat",
  shortFillerPrompt: DEFAULT_SHORT_FILLER_SYSTEM_PROMPT,
  longFillerPrompt: DEFAULT_LONG_FILLER_SYSTEM_PROMPT,
  llmTimeoutMs: 15000,
  languageHint: "English",
  utteranceTimerMode: "speechState" as "speechState" | "explicit",
};

function mergeFillerConfig(
  base: typeof DEFAULT_CONFIG &
    Pick<
      FillerConfig,
      | "llmApiUrl"
      | "llmApiKey"
      | "llmSecretKey"
      | "completeFiller"
      | "onFillerGenerated"
      | "synthesize"
      | "ttsVoice"
      | "getConversationHistory"
      | "maxHistoryTurns"
    >,
  patch: Partial<FillerConfig>,
): typeof base {
  const next = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      (next as Record<string, unknown>)[key] = value;
    }
  }
  return next;
}

export class FillerManager {
  private config: typeof DEFAULT_CONFIG &
    Pick<
      FillerConfig,
      | "llmApiUrl"
      | "llmApiKey"
      | "llmSecretKey"
      | "completeFiller"
      | "onFillerGenerated"
      | "synthesize"
      | "ttsVoice"
      | "getConversationHistory"
      | "maxHistoryTurns"
    >;

  private speechStartedAt = 0;
  private shortFillerTimer: ReturnType<typeof setTimeout> | null = null;
  private longFillerTimer: ReturnType<typeof setTimeout> | null = null;
  private shortFillerGenerated = false;
  private longFillerGenerated = false;
  private unsubscribe?: () => void;
  private currentPartialTranscript = "";
  private inFlight = 0;
  private ttsLogic: TTSLogic | null = null;
  private ttsInitPromise: Promise<void> | null = null;
  private utteranceCancelled = false;
  /** Bumped on each `beginUtteranceFillers()` to ignore stale LLM responses. */
  private activeUtteranceId = 0;

  // Exposed for consumer to see generated fillers
  public shortFiller: string | null = null;
  public longFiller: string | null = null;

  constructor(config: FillerConfig = {}) {
    this.config = mergeFillerConfig({ ...DEFAULT_CONFIG }, config);
    if (this.config.utteranceTimerMode === "speechState") {
      this.setupSpeechStateListener();
    }
    this.initializeTTS();
  }

  private initializeTTS(): void {
    // Only initialize if no custom synthesizer is provided
    if (!this.config.synthesize) {
      this.ttsLogic = new TTSLogic({
        voiceId: this.config.ttsVoice,
        useSharedAudioPlayer: true, // Use shared player for queueing
        warmUp: false,
      });
      this.ttsInitPromise = this.ttsLogic.initialize().catch((err) => {
        logger.error("[FillerManager] Failed to initialize TTS:", err);
      });
    }
  }

  /**
   * Update configuration
   */
  configure(config: Partial<FillerConfig>): void {
    this.config = mergeFillerConfig(this.config, config);
  }

  /**
   * Set the synthesizer function
   */
  setSynthesizer(synthesize: FillerConfig["synthesize"]): void {
    this.config.synthesize = synthesize;
  }

  /**
   * Update partial transcript (call this on each STT partial result)
   */
  updatePartialTranscript(text: string): void {
    const hadSpeech = partialTranscriptHasSpeech(this.currentPartialTranscript);
    this.currentPartialTranscript = text;
    if (this.utteranceCancelled || !this.speechStartedAt) return;

    const hasSpeech = partialTranscriptHasSpeech(text);
    if (!hasSpeech) return;

    const elapsed = Date.now() - this.speechStartedAt;
    const shortDelay = this.config.shortFillerDelayMs ?? 5000;
    const longDelay = this.config.longFillerDelayMs ?? 10000;

    if (
      !hadSpeech &&
      this.config.enableShortFiller &&
      !this.shortFillerGenerated &&
      !this.shortFillerTimer &&
      elapsed >= shortDelay
    ) {
      void this.generateFiller("short");
    }

    if (
      !hadSpeech &&
      this.config.enableLongFiller &&
      !this.longFillerGenerated &&
      !this.longFillerTimer &&
      elapsed >= longDelay
    ) {
      void this.generateFiller("long");
    }
  }

  private setupSpeechStateListener(): void {
    this.unsubscribe = internalSpeechState.onSpeakingChange((speaking) => {
      if (speaking) {
        this.onSpeechStart();
      } else {
        this.onSpeechEnd();
      }
    });
  }

  /**
   * Start short/long filler timers for the current Web Speech utterance.
   * Resets any prior timers and prior utterance filler state.
   */
  beginUtteranceFillers(): void {
    this.clearTimers();
    this.activeUtteranceId += 1;
    this.utteranceCancelled = false;
    this.speechStartedAt = Date.now();
    this.shortFillerGenerated = false;
    this.longFillerGenerated = false;
    this.shortFiller = null;
    this.longFiller = null;
    this.currentPartialTranscript = "";

    const shortDelay = this.config.shortFillerDelayMs ?? 5000;
    const longDelay = this.config.longFillerDelayMs ?? 10000;

    logger.info(
      `[FillerManager] Utterance listening — short filler in ${shortDelay}ms, long in ${longDelay}ms`,
    );

    if (this.config.enableShortFiller) {
      this.shortFillerTimer = setTimeout(() => {
        void this.generateFiller("short");
      }, shortDelay);
    }

    if (this.config.enableLongFiller) {
      this.longFillerTimer = setTimeout(() => {
        void this.generateFiller("long");
      }, longDelay);
    }
  }

  private onSpeechStart(): void {
    this.beginUtteranceFillers();
  }

  private onSpeechEnd(): void {
    logger.info("[FillerManager] Speech ended, clearing timers");
    this.clearTimers();
    this.speechStartedAt = 0;
  }

  private clearTimers(): void {
    if (this.shortFillerTimer) {
      clearTimeout(this.shortFillerTimer);
      this.shortFillerTimer = null;
    }
    if (this.longFillerTimer) {
      clearTimeout(this.longFillerTimer);
      this.longFillerTimer = null;
    }
  }

  /**
   * Call when the final transcript is ready: stop scheduling fillers and
   * ignore any in-flight LLM responses for this utterance (fetch is not aborted
   * so DevTools can still show a completed response if the server finishes).
   */
  cancelForFinalTranscript(): void {
    this.utteranceCancelled = true;
    this.clearTimers();
  }

  /** Pause filler timers only (keep queue audio and in-flight synthesis). */
  pauseUtteranceFillers(): void {
    this.clearTimers();
  }

  /** Resume short/long timers from elapsed time since `beginUtteranceFillers()`. */
  resumeUtteranceFillers(): void {
    if (this.utteranceCancelled || !this.speechStartedAt) return;

    const elapsed = Date.now() - this.speechStartedAt;
    const shortDelay = this.config.shortFillerDelayMs ?? 5000;
    const longDelay = this.config.longFillerDelayMs ?? 10000;

    if (this.config.enableShortFiller && !this.shortFillerGenerated) {
      const remaining = Math.max(0, shortDelay - elapsed);
      this.shortFillerTimer = setTimeout(() => {
        void this.generateFiller("short");
      }, remaining);
    }

    if (this.config.enableLongFiller && !this.longFillerGenerated) {
      const remaining = Math.max(0, longDelay - elapsed);
      this.longFillerTimer = setTimeout(() => {
        void this.generateFiller("long");
      }, remaining);
    }
  }

  private fillerRetryDeadline(type: "short" | "long"): number {
    const longDelay = this.config.longFillerDelayMs ?? 10000;
    if (type === "short") {
      return this.speechStartedAt + longDelay;
    }
    return this.speechStartedAt + longDelay + 15_000;
  }

  private scheduleFillerRetry(type: "short" | "long"): void {
    if (this.utteranceCancelled || !this.speechStartedAt) return;
    if (type === "short" && this.shortFillerGenerated) return;
    if (type === "long" && this.longFillerGenerated) return;
    if (Date.now() >= this.fillerRetryDeadline(type)) {
      logger.info(
        `[FillerManager] Skipping ${type} filler — no user speech before deadline`,
      );
      if (type === "short") this.shortFillerGenerated = true;
      else this.longFillerGenerated = true;
      return;
    }

    const timer = setTimeout(() => {
      void this.generateFiller(type);
    }, FILLER_RETRY_MS);
    if (type === "short") this.shortFillerTimer = timer;
    else this.longFillerTimer = timer;
  }

  private async generateFiller(type: "short" | "long"): Promise<void> {
    if (this.utteranceCancelled) return;
    if (type === "short" && this.shortFillerGenerated) return;
    if (type === "long" && this.longFillerGenerated) return;

    if (type === "short" && this.shortFillerTimer) {
      clearTimeout(this.shortFillerTimer);
      this.shortFillerTimer = null;
    }
    if (type === "long" && this.longFillerTimer) {
      clearTimeout(this.longFillerTimer);
      this.longFillerTimer = null;
    }

    if (!partialTranscriptHasSpeech(this.currentPartialTranscript)) {
      logger.info(
        `[FillerManager] Deferring ${type} filler — no words in partial transcript yet`,
      );
      this.scheduleFillerRetry(type);
      return;
    }

    if (type === "short") {
      this.shortFillerGenerated = true;
    } else {
      this.longFillerGenerated = true;
    }

    this.inFlight++;
    const utteranceId = this.activeUtteranceId;

    let fillerText: string;

    const llmConfigured =
      this.config.completeFiller ||
      (this.config.llmApiUrl && this.config.llmApiKey);

    if (llmConfigured) {
      try {
        fillerText = await this.generateFillerWithLLM(type, utteranceId);
        if (this.utteranceCancelled || utteranceId !== this.activeUtteranceId) {
          this.inFlight--;
          return;
        }
        logger.info(
          `[FillerManager] LLM generated ${type} filler: "${fillerText}"`,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (reason === "filler-no-speech") {
          if (type === "short") this.shortFillerGenerated = false;
          else this.longFillerGenerated = false;
          this.inFlight--;
          this.scheduleFillerRetry(type);
          return;
        }
        if (
          reason === "filler-utterance-stale" ||
          this.utteranceCancelled ||
          utteranceId !== this.activeUtteranceId
        ) {
          this.inFlight--;
          return;
        }
        if (reason === "filler-llm-timeout") {
          logger.warn(
            `[FillerManager] ${type} filler LLM timed out after ${this.config.llmTimeoutMs ?? 3000}ms — using fallback`,
          );
        } else {
          logger.error(`[FillerManager] LLM failed, using fallback:`, error);
        }
        fillerText =
          type === "short"
            ? this.config.shortFillerFallback
            : this.config.longFillerFallback;
      }
    } else {
      // Use fallback text
      fillerText =
        type === "short"
          ? this.config.shortFillerFallback
          : this.config.longFillerFallback;
      logger.info(
        `[FillerManager] Using fallback ${type} filler: "${fillerText}"`,
      );
    }

    // Store generated filler
    if (type === "short") {
      this.shortFiller = fillerText;
    } else {
      this.longFiller = fillerText;
    }

    if (this.utteranceCancelled) {
      this.inFlight--;
      return;
    }

    // Notify consumer
    this.config.onFillerGenerated?.(type, fillerText);

    // Synthesize and queue audio
    try {
      if (this.config.synthesize) {
        // Use custom synthesizer if provided
        const result = await this.config.synthesize(fillerText);
        // Marked as a filler, so that an interruption which removes the
        // assistant's reply keeps it.
        sharedAudioPlayer.addAudioIntoQueue(
          result.audio,
          result.sampleRate,
          "filler",
          fillerText,
        );
      } else if (this.ttsLogic) {
        // Use internal TTSLogic's synthesizeAndAddToQueue
        if (this.ttsInitPromise) await this.ttsInitPromise;
        await this.ttsLogic.synthesizeAndAddToQueue(fillerText, "filler");
      } else {
        logger.warn("[FillerManager] No TTS available for filler synthesis");
      }
      logger.info(`[FillerManager] ${type} filler queued for playback`);
    } catch (error) {
      logger.error(
        `[FillerManager] Failed to synthesize ${type} filler:`,
        error,
      );
    }

    this.inFlight--;
  }

  private getHistoryMessages(): {
    role: "user" | "assistant";
    content: string;
  }[] {
    const maxTurns = this.config.maxHistoryTurns ?? 10;
    const history = this.config.getConversationHistory?.() ?? [];
    const maxMessages = maxTurns * 2;
    if (history.length <= maxMessages) {
      return history;
    }
    return history.slice(history.length - maxMessages);
  }

  private async generateFillerWithLLM(
    type: "short" | "long",
    utteranceId: number,
  ): Promise<string> {
    const purpose = type === "short" ? "filler-short" : "filler-long";
    const systemPrompt =
      type === "short"
        ? this.config.shortFillerPrompt
        : this.config.longFillerPrompt;

    const partial = this.currentPartialTranscript.trim();
    if (!partialTranscriptHasSpeech(partial)) {
      throw new Error("filler-no-speech");
    }

    const userMessage = buildFillerLlmUserMessage({
      purpose,
      languageHint: this.config.languageHint ?? "English",
      partialTranscript: partial,
      previousShortFiller: type === "short" ? this.shortFiller : undefined,
    });

    const historyMessages = this.getHistoryMessages();
    const messages = [
      { role: "system" as const, content: systemPrompt ?? "" },
      ...historyMessages,
      { role: "user" as const, content: userMessage },
    ];

    if (this.config.completeFiller) {
      const controller = new AbortController();
      const timeoutMs = this.config.llmTimeoutMs ?? 3000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const text = await this.config.completeFiller(
          {
            purpose,
            model: this.config.llmModel,
            messages,
            partialTranscript: partial,
            languageHint: this.config.languageHint,
          },
          { signal: controller.signal },
        );
        if (utteranceId !== this.activeUtteranceId || this.utteranceCancelled) {
          throw new Error("filler-utterance-stale");
        }
        return text.trim().slice(0, 100) || this.getFallback(type);
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error("filler-llm-timeout");
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }

    const timeoutMs = this.config.llmTimeoutMs ?? 3000;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.config.llmApiKey}`,
    };
    if (this.config.llmSecretKey) {
      headers["X-Secret-Key"] = this.config.llmSecretKey;
    }

    const body = JSON.stringify({
      model: this.config.llmModel,
      messages,
      stream: false,
    });

    // Abort the request on timeout so it does not keep running (and its
    // timer does not stay scheduled) after we have moved on to the fallback.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(this.config.llmApiUrl!, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });

      if (utteranceId !== this.activeUtteranceId || this.utteranceCancelled) {
        throw new Error("filler-utterance-stale");
      }

      if (!response.ok) {
        throw new Error(`LLM API error: ${response.status}`);
      }

      const data = await response.json();
      const content = data.choices?.[0]?.message?.content || "";
      return content.trim().slice(0, 100) || this.getFallback(type);
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error("filler-llm-timeout");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private getFallback(type: "short" | "long"): string {
    return type === "short"
      ? this.config.shortFillerFallback
      : this.config.longFillerFallback;
  }

  /**
   * Manually trigger a filler (useful for testing)
   */
  async triggerFiller(type: "short" | "long"): Promise<void> {
    await this.generateFiller(type);
  }

  /**
   * Reset state for new session
   */
  reset(): void {
    this.clearTimers();
    this.speechStartedAt = 0;
    this.shortFillerGenerated = false;
    this.longFillerGenerated = false;
    this.shortFiller = null;
    this.longFiller = null;
    this.currentPartialTranscript = "";
  }

  /**
   * Cleanup
   */
  destroy(): void {
    this.clearTimers();
    if (this.unsubscribe) {
      this.unsubscribe();
    }
  }
}

// Singleton instance for internal use
export function getFillerManager(): FillerManager {
  return globalSingleton("filler-manager", () => new FillerManager());
}

export function configureFillerManager(config: FillerConfig): FillerManager {
  const manager = getFillerManager();
  manager.configure(config);
  return manager;
}
