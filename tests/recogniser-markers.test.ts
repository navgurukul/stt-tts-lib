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
import { stripModelMarkers } from "../src/stt/transcript-merge";

describe("stripModelMarkers", () => {
  it("removes an end-of-sentence marker", () => {
    expect(stripModelMarkers("hello world </S>")).toBe("hello world");
    expect(stripModelMarkers("hello world</s>")).toBe("hello world");
  });

  it("removes a start-of-sentence marker", () => {
    expect(stripModelMarkers("<s> hello world")).toBe("hello world");
    expect(stripModelMarkers("<S>hello")).toBe("hello");
  });

  it("leaves one space where a marker stood between words", () => {
    expect(stripModelMarkers("how are you </S> I am fine")).toBe(
      "how are you I am fine",
    );
    expect(stripModelMarkers("stop</S>wait")).toBe("stop wait");
  });

  it("gives an empty string for a marker alone", () => {
    expect(stripModelMarkers("</S>")).toBe("");
    expect(stripModelMarkers(" <s> </s> ")).toBe("");
  });

  it("does not touch text without a marker", () => {
    expect(stripModelMarkers("  no no no  ")).toBe("no no no");
    expect(stripModelMarkers("a < b and b > a")).toBe("a < b and b > a");
    expect(stripModelMarkers("less than 3 is <3")).toBe("less than 3 is <3");
    expect(stripModelMarkers("two  spaces")).toBe("two  spaces");
    expect(stripModelMarkers("नहीं रुको")).toBe("नहीं रुको");
    expect(stripModelMarkers("")).toBe("");
  });
});

function createStt(options: ConstructorParameters<typeof STTLogic>[2] = {}) {
  const finals: string[] = [];
  const interims: string[] = [];
  const logs: string[] = [];
  const stt = new STTLogic(
    (message) => logs.push(message),
    (transcript) => finals.push(transcript),
    {
      onInterimTranscript: (text) => interims.push(text),
      ...options,
    },
  );
  const markerLogs = () => logs.filter((line) => line.includes("sentence marker"));
  return { stt, finals, interims, markerLogs, recognition: FakeSpeechRecognition.last };
}

describe("STTLogic and the recogniser's sentence markers", () => {
  let current: STTLogic | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    installFakeSpeechRecognition();
  });

  afterEach(() => {
    current?.destroy();
    current = null;
    vi.useRealTimers();
  });

  it("leaves a marker in a final result out of the transcript", () => {
    const { stt, finals, interims, recognition } = createStt();
    current = stt;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "what is the capital of France </S>", final: true }]);

    expect(interims.at(-1)).toBe("what is the capital of France");
    stt.stop();
    expect(finals).toEqual(["what is the capital of France"]);
  });

  it("leaves a marker in an unsettled result out of the live text and of the transcript sent on stop", () => {
    const { stt, finals, interims, recognition } = createStt();
    current = stt;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "tell me more</S>", final: false }]);

    expect(interims.at(-1)).toBe("tell me more");
    stt.stop();
    expect(finals).toEqual(["tell me more"]);
  });

  it("adds nothing for a result that is only a marker", () => {
    const { stt, finals, interims, recognition } = createStt();
    current = stt;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([
      { text: "yes", final: true },
      { text: "</S>", final: true },
      { text: "</S>", final: false },
    ]);

    expect(interims.at(-1)).toBe("yes");
    stt.stop();
    expect(finals).toEqual(["yes"]);
  });

  it("removes the marker in every transcriptDedupe mode", () => {
    for (const transcriptDedupe of ["boundary", "aggressive", "off"] as const) {
      installFakeSpeechRecognition();
      const { stt, finals, recognition } = createStt({ transcriptDedupe });
      stt.start();
      recognition.emitStart();
      recognition.emitResults([{ text: "no no no </S>", final: true }]);
      stt.stop();
      stt.destroy();
      expect(finals).toEqual([transcriptDedupe === "aggressive" ? "no" : "no no no"]);
    }
  });

  it("says so in the log once, however many results carry the marker, and again after listening starts anew", () => {
    const { stt, markerLogs, recognition } = createStt();
    current = stt;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "one </S>", final: false }]);
    recognition.emitResults([{ text: "one two </S>", final: false }]);
    recognition.emitResults([{ text: "one two three </S>", final: true }]);
    expect(markerLogs()).toHaveLength(1);

    stt.stop();
    FakeSpeechRecognition.settle();
    vi.advanceTimersByTime(2000);

    stt.start();
    FakeSpeechRecognition.last.emitStart();
    FakeSpeechRecognition.last.emitResults([{ text: "four </S>", final: true }]);
    expect(markerLogs()).toHaveLength(2);
  });

  it("says so again after the transcript is cleared, as a conversation does between turns", () => {
    const { stt, finals, markerLogs, recognition } = createStt();
    current = stt;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "first turn </S>", final: true }]);
    expect(markerLogs()).toHaveLength(1);

    stt.clearTranscript();
    recognition.emitResults([
      { text: "first turn </S>", final: true },
      { text: "second turn </S>", final: true },
    ]);
    expect(markerLogs()).toHaveLength(2);

    stt.stop();
    expect(finals.at(-1)).not.toContain("<");
  });

  it("logs nothing when no result carries a marker", () => {
    const { stt, markerLogs, recognition } = createStt();
    current = stt;
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "is 2 < 3", final: true }]);
    stt.stop();
    expect(markerLogs()).toEqual([]);
  });
});
