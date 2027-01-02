import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LONG_READING_EN,
  LONG_READING_HI,
  looksHindi,
  scriptedReply,
  wantsLongReading,
} from "../sample-consumer/lib/scriptedPartner";
import {
  DEFAULT_NVIDIA_CHAT_MODEL,
  runStsAgentTurn,
  usesBuiltInPartner,
  type ChatTurn,
} from "../sample-consumer/lib/stsAgentTurn";
import {
  fillersOffForWantOfKey,
  toSpeechToSpeechInitConfig,
  type StsInitForm,
} from "../sample-consumer/lib/stsForm";

/**
 * The demo without an LLM key: it starts, a built-in partner answers, and
 * a reply request that gets no answer ends after a time limit. These check
 * the demo's own helper code, not the library.
 */

const NVIDIA = "/nvidia/v1/chat/completions";

function words(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function form(apiKey: string, fillers = true): StsInitForm {
  return {
    voiceId: "hi_IN-navgurukul-medium",
    apiEndpoint: NVIDIA,
    apiKey,
    model: "some-model",
    sttMode: "vad",
    heuristics: {
      shortFillerWords: fillers,
      longFillerWords: fillers,
      shortFillerDelayMs: 5000,
      longFillerDelayMs: 10000,
      fillerRequestTimeoutMs: 15000,
      languageHint: "English",
    },
    wasm: { enableWasmCache: true, wasmBaseUrl: "", onnxWasmUrl: "" },
  };
}

/** One turn of the demo, with everything it touches recorded. */
function turn(over: Partial<Parameters<typeof runStsAgentTurn>[0]> = {}) {
  const spoken: string[] = [];
  const replies: string[] = [];
  const logs: { message: string; level?: string }[] = [];
  const chatHistory: ChatTurn[] = [];
  const done = runStsAgentTurn({
    userText: "what is the time",
    apiEndpoint: NVIDIA,
    apiKey: "",
    model: "some-model",
    chatHistory,
    isReady: () => true,
    speakSentences: async (text) => {
      spoken.push(text);
    },
    log: (message, level) => logs.push({ message, level }),
    onReply: (reply) => replies.push(reply),
    ...over,
  });
  return { done, spoken, replies, logs, chatHistory };
}

function answering(reply: string) {
  return vi.fn(async (_url: string, _init?: RequestInit) => ({
    ok: true,
    status: 200,
    text: async () => "",
    json: async () => ({ choices: [{ message: { content: reply } }] }),
  }));
}

/** A server that accepts the request and never answers. */
function neverAnswering() {
  return vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("The request was aborted", "AbortError")),
        );
      }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("demo: the built-in partner's replies", () => {
  it("repeats what it heard and says how to ask for the long reading", () => {
    const reply = scriptedReply("What is the time?");
    expect(reply).toContain("I heard: What is the time.");
    expect(reply).toContain("tell me a story");
    expect(words(reply)).toBeLessThan(60);
  });

  it("reads the long story when asked for a story", () => {
    expect(scriptedReply("please tell me a story")).toBe(LONG_READING_EN);
    expect(scriptedReply("can you read something")).toBe(LONG_READING_EN);
    // Long enough to interrupt several times: about 90 s with the default voice.
    expect(words(LONG_READING_EN)).toBeGreaterThanOrEqual(200);
    expect(words(LONG_READING_HI)).toBeGreaterThanOrEqual(200);
  });

  it("answers Hindi in Hindi, in either script", () => {
    expect(scriptedReply("कहानी सुनाओ")).toBe(LONG_READING_HI);
    expect(scriptedReply("ek kahani sunao")).toBe(LONG_READING_HI);
    expect(scriptedReply("आज मौसम कैसा है")).toContain("मैंने सुना: आज मौसम कैसा है।");
    expect(looksHindi("mujhe ek baat batao")).toBe(true);
    expect(looksHindi("tell me one thing")).toBe(false);
  });

  it("gives one short sentence to a lone stop word or a lone agreeing word", () => {
    for (const said of ["stop", "Stop.", "okay", "wait wait", "no"]) {
      expect(scriptedReply(said)).toBe("Okay. Go on whenever you like.");
    }
    for (const said of ["ruko", "haan", "रुको", "हाँ"]) {
      expect(scriptedReply(said)).toBe("ठीक है। जब आप चाहें, आगे बोलिए।");
    }
  });

  it("does not start the long reading for words that only sound like a request", () => {
    expect(wantsLongReading("wait a minute")).toBe(false);
    expect(wantsLongReading("that took a long time")).toBe(false);
    expect(scriptedReply("")).toContain("did not hear");
  });
});

