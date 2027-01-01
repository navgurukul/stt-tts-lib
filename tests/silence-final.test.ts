import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeSpeechRecognition,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";
import { act, renderHook } from "./helpers/render-hook";

// STTLogic pulls in the filler manager, which imports Piper. Nothing here
// synthesizes speech, so the real package (WASM, workers) is not needed.
vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));

import { useSpeechToText } from "../src/consumer/react/use-speech-to-text";
import { speechRuntime } from "../src/consumer/runtime";
import { internalSpeechState } from "../src/internal/speech-state";
import { STTLogic } from "../src/stt/stt-logic";

/** `continueOnSilence: false`: the library sends the final text by itself. */

const THRESHOLD = 1500;
/** The silence is looked at every 100 ms, and the stop follows one tick later. */
const SLACK = 150;

function createStt(options: ConstructorParameters<typeof STTLogic>[2] = {}) {
  const finals: string[] = [];
  const stt = new STTLogic(
    () => {},
    (transcript) => finals.push(transcript),
    { continueOnSilence: false, silenceThresholdMs: THRESHOLD, ...options },
  );
  stt.start();
  const recognition = FakeSpeechRecognition.last;
  recognition.emitStart();
  return { stt, finals, recognition };
}

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
  speechRuntime.stt = null;
  speechRuntime.sttInit = null;
  internalSpeechState.setSpeaking(false);
});

afterEach(() => {
  speechRuntime.stt = null;
  speechRuntime.sttInit = null;
  internalSpeechState.setSpeaking(false);
  vi.useRealTimers();
});

describe("STTLogic with continueOnSilence: false", () => {
  it("sends the text once after the silence, and stops listening", async () => {
    const { stt, finals, recognition } = createStt();
    recognition.emitResults([{ text: "hello world", final: true }]);

    await wait(THRESHOLD - SLACK);
    expect(finals).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);

    await wait(2 * SLACK);
    expect(finals).toEqual(["hello world"]);
    expect(stt.isListeningActive()).toBe(false);
    expect(recognition.stopCalls).toBe(1);

    // The browser closes the session: nothing opens again, nothing is resent.
    recognition.emitEnd();
    await wait(10_000);
    expect(finals).toEqual(["hello world"]);
    expect(recognition.startCalls).toBe(1);
  });

  it("goes on listening when the option is left at its default", async () => {
    const { stt, finals, recognition } = createStt({ continueOnSilence: true });
    recognition.emitResults([{ text: "hello world", final: true }]);

    await wait(THRESHOLD * 4);

    expect(finals).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);
  });

  it("waits for as long as nobody has spoken", async () => {
    const { stt, finals } = createStt();

    await wait(THRESHOLD * 4);

    expect(finals).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);
  });

  it("counts the silence from the last result, not from the first", async () => {
    const { finals, recognition } = createStt();
    recognition.emitResults([{ text: "one", final: true }]);
    await wait(1000);
    recognition.emitResults([
      { text: "one", final: true },
      { text: "two", final: false },
    ]);
    await wait(1000);
    recognition.emitResults([
      { text: "one", final: true },
      { text: "two three", final: true },
    ]);
    await wait(1000);
    expect(finals).toEqual([]);

    await wait(500 + SLACK);
    expect(finals).toEqual(["one two three"]);
  });

  it("sends the words the browser had not settled yet along with the settled ones", async () => {
    const { finals, recognition } = createStt();
    recognition.emitResults([
      { text: "one two", final: true },
      { text: "three", final: false },
    ]);

    await wait(THRESHOLD + SLACK);

    expect(finals).toEqual(["one two three"]);
  });

  it("drops a result that comes after the text was sent", async () => {
    const { stt, finals, recognition } = createStt();
    recognition.emitResults([{ text: "one two", final: true }]);
    await wait(THRESHOLD + SLACK);

    recognition.emitResults([
      { text: "one two", final: true },
      { text: "three", final: true },
    ]);
    recognition.emitEnd();
    await wait(THRESHOLD + SLACK);

    expect(finals).toEqual(["one two"]);
    expect(stt.getFullTranscript()).toBe("one two");
  });

  it("keeps the text when the browser ends the session during the silence", async () => {
    const { finals, recognition } = createStt();
    // Never settled: the session ends first.
    recognition.emitResults([{ text: "hello world", final: false }]);
    await wait(500);
    recognition.emitEnd();
    await wait(200);
    expect(recognition.startCalls).toBe(2); // the silent restart
    recognition.emitStart();

    await wait(THRESHOLD);

    expect(finals).toEqual(["hello world"]);
  });

  it("sends nothing while the microphone is paused, and counts anew after the pause", async () => {
    const { stt, finals, recognition } = createStt();
    recognition.emitResults([{ text: "hello world", final: true }]);
    await wait(1000);
    stt.pauseMicrophone();
    recognition.emitEnd();
    await wait(THRESHOLD * 4);
    expect(finals).toEqual([]);

    stt.resumeMicrophone();
    recognition.emitStart();
    await wait(THRESHOLD - SLACK);
    expect(finals).toEqual([]);
    await wait(2 * SLACK);
    expect(finals).toEqual(["hello world"]);
  });

  it("does not send a cleared text", async () => {
    const { stt, finals, recognition } = createStt();
    recognition.emitResults([{ text: "hello world", final: true }]);
    stt.clearTranscript();

    await wait(THRESHOLD * 4);

    expect(finals).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);
  });

  it("works again on the next start, with only the new words", async () => {
    const { stt, finals, recognition } = createStt();
    recognition.emitResults([{ text: "first", final: true }]);
    await wait(THRESHOLD + SLACK);
    recognition.emitEnd();

    stt.start();
    recognition.emitStart();
    // The time since the last turn is not a silence of this one.
    await wait(THRESHOLD * 2);
    expect(finals).toEqual(["first"]);

    recognition.emitResults([{ text: "second", final: true }]);
    await wait(THRESHOLD + SLACK);
    expect(finals).toEqual(["first", "second"]);
  });

  it("does not send the text kept from the last turn before new words come", async () => {
    const { stt, finals, recognition } = createStt({
      preserveTranscriptOnStart: true,
    });
    recognition.emitResults([{ text: "first", final: true }]);
    await wait(THRESHOLD + SLACK);
    recognition.emitEnd();
    expect(finals).toEqual(["first"]);

    stt.start();
    recognition.emitStart();
    await wait(THRESHOLD * 2);
    expect(finals).toEqual(["first"]);

    recognition.emitResults([{ text: "second", final: true }]);
    await wait(THRESHOLD + SLACK);
    expect(finals).toEqual(["first", "first second"]);
  });
});

