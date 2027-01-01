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
import { internalSpeechState } from "../src/internal/speech-state";

function createStt(options: ConstructorParameters<typeof STTLogic>[2] = {}) {
  const finals: string[] = [];
  /** What the speaking callbacks reported, in order: true = began, false = ended. */
  const speaking: boolean[] = [];
  const stt = new STTLogic(
    () => {},
    (transcript) => finals.push(transcript),
    options,
  );
  stt.setVadCallbacks(
    () => speaking.push(true),
    () => speaking.push(false),
  );
  return { stt, finals, speaking, recognition: FakeSpeechRecognition.last };
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
  internalSpeechState.setSpeaking(false);
});

afterEach(() => {
  internalSpeechState.setSpeaking(false);
  vi.useRealTimers();
});

describe("STTLogic clearTranscript while listening", () => {
  it("forgets what was heard, and the next result does not bring it back", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one two three", final: true }]);
    expect(stt.getFullTranscript()).toBe("one two three");

    stt.clearTranscript();
    expect(stt.getFullTranscript()).toBe("");

    // The browser's list for the open session still holds the old result.
    recognition.emitResults([
      { text: "one two three", final: true },
      { text: "four", final: false },
    ]);
    expect(stt.getFullTranscript()).toBe("four");

    recognition.emitResults([
      { text: "one two three", final: true },
      { text: "four", final: true },
    ]);
    stt.stop();
    expect(finals).toEqual(["four"]);
  });

  it("reads the next session's list from its beginning", async () => {
    const { stt, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one two three", final: true }]);
    stt.clearTranscript();

    recognition.emitEnd(); // the browser ends the session by itself
    await vi.advanceTimersByTimeAsync(200);
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(1100);
    // A new session has a new list: its first result is at index 0.
    recognition.emitResults([{ text: "four", final: true }]);

    expect(stt.getFullTranscript()).toBe("four");
  });
});

describe("STTLogic clearTranscript with cumulativeFinals", () => {
  // Each final repeats everything said since the browser session began.
  it("keeps the cleared words out of the results that repeat them", () => {
    const { stt, finals, recognition } = createStt({ cumulativeFinals: true });
    stt.start();
    recognition.emitStart();
    const heard = [
      { text: "one", final: true },
      { text: "one two", final: true },
    ];
    recognition.emitResults(heard);
    expect(stt.getFullTranscript()).toBe("one two");

    stt.clearTranscript();
    recognition.emitResults([...heard, { text: "One two, three", final: false }]);
    expect(stt.getFullTranscript()).toBe("three");
    heard.push({ text: "One two, three", final: true });
    recognition.emitResults(heard);
    expect(stt.getFullTranscript()).toBe("three");
    heard.push({ text: "one two three four", final: true });
    recognition.emitResults(heard);
    stt.stop();
    expect(finals).toEqual(["three four"]);
  });

  it("does so again after a second clear", () => {
    const { stt, recognition } = createStt({ cumulativeFinals: true });
    stt.start();
    recognition.emitStart();
    const heard = [{ text: "one", final: true }];
    recognition.emitResults(heard);
    stt.clearTranscript();
    heard.push({ text: "one two", final: true });
    recognition.emitResults(heard);
    stt.clearTranscript();
    stt.clearTranscript();
    heard.push({ text: "one two three", final: true });
    recognition.emitResults(heard);
    expect(stt.getFullTranscript()).toBe("three");
  });

  it("leaves a result alone that does not repeat them", () => {
    const { stt, recognition } = createStt({ cumulativeFinals: true });
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one two", final: true }]);
    stt.clearTranscript();
    recognition.emitResults([
      { text: "one two", final: true },
      { text: "one more", final: true },
    ]);
    expect(stt.getFullTranscript()).toBe("one more");
  });

  it("keeps the same words when a new browser session hears them", async () => {
    const { stt, recognition } = createStt({ cumulativeFinals: true });
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one two", final: true }]);
    stt.clearTranscript();

    recognition.emitEnd(); // the browser ends the session by itself
    await vi.advanceTimersByTimeAsync(200);
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(1100);
    recognition.emitResults([{ text: "one two three", final: true }]);
    expect(stt.getFullTranscript()).toBe("one two three");
  });

  it("keeps the same words after a stop and a new start", () => {
    const { stt, finals, recognition } = createStt({ cumulativeFinals: true });
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one two", final: true }]);
    stt.stop();
    recognition.emitEnd();

    stt.start(); // clears the transcript itself
    recognition.emitStart();
    recognition.emitResults([{ text: "one two three", final: true }]);
    stt.stop();
    expect(finals).toEqual(["one two", "one two three"]);
  });
});

describe("STTLogic stop while the microphone is paused", () => {
  it("sends the kept transcript, once", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello world", final: true }]);

    stt.pauseMicrophone();
    recognition.emitEnd();
    expect(finals).toEqual([]);

    stt.stop();
    expect(finals).toEqual(["hello world"]);

    stt.stop();
    expect(finals).toEqual(["hello world"]);
  });

  it("ends the pause: resuming afterwards opens nothing", () => {
    const { stt, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello world", final: true }]);
    stt.pauseMicrophone();
    recognition.emitEnd();
    stt.stop();

    stt.resumeMicrophone();
    expect(stt.isListeningActive()).toBe(false);
    expect(recognition.startCalls).toBe(1);
  });
});

describe("STTLogic speaking callbacks", () => {
  it("report the start of the first utterance after start()", () => {
    const { stt, speaking, recognition } = createStt();
    stt.start();
    recognition.emitStart();

    recognition.emitResults([{ text: "hello", final: false }]);
    expect(speaking).toEqual([true]);
    expect(internalSpeechState.isSpeaking()).toBe(true);

    recognition.emitResults([{ text: "hello world", final: true }]);
    expect(speaking).toEqual([true, false]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("report the end when listening is stopped in the middle of an utterance", () => {
    const { stt, speaking, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: false }]);

    stt.stop();
    expect(speaking).toEqual([true, false]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("report the end when the microphone is paused in the middle of an utterance", () => {
    const { stt, speaking, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: false }]);

    stt.pauseMicrophone();
    expect(speaking).toEqual([true, false]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("report no second end when the utterance was already over", () => {
    const { stt, speaking, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: false }]);
    recognition.emitResults([{ text: "hello world", final: true }]);

    stt.stop();
    expect(speaking).toEqual([true, false]);
  });

  it("leave the page's speaking state alone when told not to manage it", () => {
    const { stt, speaking, recognition } = createStt({
      manageInternalSpeechState: false,
    });
    // Somebody else (the voice detector in a conversation) owns the state.
    internalSpeechState.setSpeaking(true);
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: false }]);

    stt.stop();
    expect(speaking).toEqual([true, false]);
    expect(internalSpeechState.isSpeaking()).toBe(true);
  });
});

describe("STTLogic destroyed in the middle of an utterance", () => {
  it("frees the page's speaking state, and reports nothing", () => {
    const { stt, speaking, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: false }]);
    expect(internalSpeechState.isSpeaking()).toBe(true);

    stt.destroy();
    expect(internalSpeechState.isSpeaking()).toBe(false);
    expect(speaking).toEqual([true]);
  });

  it("sends no transcript for a stop that comes after it, paused or not", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello world", final: true }]);
    stt.pauseMicrophone();
    recognition.emitEnd();

    stt.destroy();
    stt.stop();
    expect(finals).toEqual([]);
  });
});
