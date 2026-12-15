import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeSpeechRecognition,
  enableFakeOnDeviceRecognition,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";

vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));

import { STTLogic, type ListeningReadyInfo } from "../src/stt/stt-logic";
import {
  createSpeechToTextControls,
  initializeSpeechToText,
} from "../src/consumer/speech-to-text";

function createStt(options: ConstructorParameters<typeof STTLogic>[2] = {}) {
  const ready: ListeningReadyInfo[] = [];
  const stt = new STTLogic(
    () => {},
    () => {},
    { onListeningReady: (info) => ready.push(info), ...options },
  );
  return { stt, ready, recognition: FakeSpeechRecognition.last };
}

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("onListeningReady", () => {
  it("waits for the browser's start event and reports how long it took", async () => {
    const { stt, ready, recognition } = createStt();
    stt.start();
    expect(recognition.startCalls).toBe(1);
    expect(ready).toEqual([]); // start() returned; the browser is not listening yet

    await settle(3000);
    expect(ready).toEqual([]);
    recognition.emitStart();

    expect(ready).toEqual([{ delayMs: 3000, restart: false, onDevice: false }]);
  });

  it("fires once per browser start event", async () => {
    const { stt, ready, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitStart(); // a duplicate event must not announce twice
    expect(ready).toHaveLength(1);
  });

  it("is not called when listening is stopped before the browser got there", async () => {
    const { stt, ready, recognition } = createStt();
    stt.start();
    stt.stop();
    recognition.emitStart(); // the stopped session reports start on its way out
    recognition.emitEnd();
    expect(ready).toEqual([]);
  });

  it("is not called when the microphone was refused before the browser got there", async () => {
    const { stt, ready, recognition } = createStt();
    stt.start();
    recognition.emitError("not-allowed");
    recognition.emitStart();
    expect(stt.isListeningActive?.() ?? false).toBe(false);
    expect(ready).toEqual([]);
  });

  it("a stopped session's late start is not taken for the next start()", async () => {
    const { stt, ready, recognition } = createStt();
    stt.start();
    stt.stop();
    await settle(100);
    stt.start(); // the first session is still closing, so this one has to wait
    expect(recognition.open).toBe(true);

    recognition.emitStart(); // late start of the first, stopped session
    expect(ready).toEqual([]);

    await settle(400);
    recognition.emitEnd(); // first session gone; the second opens now
    await settle(250);
    recognition.emitStart();

    // Timed from the second start(), and not marked as a silent restart.
    expect(ready).toEqual([{ delayMs: 650, restart: false, onDevice: false }]);
  });

  it("marks the library's silent restarts", async () => {
    const { stt, ready, recognition } = createStt();
    stt.start();
    recognition.emitStart();
    recognition.emitResults([{ text: "hello there", final: true }]);

    recognition.emitEnd(); // the browser ended the session by itself
    await settle(1000); // the library reopens it
    expect(recognition.startCalls).toBe(2);
    expect(ready).toHaveLength(1);
    await settle(500);
    recognition.emitStart();

    expect(ready).toHaveLength(2);
    expect(ready[1].restart).toBe(true);
    expect(ready[1].onDevice).toBe(false);
    // Measured from when the session was reopened, not from start().
    expect(ready[1].delayMs).toBeGreaterThanOrEqual(500);
    expect(ready[1].delayMs).toBeLessThan(1500);
  });

  it("fires again after a pause and resume", async () => {
    const { stt, ready, recognition } = createStt({ continueOnSilence: true });
    stt.start();
    recognition.emitStart();

    stt.pauseMicrophone();
    recognition.emitEnd();
    await settle(2000);
    stt.resumeMicrophone();
    expect(ready).toHaveLength(1);
    await settle(120);
    recognition.emitStart();

    expect(ready).toHaveLength(2);
    expect(ready[1]).toEqual({ delayMs: 120, restart: false, onDevice: false });
  });

  it("says when the session is on-device", async () => {
    enableFakeOnDeviceRecognition("available");
    const { stt, ready, recognition } = createStt({ onDeviceRecognition: "prefer" });
    stt.start();
    await settle(); // language pack check
    expect(recognition.startCalls).toBe(1);
    await settle(2800);
    recognition.emitStart();

    expect(ready).toEqual([{ delayMs: 2800, restart: false, onDevice: true }]);
  });

  it("includes the time spent on the language pack in the delay", async () => {
    let finishDownload: (ok: boolean) => void = () => {};
    enableFakeOnDeviceRecognition(
      "downloadable",
      new Promise<boolean>((resolve) => (finishDownload = resolve)),
    );
    const { stt, ready, recognition } = createStt({ onDeviceRecognition: "require" });
    stt.start();
    await settle(4000);
    expect(recognition.startCalls).toBe(0);
    finishDownload(true);
    await settle();
    expect(recognition.startCalls).toBe(1);
    await settle(1000);
    recognition.emitStart();

    expect(ready).toEqual([{ delayMs: 5000, restart: false, onDevice: true }]);
  });

  it("a callback that throws does not break listening", async () => {
    const stt = new STTLogic(() => {}, () => {}, {
      onListeningReady: () => {
        throw new Error("app bug");
      },
    });
    const recognition = FakeSpeechRecognition.last;
    stt.start();
    expect(() => recognition.emitStart()).not.toThrow();
    recognition.emitResults([{ text: "still here", final: true }]);
    expect(stt.getFullTranscript()).toBe("still here");
  });

  it("reaches apps through createSpeechToTextControls", async () => {
    const ready: ListeningReadyInfo[] = [];
    const controls = createSpeechToTextControls({
      onListeningReady: (info) => ready.push(info),
    });
    controls.startTranscription();
    await settle(40);
    FakeSpeechRecognition.last.emitStart();
    expect(ready).toEqual([{ delayMs: 40, restart: false, onDevice: false }]);
    controls.destroyTranscription();
  });
});

describe("onDevicePackWaitMs", () => {
  function slowPack() {
    let finish: (ok: boolean) => void = () => {};
    enableFakeOnDeviceRecognition(
      "downloadable",
      new Promise<boolean>((resolve) => (finish = resolve)),
    );
    return (ok: boolean) => finish(ok);
  }

  it("default: gives a slow pack 1500 ms, then uses the browser's default", async () => {
    slowPack();
    const { stt, recognition } = createStt({ onDeviceRecognition: "prefer" });
    stt.start();
    await settle(1499);
    expect(recognition.starts).toEqual([]);
    await settle(1);
    expect(recognition.starts).toEqual([{ track: null, processLocally: false }]);
  });

  it("0: never waits for the pack", async () => {
    slowPack();
    const { stt, recognition } = createStt({
      onDeviceRecognition: "prefer",
      onDevicePackWaitMs: 0,
    });
    stt.start();
    await settle(0);
    expect(recognition.starts).toEqual([{ track: null, processLocally: false }]);
  });

  it("a longer wait keeps the first session on the device", async () => {
    const finish = slowPack();
    const { stt, recognition } = createStt({
      onDeviceRecognition: "prefer",
      onDevicePackWaitMs: 10_000,
    });
    stt.start();
    await settle(4000);
    expect(recognition.starts).toEqual([]); // the default would have given up by now
    finish(true);
    await settle();
    expect(recognition.starts).toEqual([{ track: null, processLocally: true }]);
  });

  it("a longer wait still gives up when the pack does not arrive", async () => {
    slowPack();
    const { stt, recognition } = createStt({
      onDeviceRecognition: "prefer",
      onDevicePackWaitMs: 5000,
    });
    stt.start();
    await settle(4999);
    expect(recognition.starts).toEqual([]);
    await settle(1);
    expect(recognition.starts).toEqual([{ track: null, processLocally: false }]);
  });

  it("reaches the recogniser through initializeSpeechToText", async () => {
    slowPack();
    initializeSpeechToText({ onDeviceRecognition: "prefer", onDevicePackWaitMs: 0 });
    const controls = createSpeechToTextControls({});
    controls.startTranscription();
    await settle(0);
    expect(FakeSpeechRecognition.last.starts).toEqual([
      { track: null, processLocally: false },
    ]);
    controls.destroyTranscription();
    initializeSpeechToText({});
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "ignores %s and keeps the default",
    async (value) => {
      slowPack();
      const { stt, recognition } = createStt({
        onDeviceRecognition: "prefer",
        onDevicePackWaitMs: value,
      });
      stt.start();
      await settle(1499);
      expect(recognition.starts).toEqual([]);
      await settle(1);
      expect(recognition.starts).toHaveLength(1);
    },
  );

  it("does not shorten require, which always waits", async () => {
    const finish = slowPack();
    const { stt, recognition } = createStt({
      onDeviceRecognition: "require",
      onDevicePackWaitMs: 0,
    });
    stt.start();
    await settle(8000);
    expect(recognition.starts).toEqual([]);
    finish(true);
    await settle();
    expect(recognition.starts).toEqual([{ track: null, processLocally: true }]);
  });
});