describe("useSpeechToText with continueOnSilence: false", () => {
  const init = { continueOnSilence: false, silenceThresholdMs: 800 };

  it("hands over the text after the silence it was given, and shows that listening is over", async () => {
    const onFinalTranscript = vi.fn();
    const hook = renderHook(() => useSpeechToText({ onFinalTranscript }));
    act(() => hook.current.startTranscription(init));
    act(() => {
      FakeSpeechRecognition.last.emitStart();
      FakeSpeechRecognition.last.emitResults([{ text: "hello", final: true }]);
    });
    expect(hook.current.listening).toBe(true);
    expect(hook.current.listeningReady).toBe(true);

    await act(async () => {
      await wait(800 + SLACK);
    });

    expect(onFinalTranscript.mock.calls).toEqual([["hello"]]);
    expect(hook.current.listening).toBe(false);
    expect(hook.current.listeningReady).toBe(false);
    expect(hook.current.transcript).toBe("hello");

    // Pressing Stop afterwards does not send the text a second time.
    act(() => void hook.current.stopTranscription());
    expect(onFinalTranscript).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it("can be started again from onFinalTranscript, turn after turn", async () => {
    const finals: string[] = [];
    const hook = renderHook(() =>
      useSpeechToText({
        onFinalTranscript: (text) => {
          finals.push(text);
          hook.current.startTranscription();
        },
      }),
    );
    act(() => hook.current.startTranscription(init));

    for (const text of ["first", "second"]) {
      const recognition = FakeSpeechRecognition.last;
      act(() => {
        recognition.emitStart();
        recognition.emitResults([{ text, final: true }]);
      });
      await act(async () => {
        await wait(800 + SLACK);
        FakeSpeechRecognition.settle(); // the old session closes only now
        await wait(300);
      });
      expect(hook.current.listening).toBe(true);
      expect(FakeSpeechRecognition.last.open).toBe(true);
    }

    expect(finals).toEqual(["first", "second"]);
    hook.unmount();
  });
});
