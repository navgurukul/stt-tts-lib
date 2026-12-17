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

import { STTLogic, type SpeechRecognitionFailure } from "../src/stt/stt-logic";

function createStt(options: ConstructorParameters<typeof STTLogic>[2] = {}) {
  const finals: string[] = [];
  const interims: string[] = [];
  const errors: SpeechRecognitionFailure[] = [];
  const stt = new STTLogic(
    () => {},
    (transcript) => finals.push(transcript),
    {
      onInterimTranscript: (text) => interims.push(text),
      onError: (error) => errors.push(error),
      ...options,
    },
  );
  return { stt, finals, interims, errors, recognition: FakeSpeechRecognition.last };
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("STTLogic transcript", () => {
  it("emits the final transcript once, on stop", () => {
    const { stt, finals, interims, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: false }]);
    recognition.emitResults([{ text: "hello world", final: true }]);

    expect(finals).toEqual([]);
    expect(interims.at(-1)).toBe("hello world");

    stt.stop();
    expect(finals).toEqual(["hello world"]);
  });

  it("keeps words the speaker repeated on purpose", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([
      { text: "no no no", final: true },
      { text: "that is very very good", final: true },
    ]);
    stt.stop();
    expect(finals).toEqual(["no no no that is very very good"]);
  });

  it("can still collapse repeats when asked to", () => {
    const { stt, finals, recognition } = createStt({
      transcriptDedupe: "aggressive",
    });
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "no no no", final: true }]);
    stt.stop();
    expect(finals).toEqual(["no"]);
  });

  it("does not count results that arrive after stop", () => {
    const { stt, finals, interims, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello world", final: true }]);
    stt.stop();
    const interimCount = interims.length;

    // Chrome finalises pending audio after stop() and delivers it late.
    recognition.emitResults([{ text: "hello world", final: true }]);
    recognition.emitEnd();

    expect(finals).toEqual(["hello world"]);
    expect(interims.length).toBe(interimCount);
    expect(stt.getFullTranscript()).toBe("hello world");
  });

  it("keeps the transcript across a silent browser restart", async () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one two", final: true }]);

    recognition.emitEnd(); // browser ends the session on its own
    await vi.advanceTimersByTimeAsync(200);
    expect(recognition.startCalls).toBe(2);
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(1100);

    recognition.emitResults([{ text: "three", final: true }]);
    stt.stop();

    expect(finals).toEqual(["one two three"]);
  });

  it("does not duplicate text when a recycled session re-delivers its results", () => {
    const { stt, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "please open the door", final: true }]);

    stt.pauseMicrophone(); // commits the text and stops the session
    recognition.emitResults([{ text: "please open the door", final: true }]);
    recognition.emitEnd();

    stt.resumeMicrophone();
    recognition.emitStart();
    recognition.emitResults([{ text: "and come in", final: true }]);

    expect(stt.getFullTranscript()).toBe("please open the door and come in");
  });
});

describe("STTLogic and a speaker who starts again with the same words", () => {
  const android =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile Safari/537.36";

  it("keeps the earlier words, also on Android", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(android);
    const { stt, finals, interims, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    // As logged on Chrome 158 on Android: two separate finals.
    recognition.emitResults([{ text: "hello", final: true }]);
    recognition.emitResults([
      { text: "hello", final: true },
      { text: " hello how are you", final: false },
    ]);
    expect(interims.at(-1)).toBe("hello hello how are you");
    recognition.emitResults([
      { text: "hello", final: true },
      { text: " hello how are you", final: true },
    ]);
    stt.stop();
    expect(finals).toEqual(["hello hello how are you"]);
  });

  it("keeps them for a longer start too", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(android);
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "I am", final: true }]);
    recognition.emitResults([
      { text: "I am", final: true },
      { text: " I am testing the library", final: true },
    ]);
    stt.stop();
    expect(finals).toEqual(["I am I am testing the library"]);
  });

  it("merges finals that repeat everything so far only when asked to", () => {
    const { stt, finals, interims, recognition } = createStt({ cumulativeFinals: true });
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: true }]);
    // The text still being spoken repeats the final too.
    recognition.emitResults([
      { text: "hello", final: true },
      { text: "hello how", final: false },
    ]);
    expect(interims.at(-1)).toBe("hello how");
    recognition.emitResults([
      { text: "hello", final: true },
      { text: "hello how", final: true },
      { text: "hello how are you", final: true },
    ]);
    stt.stop();
    expect(finals).toEqual(["hello how are you"]);
  });

  it("says once in the log when finals look cumulative, and leaves the text alone", () => {
    const logs: string[] = [];
    const finals: string[] = [];
    const stt = new STTLogic(
      (message) => logs.push(message),
      (transcript) => finals.push(transcript),
    );
    const recognition = FakeSpeechRecognition.last;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([
      { text: "hello", final: true },
      { text: "hello how", final: true },
      { text: "hello how are", final: true },
      { text: "hello how are you", final: true },
    ]);
    stt.stop();
    expect(logs.filter((line) => line.includes("look cumulative"))).toHaveLength(1);
    expect(finals).toEqual(["hello hello how hello how are hello how are you"]);
  });

  it("does not say so for two such finals", () => {
    const logs: string[] = [];
    const stt = new STTLogic((message) => logs.push(message), () => {});
    const recognition = FakeSpeechRecognition.last;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([
      { text: "hello", final: true },
      { text: "hello how are you", final: true },
      { text: "I am fine", final: true },
    ]);
    expect(logs.filter((line) => line.includes("look cumulative"))).toHaveLength(0);
  });
});

