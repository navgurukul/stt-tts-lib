import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeMicTrack,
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

describe("STTLogic on a shared microphone track", () => {
  const withTrack = (track: FakeMicTrack | null) =>
    createStt({ audioTrack: () => track as unknown as MediaStreamTrack | null });

  it("gives the recogniser a copy of the track, and stops the copy when the session ends", () => {
    const mic = new FakeMicTrack();
    const { stt, recognition } = withTrack(mic);
    stt.start();

    const given = recognition.startTracks[0] as FakeMicTrack;
    expect(given.copyOf).toBe(mic);
    expect(given.readyState).toBe("live");

    stt.stop();
    recognition.emitEnd();
    expect(given.readyState).toBe("ended");
    // The detector's own track is never stopped from here.
    expect(mic.readyState).toBe("live");
  });

  it("asks for the track again at every session", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition } = withTrack(mic);
    stt.start();
    recognition.emitStart();
    // The browser ends the session by itself; the library opens the next one.
    recognition.emitEnd();
    await vi.advanceTimersByTimeAsync(1000);

    expect(recognition.startTracks).toHaveLength(2);
    const [first, second] = recognition.startTracks as FakeMicTrack[];
    expect(first.readyState).toBe("ended");
    expect(second.copyOf).toBe(mic);
    expect(second.readyState).toBe("live");
  });

  it("uses the microphone when there is no track", () => {
    const { stt, recognition } = withTrack(null);
    stt.start();
    expect(recognition.startTracks).toEqual([undefined]);
  });

  it("uses the microphone when the track has ended", () => {
    const mic = new FakeMicTrack();
    mic.stop();
    const { stt, recognition } = withTrack(mic);
    stt.start();
    expect(recognition.startTracks).toEqual([undefined]);
    expect(mic.copies).toHaveLength(0);
  });

  it("uses the microphone when asking for the track fails", () => {
    const { stt, recognition } = createStt({
      audioTrack: () => {
        throw new Error("no detector");
      },
    });
    stt.start();
    expect(recognition.startTracks).toEqual([undefined]);
  });

  it("opens the microphone itself when the browser refuses the track", () => {
    const mic = new FakeMicTrack();
    const { stt, recognition, errors } = withTrack(mic);
    recognition.refuseNextStart = true;
    stt.start();

    expect(mic.copies).toHaveLength(1);
    expect(mic.copies[0].readyState).toBe("ended");
    expect(recognition.startTracks).toEqual([undefined]);
    expect(recognition.open).toBe(true);
    expect(errors).toEqual([]);
  });

  it("goes back to the microphone, without an error, when the browser gets no audio from the track", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition, errors } = withTrack(mic);
    stt.start();
    recognition.emitStart();
    recognition.emitError("audio-capture");
    recognition.emitEnd();
    await vi.advanceTimersByTimeAsync(1000);

    expect(errors).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);
    expect(recognition.startTracks).toHaveLength(2);
    expect(recognition.startTracks[1]).toBeUndefined();
  });

  it("still reports a missing microphone once it is on the microphone itself", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition, errors } = withTrack(mic);
    stt.start();
    recognition.emitStart();
    recognition.emitError("audio-capture");
    recognition.emitEnd();
    await vi.advanceTimersByTimeAsync(1000);
    recognition.emitStart();
    recognition.emitError("audio-capture");

    expect(errors.map((error) => error.code)).toEqual(["audio-capture"]);
  });

  it("goes back to the microphone when the browser closes two sessions on the track straight away", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition, errors } = withTrack(mic);
    stt.start();
    for (let i = 0; i < 2; i++) {
      recognition.emitStart();
      recognition.emitEnd();
      await vi.advanceTimersByTimeAsync(600);
    }

    expect(errors).toEqual([]);
    expect(recognition.startTracks).toHaveLength(3);
    expect((recognition.startTracks[1] as FakeMicTrack).copyOf).toBe(mic);
    expect(recognition.startTracks[2]).toBeUndefined();
  });

  it("keeps the track when sessions on it end after running a while", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition } = withTrack(mic);
    stt.start();
    for (let i = 0; i < 3; i++) {
      recognition.emitStart();
      await vi.advanceTimersByTimeAsync(8000);
      recognition.emitError("no-speech");
      recognition.emitEnd();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(recognition.startTracks).toHaveLength(4);
    expect((recognition.startTracks[3] as FakeMicTrack).copyOf).toBe(mic);
  });

  it("remembers a refused track, and tries again when the microphone has been reopened", async () => {
    let mic = new FakeMicTrack();
    const { stt, recognition } = createStt({ audioTrack: () => mic as unknown as MediaStreamTrack });
    recognition.refuseNextStart = true;
    stt.start();
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(5000);
    recognition.emitEnd();
    await vi.advanceTimersByTimeAsync(1000);
    // Same track: not asked again.
    expect(recognition.startTracks).toEqual([undefined, undefined]);

    const reopened = new FakeMicTrack();
    mic = reopened;
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(5000);
    recognition.emitEnd();
    await vi.advanceTimersByTimeAsync(1000);
    expect((recognition.startTracks[2] as FakeMicTrack).copyOf).toBe(reopened);
  });

  it("tries the microphone before reporting errors that kept coming on the track", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition, errors } = withTrack(mic);
    stt.start();
    for (let i = 0; i < 5; i++) {
      recognition.emitStart();
      recognition.emitError("network");
      recognition.emitEnd();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(errors).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);
    expect(recognition.startTracks.at(-1)).toBeUndefined();

    // The same errors on the microphone itself are reported as before.
    for (let i = 0; i < 5; i++) {
      recognition.emitStart();
      recognition.emitError("network");
      recognition.emitEnd();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(errors.map((error) => error.code)).toEqual(["network"]);
  });

  it("stops its copy when listening fails, even if the browser never reports the end", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition, errors } = withTrack(mic);
    stt.start();
    recognition.emitStart();
    recognition.emitError("audio-capture");
    recognition.emitEnd();
    await vi.advanceTimersByTimeAsync(1000);
    // Now on the microphone itself; hand it a new track so the next session is shared again.
    expect(recognition.startTracks[1]).toBeUndefined();
    expect(mic.copies.every((copy) => copy.readyState === "ended")).toBe(true);
    recognition.emitStart();
    recognition.emitError("not-allowed");
    expect(errors.map((error) => error.code)).toEqual(["not-allowed"]);
  });

  it("stops its copy a few seconds after stop if the browser never reports the end", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition } = withTrack(mic);
    stt.start();
    const given = recognition.startTracks[0] as FakeMicTrack;
    stt.stop();
    expect(given.readyState).toBe("live");
    await vi.advanceTimersByTimeAsync(3000);
    expect(given.readyState).toBe("ended");
  });

  it("stops its copy when destroyed", () => {
    const mic = new FakeMicTrack();
    const { stt, recognition } = withTrack(mic);
    stt.start();
    stt.destroy();
    expect((recognition.startTracks[0] as FakeMicTrack).readyState).toBe("ended");
  });

  it("does not count a short session it stopped itself, waiting for the last result, against the track", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition } = withTrack(mic);
    for (let i = 0; i < 3; i++) {
      stt.start();
      recognition.emitStart();
      stt.stop({ lastResultWaitMs: 600 });
      recognition.emitEnd();
      await vi.advanceTimersByTimeAsync(100);
    }
    stt.start();

    expect(recognition.startTracks).toHaveLength(4);
    expect((recognition.startTracks[3] as FakeMicTrack).copyOf).toBe(mic);
  });

  it("stops its copy a few seconds after a stop that waited in vain for the browser to close", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition, finals } = withTrack(mic);
    stt.start();
    recognition.emitStart();
    const given = recognition.startTracks[0] as FakeMicTrack;
    stt.stop({ lastResultWaitMs: 600 });
    await vi.advanceTimersByTimeAsync(600);
    expect(finals).toHaveLength(1);
    expect(given.readyState).toBe("live");
    await vi.advanceTimersByTimeAsync(3000);
    expect(given.readyState).toBe("ended");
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