describe("demo: which reply source a turn uses", () => {
  it("uses the built-in partner only for the NVIDIA address with no key", () => {
    expect(usesBuiltInPartner(NVIDIA, "")).toBe(true);
    expect(usesBuiltInPartner(NVIDIA, "   ")).toBe(true);
    expect(
      usesBuiltInPartner("https://integrate.api.nvidia.com/v1/chat/completions", ""),
    ).toBe(true);
    expect(usesBuiltInPartner("", "")).toBe(true);
    expect(usesBuiltInPartner(NVIDIA, "a-key")).toBe(false);
    // A server of one's own may hold the key itself.
    expect(usesBuiltInPartner("/llm/v1/chat/completions", "")).toBe(false);
  });

  it("answers without any request when no key is set", async () => {
    const fetchMock = answering("never used");
    vi.stubGlobal("fetch", fetchMock);
    const t = turn({ userText: "what is the time" });
    await t.done;

    expect(fetchMock).not.toHaveBeenCalled();
    expect(t.spoken).toEqual([scriptedReply("what is the time")]);
    expect(t.replies).toEqual(t.spoken);
    expect(t.chatHistory).toEqual([
      { role: "user", content: "what is the time" },
      { role: "assistant", content: t.spoken[0] },
    ]);
    expect(t.logs.some((l) => l.message.includes("built-in partner"))).toBe(true);
    expect(t.logs.some((l) => l.level === "error")).toBe(false);
  });

  it("asks the LLM when a key is set, with thinking off and a short reply", async () => {
    const fetchMock = answering("It is noon.");
    vi.stubGlobal("fetch", fetchMock);
    const t = turn({ apiKey: "a-key", model: DEFAULT_NVIDIA_CHAT_MODEL });
    await t.done;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(NVIDIA);
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe(DEFAULT_NVIDIA_CHAT_MODEL);
    expect(body.max_tokens).toBe(512);
    expect(body.chat_template_kwargs.enable_thinking).toBe(false);
    expect(t.spoken).toEqual(["It is noon."]);
  });

  it("still asks a server of one's own when the page has no key", async () => {
    const fetchMock = answering("From your own server.");
    vi.stubGlobal("fetch", fetchMock);
    const t = turn({ apiEndpoint: "/llm/v1/chat/completions" });
    await t.done;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(t.spoken).toEqual(["From your own server."]);
  });
});

describe("demo: a reply request that gets no answer", () => {
  it("ends after the time limit with an error that says so, and speaks nothing", async () => {
    const fetchMock = neverAnswering();
    vi.stubGlobal("fetch", fetchMock);
    const t = turn({ apiKey: "a-key", replyTimeLimitMs: 30 });
    await t.done;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(t.spoken).toEqual([]);
    const errors = t.logs.filter((l) => l.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("no reply from the LLM");
  });

  it("is still an interruption, not a failure, when the person speaks first", async () => {
    const fetchMock = neverAnswering();
    vi.stubGlobal("fetch", fetchMock);
    const interrupted = new AbortController();
    const t = turn({
      apiKey: "a-key",
      replyTimeLimitMs: 5000,
      signal: interrupted.signal,
    });
    interrupted.abort();
    await t.done;

    expect(t.spoken).toEqual([]);
    expect(t.logs.some((l) => l.level === "error")).toBe(false);
    expect(t.logs.some((l) => l.message.includes("aborted"))).toBe(true);
  });

  it("does not cut a reply that came in time", async () => {
    vi.stubGlobal("fetch", answering("Quick answer."));
    let speaking: (() => void) | undefined;
    const t = turn({
      apiKey: "a-key",
      replyTimeLimitMs: 30,
      // Speaking takes longer than the limit: the limit is for the wait only.
      speakSentences: () =>
        new Promise<void>((resolve) => {
          speaking = resolve;
        }),
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    speaking?.();
    await t.done;

    expect(t.replies).toEqual(["Quick answer."]);
    expect(t.logs.some((l) => l.level === "error")).toBe(false);
  });
});

describe("demo: filler words without a key", () => {
  it("starts the library with filler words off when no key is set", () => {
    const config = toSpeechToSpeechInitConfig(form(""));
    expect(config.stt.heuristics?.shortFillerWords).toBe(false);
    expect(config.stt.heuristics?.longFillerWords).toBe(false);
    expect(fillersOffForWantOfKey(form(""))).toBe(true);
  });

  it("leaves the two boxes alone when a key is set", () => {
    const config = toSpeechToSpeechInitConfig(form("a-key"));
    expect(config.stt.heuristics?.shortFillerWords).toBe(true);
    expect(config.stt.heuristics?.longFillerWords).toBe(true);
    expect(fillersOffForWantOfKey(form("a-key"))).toBe(false);
  });

  it("has nothing to say when the boxes were unticked anyway", () => {
    expect(fillersOffForWantOfKey(form("", false))).toBe(false);
  });
});
