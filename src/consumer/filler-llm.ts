/**
 * Filler LLM — OpenAI-compatible POST to the consumer's server.
 */

import type {
  CompleteFillerFn,
  FillerChatCompletionRequest,
  FillerLlmMessage,
  FillerLlmPurpose,
  FillerLlmRequest,
  SpeechToSpeechHeuristics,
} from "./types.js";

export type {
  CompleteFillerFn,
  FillerChatCompletionRequest,
  FillerLlmPurpose,
  FillerLlmRequest,
};

/** Default system prompt — override via `shortFillerSystemPrompt` on heuristics. */
export const DEFAULT_SHORT_FILLER_SYSTEM_PROMPT = `You are the assistant side of a live voice conversation (support, coaching, companion, interview, or any dialog).
The user is still speaking. Generate a very brief line that shows you are following along (4-8 words).

Examples: "Okay, got it", "Right, I'm with you", "That makes sense so far", "I hear you", "Sure, keep going"

Guidelines:
- Only respond when the partial transcript contains actual user words
- Sound natural and varied; never start the full answer to their question
- Optionally echo a specific word or idea from their partial speech when clear
- Match the user's language
- No questions unless a tiny check-in fits (prefer statements)

Output only the filler line. No quotes, labels, or explanations.`;

/** Default system prompt — override via `longFillerSystemPrompt` on heuristics. */
export const DEFAULT_LONG_FILLER_SYSTEM_PROMPT = `You are the assistant side of a live voice conversation (any domain).
The user has been speaking for a while but has not finished. Briefly paraphrase what you understand so far (15-25 words).

Guidelines:
- Only respond when the partial transcript contains actual user words
- Mirror key details from their partial message; show comprehension, do not solve or conclude yet
- Declarative tone (not a new question unless essential)
- Examples: "So you're saying that…", "In other words you're focusing on…", "Got it — the main point so far is…"
- Match the user's language
- Do not invent facts they did not say

Output only the paraphrase. No quotes, labels, or explanations.`;

const NO_TRANSCRIPT_PLACEHOLDER = "(no transcript yet)";

/** True when partial STT text has at least one spoken word (not silence / placeholder). */
export function partialTranscriptHasSpeech(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === NO_TRANSCRIPT_PLACEHOLDER) return false;

  const words = trimmed
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}']/gu, ""))
    .filter((word) => word.length > 0);

  return words.length > 0;
}

export type FillerUserPromptParams = {
  purpose: FillerLlmPurpose;
  languageHint: string;
  partialTranscript: string;
  previousShortFiller?: string | null;
};

/**
 * Builds the user message for filler chat completions.
 * Pass a custom string from heuristics only when using {@link CompleteFillerFn} yourself;
 * the SDK uses this shape by default.
 */
export function buildFillerLlmUserMessage(
  params: FillerUserPromptParams,
): string {
  const partial = params.partialTranscript.trim();
  if (params.purpose === "filler-long") {
    return [
      `Language: ${params.languageHint}`,
      "",
      "Current user speech (partial):",
      `"${partial}"`,
      "",
      "Output only your natural brief paraphrase of what they said so far.",
    ].join("\n");
  }

  return [
    `Language: ${params.languageHint}`,
    "",
    "Current user speech (partial):",
    `"${partial}"`,
    params.previousShortFiller
      ? `Previous short filler already generated: "${params.previousShortFiller}"`
      : "",
    "",
    "Output only your natural brief reaction.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function heuristicsEndpoint(heuristics?: SpeechToSpeechHeuristics): string {
  return (heuristics?.apiEndpoint || heuristics?.llmEndpoint || "").trim();
}

export function parseOpenAiChatContent(data: unknown): string {
  const payload = data as {
    content?: string;
    choices?: { message?: { content?: string } }[];
  };
  return (
    payload.content?.trim() ||
    payload.choices?.[0]?.message?.content?.trim() ||
    ""
  );
}

/** POST `{ model, messages, stream: false }` with Bearer `apiKey`. */
export async function postFillerChatCompletion(
  apiEndpoint: string,
  apiKey: string,
  body: FillerChatCompletionRequest,
  options?: {
    signal?: AbortSignal;
    secretKey?: string;
    credentials?: RequestCredentials;
    headers?: Record<string, string>;
  },
): Promise<string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    ...options?.headers,
  };
  if (options?.secretKey) {
    headers["X-Secret-Key"] = options.secretKey;
  }

  const response = await fetch(apiEndpoint, {
    method: "POST",
    credentials: options?.credentials ?? "same-origin",
    headers,
    body: JSON.stringify(body),
    signal: options?.signal,
  });

  if (!response.ok) {
    throw new Error(`Filler chat completion failed (${response.status})`);
  }

  const data = await response.json();
  const text = parseOpenAiChatContent(data);
  if (!text) {
    throw new Error("Filler chat completion returned empty content");
  }
  return text;
}

