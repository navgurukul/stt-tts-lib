import type { LogLevel } from "../context/LogContext";

export const NVIDIA_CHAT_COMPLETIONS_URL = "/nvidia/v1/chat/completions";

export const DEFAULT_NVIDIA_CHAT_MODEL = "nvidia/nemotron-3.5-bolt-e4b";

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
  } = options;

  if (!isReady()) {
    log("✗ TTS not ready for agent reply", "error");
    return;
  }

  chatHistory.push({ role: "user", content: userText });

  const requestUrl = normalizeNvidiaApiEndpoint(apiEndpoint);

  try {
    log("🤔 Calling LLM (consumer)...", "info");
    const response = await fetch(requestUrl, {
      method: "POST",
      signal,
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
        max_tokens: 1024,
        seed: 42,
        stream: false,
        parallel_tool_calls: true,
        chat_template_kwargs: {
          enable_thinking: true,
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
    const reply =
      messageTextFromChoice(data.choices?.[0]) ||
      "Sorry, I could not process that.";

    chatHistory.push({ role: "assistant", content: reply });
    if (chatHistory.length > 20) {
      chatHistory.splice(0, chatHistory.length - 20);
    }

    onReply(reply);
    log(`🤖 Agent: "${reply}"`, "success");
    await speakSentences(reply, signal);
  } catch (error) {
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
  }
}