describe("STTLogic repeats at session joins", () => {
  it("keeps a sentence repeated after pause and resume", () => {
    const { stt, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "the cat sat down", final: true }]);

    stt.pauseMicrophone();
    recognition.emitEnd();
    stt.resumeMicrophone();
    recognition.emitStart();
    // The learner reads the same line again on purpose.
    recognition.emitResults([{ text: "the cat sat down", final: true }]);

    expect(stt.getFullTranscript()).toBe("the cat sat down the cat sat down");
  });

  it("removes text repeated across a silent browser restart", async () => {
    const { stt, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "please open the door", final: true }]);

    recognition.emitEnd(); // browser restarts the session by itself
    await vi.advanceTimersByTimeAsync(200);
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(1100);
    recognition.emitResults([{ text: "open the door for me", final: true }]);

    expect(stt.getFullTranscript()).toBe("please open the door for me");
  });
});

describe("STTLogic errors", () => {
  it("stops and reports when the microphone is denied", () => {
    const { stt, finals, errors, recognition } = createStt();
    stt.start();
    recognition.emitError("not-allowed");
    recognition.emitEnd();
    vi.advanceTimersByTime(5000);

    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe("not-allowed");
    expect(errors[0].message).toMatch(/permission/i);
    expect(stt.isListeningActive()).toBe(false);
    expect(recognition.startCalls).toBe(1); // no restart loop
    expect(finals).toEqual([]);
  });

  it("keeps what was heard before a fatal error", () => {
    const { stt, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "my answer is", final: true }]);
    recognition.emitError("audio-capture");
    recognition.emitEnd();

    expect(stt.getFullTranscript()).toBe("my answer is");
  });

  it("keeps listening through no-speech errors", async () => {
    const { stt, errors, recognition } = createStt();
    stt.start();
    recognition.emitStart();

    for (let i = 0; i < 8; i++) {
      recognition.emitError("no-speech");
      recognition.emitEnd();
      await vi.advanceTimersByTimeAsync(200);
      recognition.emitStart();
      await vi.advanceTimersByTimeAsync(1100);
    }

    expect(errors).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);
    expect(recognition.startCalls).toBe(9);
  });

  it("gives up after repeated immediate failures instead of looping forever", async () => {
    const { stt, errors, recognition } = createStt();
    stt.start();
    recognition.emitStart();

    // Offline: every new session fails at once, without a `start` event.
    for (let i = 0; i < 10 && stt.isListeningActive(); i++) {
      recognition.emitError("network");
      recognition.emitEnd();
      await vi.advanceTimersByTimeAsync(1500);
    }

    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe("network");
    expect(stt.isListeningActive()).toBe(false);
    expect(recognition.startCalls).toBe(5);
  });

  it("restarts again when the restarted session dies straight away", async () => {
    const { stt, errors, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitEnd(); // browser ends the session
    await vi.advanceTimersByTimeAsync(200); // restart opens session 2
    expect(recognition.startCalls).toBe(2);

    // Session 2 fails before the restart has finished.
    recognition.emitError("network");
    recognition.emitEnd();
    await vi.advanceTimersByTimeAsync(1500);

    expect(recognition.startCalls).toBe(3);
    expect(recognition.open).toBe(true);
    expect(errors).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);
  });

  it("does not give up when failures are far apart", async () => {
    const { stt, errors, recognition } = createStt();
    stt.start();
    recognition.emitStart();

    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(6000); // the session ran fine for a while
      recognition.emitError("network");
      recognition.emitEnd();
      await vi.advanceTimersByTimeAsync(200);
      recognition.emitStart();
      await vi.advanceTimersByTimeAsync(1100);
    }

    expect(errors).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);
  });

  it("starts as soon as the previous session ends when start follows stop closely", () => {
    const { stt, errors, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    stt.stop(); // browser session is still open until `end`

    stt.start(); // Chrome throws InvalidStateError here
    expect(stt.isListeningActive()).toBe(true);
    expect(errors).toEqual([]);

    recognition.emitEnd();
    expect(recognition.open).toBe(true); // restarted by the end handler

    recognition.emitStart();
    recognition.emitResults([{ text: "second try", final: true }]);
    expect(stt.getFullTranscript()).toBe("second try");
  });

  it("ignores the start event of a session that was stopped before it began", () => {
    const { stt, recognition } = createStt();
    stt.start();
    stt.stop(); // stopped within a few milliseconds
    stt.start(); // waits for the old session to end

    // The old session reports that it started, and then some results.
    recognition.emitStart();
    recognition.emitResults([{ text: "from the old session", final: true }]);
    expect(stt.getFullTranscript()).toBe("");

    recognition.emitEnd();
    recognition.emitStart();
    recognition.emitResults([{ text: "from the new one", final: true }]);
    expect(stt.getFullTranscript()).toBe("from the new one");
  });
});