export function createFillerCompletionFromServer(
  apiEndpoint: string,
  apiKey: string,
  init?: {
    secretKey?: string;
    credentials?: RequestCredentials;
    headers?: Record<string, string>;
  },
): CompleteFillerFn {
  return async (request, context) => {
    if (!partialTranscriptHasSpeech(request.partialTranscript)) {
      throw new Error("filler-no-speech");
    }
    const text = await postFillerChatCompletion(
      apiEndpoint,
      apiKey,
      {
        model: request.model ?? "",
        messages: request.messages,
        stream: false,
      },
      {
        signal: context.signal,
        secretKey: init?.secretKey,
        credentials: init?.credentials,
        headers: init?.headers,
      },
    );
    return text.slice(0, 120);
  };
}

/**
 * @deprecated Use `apiEndpoint` + `apiKey` on heuristics instead.
 */
export function createFillerCompletionFromUrl(
  url: string,
  apiKey?: string,
  init?: RequestInit & { secretKey?: string },
): CompleteFillerFn {
  const {
    secretKey,
    headers: extraHeaders,
    credentials,
    ...restInit
  } = init ?? {};
  return async (request, context) => {
    if (!partialTranscriptHasSpeech(request.partialTranscript)) {
      throw new Error("filler-no-speech");
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...((extraHeaders as Record<string, string>) ?? {}),
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    if (secretKey) {
      headers["X-Secret-Key"] = secretKey;
    }

    const response = await fetch(url, {
      ...restInit,
      method: "POST",
      credentials: credentials ?? "same-origin",
      headers,
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        stream: false,
      }),
      signal: context.signal,
    });

    if (!response.ok) {
      throw new Error(`Filler completion failed (${response.status})`);
    }

    const data = await response.json();
    const text = parseOpenAiChatContent(data);
    if (!text) {
      throw new Error("Filler completion returned empty content");
    }
    return text.slice(0, 120);
  };
}

export function resolveFillerCompletion(
  heuristics?: SpeechToSpeechHeuristics,
): CompleteFillerFn | undefined {
  if (!heuristics) return undefined;
  if (heuristics.completeFiller) {
    return heuristics.completeFiller;
  }

  const endpoint = heuristicsEndpoint(heuristics);
  if (endpoint && heuristics.apiKey) {
    return createFillerCompletionFromServer(endpoint, heuristics.apiKey, {
      secretKey: heuristics.secretKey,
    });
  }

  if (heuristics.fillerCompletionUrl) {
    return createFillerCompletionFromUrl(
      heuristics.fillerCompletionUrl,
      heuristics.apiKey,
      { secretKey: heuristics.secretKey },
    );
  }

  return undefined;
}

export function assertFillerLlmConfigured(
  heuristics?: SpeechToSpeechHeuristics,
): void {
  const fillersOn = heuristics?.shortFillerWords || heuristics?.longFillerWords;
  if (!fillersOn) return;

  if (heuristics?.completeFiller) return;

  const endpoint = heuristicsEndpoint(heuristics);
  if (!endpoint || !heuristics?.apiKey?.trim()) {
    throw new Error(
      "Filler heuristics require apiEndpoint (or llmEndpoint), apiKey, and model when shortFillerWords or longFillerWords is enabled.",
    );
  }
  if (!heuristics.model?.trim()) {
    throw new Error(
      "Filler heuristics require model (upstream model id your server uses).",
    );
  }
}
