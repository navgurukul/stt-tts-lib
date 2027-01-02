import type { LogLevel } from "../context/LogContext";
import { scriptedReply } from "./scriptedPartner";

export const NVIDIA_CHAT_COMPLETIONS_URL = "/nvidia/v1/chat/completions";

/**
 * The model the demo asks when a key is set. With the model named here
 * before (`nvidia/nemotron-3.5-bolt-e4b`, thinking on, 1024 tokens) a
 * tester's replies timed out; with this one, thinking off and 512 tokens,
 * they came. Nobody has run it again since: any model id can be typed in
 * the panel.
 */
export const DEFAULT_NVIDIA_CHAT_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";

/** How long the demo waits for the LLM's reply before it gives up. */
export const REPLY_TIME_LIMIT_MS = 30000;

/** Map direct Integrate URL to Vite same-origin proxy (required for COEP + CORS). */
export function normalizeNvidiaApiEndpoint(apiEndpoint: string): string {
  const trimmed = apiEndpoint.trim();
  if (!trimmed) return NVIDIA_CHAT_COMPLETIONS_URL;
  if (/^https:\/\/integrate\.api\.nvidia\.com\b/i.test(trimmed)) {
    return trimmed.replace(/^https:\/\/integrate\.api\.nvidia\.com/i, "/nvidia");
  }
  return trimmed;
}

export function defaultNvidiaApiKey(): string {
  const key = import.meta.env.VITE_NVIDIA_API_KEY;
  return typeof key === "string" ? key.trim() : "";
}

/**
 * Whether the demo answers by itself. The NVIDIA address needs a key from
 * this page, so without one no reply can come from it. Another address
 * (a server of your own, `/llm/...`) may hold its key itself and is asked
 * as before.
 */
export function usesBuiltInPartner(apiEndpoint: string, apiKey: string): boolean {
  return (
    apiKey.trim() === "" &&
    normalizeNvidiaApiEndpoint(apiEndpoint).startsWith("/nvidia")
  );
}

export type ChatTurn = { role: "user" | "assistant"; content: string };

function speakableAssistantContent(content: string): string {
  const stripped = content.replace(/[\s\S]*?<\/think>\s*/gi, "").trim();
  return stripped || content.trim();
}

function messageTextFromChoice(choice?: {
  message?: { content?: string | null; reasoning_content?: string | null };
}): string {
  const message = choice?.message;
  if (!message) return "";
  const fromContent = message.content?.trim();
  if (fromContent) return speakableAssistantContent(fromContent);
  return message.reasoning_content?.trim() ?? "";
}

export async function runStsAgentTurn(options: {
  userText: string;
  apiEndpoint: string;
  apiKey: string;
  model: string;
  chatHistory: ChatTurn[];
  isReady: () => boolean;
  speakSentences: (text: string, signal?: AbortSignal) => Promise<void>;
  log: (message: string, level?: LogLevel) => void;
  onReply: (reply: string) => void;
  signal?: AbortSignal;
  /** Left out: `REPLY_TIME_LIMIT_MS`. */
  replyTimeLimitMs?: number;
}): Promise<void> {
  const {
    userText,
    apiEndpoint,
    apiKey,
    model,
    chatHistory,
    isReady,
    speakSentences,
    log,
    onReply,
    signal,
    replyTimeLimitMs = REPLY_TIME_LIMIT_MS,
  } = options;

  if (!isReady()) {
    log("✗ TTS not ready for agent reply", "error");
    return;
  }

  chatHistory.push({ role: "user", content: userText });

  const requestUrl = normalizeNvidiaApiEndpoint(apiEndpoint);

  const rememberAndSpeak = async (reply: string): Promise<void> => {
    chatHistory.push({ role: "assistant", content: reply });
    if (chatHistory.length > 20) {
      chatHistory.splice(0, chatHistory.length - 20);
    }
    onReply(reply);
    log(`🤖 Agent: "${reply}"`, "success");
    await speakSentences(reply, signal);
  };

  // The time limit covers the wait for the LLM only, not the speaking.
  const limit = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopWaiting = () => limit.abort();

  try {
    if (usesBuiltInPartner(apiEndpoint, apiKey)) {
      log(
        "No API key: the demo's built-in partner answers (it repeats what it heard; " +
          'say "tell me a story" for a reading of about a minute and a half). No LLM is called.',
        "info",
      );
      await rememberAndSpeak(scriptedReply(userText));
      return;
    }

    log("🤔 Calling LLM (consumer)...", "info");
    if (signal?.aborted) limit.abort();
    signal?.addEventListener("abort", stopWaiting, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      limit.abort();
    }, replyTimeLimitMs);

    const response = await fetch(requestUrl, {
      method: "POST",
      signal: limit.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content:
              "You are a helpful voice assistant. Keep responses concise (2-3 sentences).",
          },
          ...chatHistory,
        ],
        temperature: 1,
        top_p: 0.95,
        max_tokens: 512,
        seed: 42,
        stream: false,
        parallel_tool_calls: true,
        chat_template_kwargs: {
          enable_thinking: false,
        },
      }),
    });

    if (!response.ok) {
      let detail = "";
      try {
        detail = await response.text();
      } catch {
        /* ignore */
      }
      throw new Error(
        `LLM failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      );
    }

    const data = (await response.json()) as {
      choices?: {
        message?: { content?: string | null; reasoning_content?: string | null };
      }[];
    };
    clearTimeout(timer);
    const reply =
      messageTextFromChoice(data.choices?.[0]) ||
      "Sorry, I could not process that.";

    await rememberAndSpeak(reply);
  } catch (error) {
    if (timedOut && !signal?.aborted) {
      log(
        `✗ Agent turn failed: no reply from the LLM in ${Math.round(replyTimeLimitMs / 1000)} s. ` +
          "Check the model id, or clear the API key to use the demo's built-in partner.",
        "error",
      );
      return;
    }
    if (
      signal?.aborted ||
      (error instanceof DOMException && error.name === "AbortError")
    ) {
      log("Agent turn aborted (barge-in)", "info");
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const hint = requestUrl.startsWith("/nvidia")
      ? "Check NVIDIA API key and model; use /nvidia/v1/chat/completions (Vite proxy)."
      : "Use /nvidia/v1/chat/completions or /llm/* (local server on 8787).";
    log(`✗ Agent turn failed: ${message}. ${hint}`, "error");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stopWaiting);
  }
}
