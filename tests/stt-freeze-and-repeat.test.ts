import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeSpeechRecognition,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";

// STTLogic pulls in the filler manager, which imports Piper. Nothing here
// synthesizes speech, so the real package (WASM, workers) is not needed.
vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));

import { STTLogic } from "../src/stt/stt-logic";

const realUserAgent = navigator.userAgent;

function createStt() {
  const logs: string[] = [];
  const stt = new STTLogic(
    (message) => logs.push(message),
    () => {},
  );
  return {
    stt,
    recognition: FakeSpeechRecognition.last,
    /** How often the freeze guard closed a session and opened the next. */
    recycles: () => logs.filter((line) => line.includes("freeze guard")).length,
  };
}

/** The browser closes the session it was asked to stop, and the next one opens. */
async function nextSessionOpens(recognition: FakeSpeechRecognition) {
  recognition.emitEnd();
  await vi.advanceTimersByTimeAsync(200);
  recognition.emitStart();
  await vi.advanceTimersByTimeAsync(1100);
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
});

afterEach(() => {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: realUserAgent,
  });
  vi.useRealTimers();
});

describe("STTLogic freeze guard (Windows, Linux, Android)", () => {
  beforeEach(() => {
    // The guard is on for these systems only; it is decided at construction.
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.0.0",
    });
  });

  it("recycles a session that goes quiet after its first words in 20 seconds", async () => {
    const { stt, recognition, recycles } = createStt();
    stt.start();
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(21_000);
    recognition.emitResults([{ text: "one", final: true }]);

    await vi.advanceTimersByTimeAsync(2_100);
    expect(recycles()).toBe(1);
  });

  it("does not recycle at every pause from then on", async () => {
    const { stt, recognition, recycles } = createStt();
    stt.start();
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(21_000);
    recognition.emitResults([{ text: "one", final: true }]);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(recycles()).toBe(1);
    await nextSessionOpens(recognition);

    // The new session is seconds old. The speaker says a sentence and
    // pauses for two seconds, twice.
    recognition.emitResults([{ text: "two", final: true }]);
    await vi.advanceTimersByTimeAsync(2_100);
    recognition.emitResults([
      { text: "two", final: true },
      { text: "three", final: true },
    ]);
    await vi.advanceTimersByTimeAsync(2_100);

    expect(recycles()).toBe(1);
    expect(stt.getFullTranscript()).toBe("one two three");
  });

  it("guards the session it opened too, once that one is 20 seconds old", async () => {
    const { stt, recognition, recycles } = createStt();
    stt.start();
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(21_000);
    recognition.emitResults([{ text: "one", final: true }]);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(recycles()).toBe(1);
    await nextSessionOpens(recognition);

    // The second session now goes the way the first one did.
    await vi.advanceTimersByTimeAsync(21_000);
    recognition.emitResults([{ text: "two", final: true }]);
    await vi.advanceTimersByTimeAsync(2_100);

    expect(recycles()).toBe(2);
    await nextSessionOpens(recognition);
    recognition.emitResults([{ text: "three", final: true }]);
    expect(stt.getFullTranscript()).toBe("one two three");
  });
});

describe("STTLogic and a line said again after the browser restarted", () => {
  it("keeps it when the speaker had been quiet before the restart", async () => {
    const { stt, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "the cat sat down", final: true }]);

    // Five quiet seconds, then the browser ends the session by itself.
    await vi.advanceTimersByTimeAsync(5_000);
    await nextSessionOpens(recognition);
    // The learner reads the same line again on purpose.
    recognition.emitResults([{ text: "the cat sat down", final: true }]);

    expect(stt.getFullTranscript()).toBe("the cat sat down the cat sat down");
  });

  it("still removes the overlap when the session ended while they were speaking", async () => {
    const { stt, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "please open the door", final: true }]);

    await vi.advanceTimersByTimeAsync(500);
    await nextSessionOpens(recognition);
    recognition.emitResults([{ text: "open the door for me", final: true }]);

    expect(stt.getFullTranscript()).toBe("please open the door for me");
  });

  // 1.5 seconds between the last result and the end of the session is where
  // "still speaking" turns into "had gone quiet".
  it.each([
    { quietMs: 1_499, heard: "the cat sat down", what: "removes" },
    { quietMs: 1_500, heard: "the cat sat down the cat sat down", what: "keeps" },
  ])(
    "$what a repeated line when the session ended $quietMs ms after the last result",
    async ({ quietMs, heard }) => {
      const { stt, recognition } = createStt();
      stt.start();
      recognition.emitStart();
      recognition.emitResults([{ text: "the cat sat down", final: true }]);

      await vi.advanceTimersByTimeAsync(quietMs);
      await nextSessionOpens(recognition);
      recognition.emitResults([{ text: "the cat sat down", final: true }]);

      expect(stt.getFullTranscript()).toBe(heard);
    },
  );

  it("still removes it when words were in flight as the session ended", async () => {
    const { stt, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "please open the door", final: false }]);

    await nextSessionOpens(recognition);
    recognition.emitResults([{ text: "open the door for me", final: true }]);

    expect(stt.getFullTranscript()).toBe("please open the door for me");
  });
});