describe("STTLogic stop that waits for the browser's last result", () => {
  it("sends the transcript when the browser closes the session, with what it reported meanwhile", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one two", final: false }]);

    stt.stop({ lastResultWaitMs: 600 });
    expect(finals).toEqual([]);
    expect(stt.isListeningActive()).toBe(false);
    expect(stt.isAwaitingLastResult()).toBe(true);
    expect(recognition.stopCalls).toBe(1);

    recognition.emitResults([{ text: "one two three", final: true }]);
    expect(stt.getFullTranscript()).toBe("one two three");
    recognition.emitEnd();

    expect(finals).toEqual(["one two three"]);
    expect(stt.isAwaitingLastResult()).toBe(false);
    expect(recognition.open).toBe(false); // not restarted
  });

  it("sends it when the time is up, and drops what comes later", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one two", final: false }]);
    stt.stop({ lastResultWaitMs: 600 });
    vi.advanceTimersByTime(600);
    expect(finals).toEqual(["one two"]);

    recognition.emitResults([{ text: "one two three", final: true }]);
    recognition.emitEnd();
    expect(finals).toEqual(["one two"]);
    expect(stt.getFullTranscript()).toBe("one two");
  });

  it("sends it once only", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: true }]);
    stt.stop({ lastResultWaitMs: 600 });
    recognition.emitEnd();
    vi.advanceTimersByTime(5000);
    stt.deliverPendingTranscript();
    expect(finals).toEqual(["hello"]);
  });

  it("sends it at once when asked to", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: false }]);
    stt.stop({ lastResultWaitMs: 600 });
    stt.deliverPendingTranscript();
    expect(finals).toEqual(["hello"]);
    vi.advanceTimersByTime(5000);
    expect(finals).toEqual(["hello"]);
  });

  it("sends it before a new session starts, and keeps the two apart", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "first", final: false }]);
    stt.stop({ lastResultWaitMs: 600 });

    stt.start(); // the old session is still closing
    expect(finals).toEqual(["first"]);
    expect(stt.isListeningActive()).toBe(true);
    recognition.emitResults([{ text: "first and more", final: true }]);
    expect(stt.getFullTranscript()).toBe("");

    recognition.emitEnd();
    expect(recognition.open).toBe(true); // the new session, opened by the end handler
    recognition.emitStart();
    recognition.emitResults([{ text: "second", final: true }]);
    stt.stop();
    expect(finals).toEqual(["first", "second"]);
  });

  it("lets the receiver of the transcript start listening again", () => {
    const finals: string[] = [];
    const stt: STTLogic = new STTLogic(
      () => {},
      (transcript) => {
        finals.push(transcript);
        stt.start();
      },
      {},
    );
    const recognition = FakeSpeechRecognition.last;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: true }]);
    stt.stop({ lastResultWaitMs: 600 });
    recognition.emitEnd();

    expect(finals).toEqual(["hello"]);
    expect(stt.isListeningActive()).toBe(true);
    expect(recognition.open).toBe(true);
    expect(recognition.startCalls).toBe(2);
    expect(stt.getFullTranscript()).toBe("");
  });

  it("does not wait when no session is open", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: true }]);
    recognition.emitError("no-speech");
    // The browser has ended the session; a silent restart is under way.
    recognition.emitEnd();
    stt.stop({ lastResultWaitMs: 600 });
    expect(finals).toEqual(["hello"]);
  });

  it("stops the wait when destroyed", () => {
    const { stt, finals, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: false }]);
    stt.stop({ lastResultWaitMs: 600 });
    stt.destroy();
    vi.advanceTimersByTime(5000);
    expect(finals).toEqual([]);
  });
});
