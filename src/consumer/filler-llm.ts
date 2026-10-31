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