describe("STTLogic and a session the browser does not close", () => {
  function createLogged(options: ConstructorParameters<typeof STTLogic>[2] = {}) {
    const logs: string[] = [];
    const finals: string[] = [];
    const errors: SpeechRecognitionFailure[] = [];
    const stt = new STTLogic(
      (message) => logs.push(message),
      (transcript) => finals.push(transcript),
      { onError: (error) => errors.push(error), ...options },
    );
    return { stt, logs, finals, errors, recognition: FakeSpeechRecognition.last };
  }

  it("leaves a session alone that ends in good time", async () => {
    const { stt, errors, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    stt.stop();
    stt.start(); // waits for the old session to end

    await vi.advanceTimersByTimeAsync(100);
    recognition.emitEnd();
    expect(recognition.open).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);
    expect(recognition.abortCalls).toBe(0);
    expect(FakeSpeechRecognition.instances).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("aborts it when a new start has been waiting for it", async () => {
    const { stt, logs, errors, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    stt.stop();
    stt.start(); // the old session never reports `end`
    expect(recognition.abortCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(300);
    expect(recognition.abortCalls).toBe(1);

    // An aborted session reports the abort as an error, then ends.
    recognition.emitError("aborted");
    recognition.emitEnd();
    expect(recognition.open).toBe(true);
    recognition.emitStart();
    recognition.emitResults([{ text: "heard again", final: true }]);
    expect(stt.getFullTranscript()).toBe("heard again");

    expect(errors).toEqual([]);
    expect(logs.join("\n")).not.toContain("SpeechRecognition error: aborted");
    // The session is healthy again: nothing more is aborted or replaced.
    await vi.advanceTimersByTimeAsync(5000);
    expect(recognition.abortCalls).toBe(1);
    expect(FakeSpeechRecognition.instances).toHaveLength(1);
  });

  it("aborts it at once when the wait for its last result ran out", async () => {
    const { stt, finals, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one two", final: true }]);
    stt.stop({ lastResultWaitMs: 600 });

    await vi.advanceTimersByTimeAsync(600);
    expect(finals).toEqual(["one two"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(recognition.abortCalls).toBe(1);

    // The next turn starts seconds later and finds the session closed.
    recognition.emitError("aborted");
    recognition.emitEnd();
    stt.start();
    expect(recognition.open).toBe(true);
    expect(recognition.startCalls).toBe(2);
  });

  it("does not abort a session that closed while the wait for its last result was on", async () => {
    const { stt, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    stt.stop({ lastResultWaitMs: 600 });
    await vi.advanceTimersByTimeAsync(40);
    recognition.emitEnd();

    await vi.advanceTimersByTimeAsync(5000);
    expect(recognition.abortCalls).toBe(0);
  });

  it("replaces the recogniser when the session does not end even when aborted", async () => {
    const { stt, logs, errors, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "first turn", final: true }]);
    stt.stop({ lastResultWaitMs: 600 });
    await vi.advanceTimersByTimeAsync(600);
    stt.start(); // the next turn: the old session is still open
    expect(stt.isListeningActive()).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(recognition.abortCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);

    expect(FakeSpeechRecognition.instances).toHaveLength(2);
    const fresh = FakeSpeechRecognition.last;
    expect(fresh).not.toBe(recognition);
    expect(fresh.open).toBe(true);
    expect(fresh.lang).toBe(recognition.lang);
    expect(fresh.continuous).toBe(true);

    fresh.emitStart();
    fresh.emitResults([{ text: "second turn", final: true }]);
    expect(stt.getFullTranscript()).toBe("second turn");

    // Whatever the old recogniser still reports is not listened to.
    recognition.emitResults([{ text: "late words", final: true }]);
    recognition.emitEnd();
    expect(stt.getFullTranscript()).toBe("second turn");
    expect(fresh.startCalls).toBe(1);

    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("replacing the recogniser");
  });

  it("replaces it even when nobody is waiting, so that the next start works", async () => {
    const { stt, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    stt.stop({ lastResultWaitMs: 600 });
    await vi.advanceTimersByTimeAsync(600 + 1 + 1000);

    expect(FakeSpeechRecognition.instances).toHaveLength(2);
    const fresh = FakeSpeechRecognition.last;
    expect(fresh.open).toBe(false);

    stt.start();
    expect(fresh.open).toBe(true);
    expect(stt.isListeningActive()).toBe(true);
  });

  it("gives the new recogniser the shared track, and stops the old copy", async () => {
    const mic = new FakeMicTrack();
    const { stt, recognition } = createLogged({
      audioTrack: () => mic as unknown as MediaStreamTrack | null,
    });
    stt.start();
    recognition.emitStart();
    const firstCopy = recognition.startTracks[0] as FakeMicTrack;
    stt.stop({ lastResultWaitMs: 600 });
    await vi.advanceTimersByTimeAsync(600);
    stt.start();
    await vi.advanceTimersByTimeAsync(1 + 1000);

    const fresh = FakeSpeechRecognition.last;
    expect(fresh).not.toBe(recognition);
    const secondCopy = fresh.startTracks[0] as FakeMicTrack;
    expect(secondCopy.copyOf).toBe(mic);
    expect(secondCopy.readyState).toBe("live");
    expect(firstCopy.readyState).toBe("ended");
    expect(mic.readyState).toBe("live");
  });

  it("aborts a session that does not end during a silent restart", async () => {
    const { stt, errors, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    // The library recycles a session that went quiet: it asks the browser
    // to stop it and opens the next one. This time `end` never comes.
    (
      stt as unknown as { recycleRecognitionSilently(reason: string): void }
    ).recycleRecognitionSilently("test: recycle");
    await vi.advanceTimersByTimeAsync(150);
    expect(recognition.abortCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(recognition.abortCalls).toBe(1);

    recognition.emitError("aborted");
    recognition.emitEnd();
    expect(recognition.open).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(FakeSpeechRecognition.instances).toHaveLength(1);
    expect(stt.isListeningActive()).toBe(true);
    expect(errors).toEqual([]);
  });

  it("does nothing after destroy", async () => {
    const { stt, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    stt.stop({ lastResultWaitMs: 600 });
    await vi.advanceTimersByTimeAsync(600);
    stt.destroy();
    const aborts = recognition.abortCalls;

    await vi.advanceTimersByTimeAsync(5000);
    expect(recognition.abortCalls).toBe(aborts);
    expect(FakeSpeechRecognition.instances).toHaveLength(1);
  });
});

describe("STTLogic destroyed while it reopens a session the browser ended", () => {
  function createLogged() {
    const logs: string[] = [];
    const restarts: number[] = [];
    const stt = new STTLogic(
      (message) => logs.push(message),
      () => {},
      {},
    );
    stt.setRestartMetricsCallback((count) => restarts.push(count));
    return { stt, logs, restarts, recognition: FakeSpeechRecognition.last };
  }

  it("leaves no timer behind when destroyed before the session reopens", async () => {
    const { stt, logs, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    recognition.emitEnd(); // the browser ended the session by itself
    expect(recognition.startCalls).toBe(1); // the reopen is 150 ms away

    stt.destroy();
    expect(vi.getTimerCount()).toBe(0);

    const logged = logs.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(recognition.startCalls).toBe(1);
    expect(logs).toHaveLength(logged);
  });

  it("reports no restart when destroyed while the new session is starting", async () => {
    const { stt, logs, restarts, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    recognition.emitEnd();
    await vi.advanceTimersByTimeAsync(150);
    expect(recognition.startCalls).toBe(2); // reopened, `start` not yet reported

    stt.destroy();
    expect(vi.getTimerCount()).toBe(0);

    const logged = logs.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(restarts).toEqual([]);
    expect(logs).toHaveLength(logged);
  });

  it("still reports a restart that finishes while listening", async () => {
    const { stt, logs, restarts, recognition } = createLogged();
    stt.start();
    recognition.emitStart();
    recognition.emitEnd();
    await vi.advanceTimersByTimeAsync(150);
    recognition.emitStart();
    await vi.advanceTimersByTimeAsync(0);

    expect(restarts).toEqual([1]);
    expect(logs.some((line) => line.includes("restarted silently"))).toBe(true);
    stt.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("STTLogic after destroy()", () => {
  it("does not open the browser's recogniser again", async () => {
    const logs: string[] = [];
    const stt = new STTLogic((message) => logs.push(message), () => {}, {});
    const recognition = FakeSpeechRecognition.last;
    stt.start();
    recognition.emitStart();
    stt.destroy();

    stt.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(recognition.startCalls).toBe(1);
    expect(stt.isListeningActive()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(logs.some((line) => line.includes("destroyed"))).toBe(true);
  });

  it("stays closed when destroyed by whoever gets the last transcript", async () => {
    const stt: STTLogic = new STTLogic(
      () => {},
      () => stt.destroy(),
      {},
    );
    const recognition = FakeSpeechRecognition.last;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello", final: true }]);
    stt.stop({ lastResultWaitMs: 600 });

    // The waiting transcript goes out first, and its receiver destroys.
    stt.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(recognition.startCalls).toBe(1);
    expect(stt.isListeningActive()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
