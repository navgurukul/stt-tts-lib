import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  vadOptions: [] as Array<Record<string, any>>,
  createSession: vi.fn(),
  /** The VAD library's own do-nothing frame handler. */
  defaultOnFrame: () => {},
}));

vi.mock("@ricky0123/vad-web", () => ({
  getDefaultRealTimeVADOptions: () => ({
    positiveSpeechThreshold: 0.3,
    negativeSpeechThreshold: 0.25,
    redemptionMs: 1400,
    minSpeechMs: 400,
    onFrameProcessed: mocks.defaultOnFrame,
  }),
  MicVAD: {
    new: vi.fn(async (options: Record<string, any>) => {
      mocks.vadOptions.push(options);
      // The controller checks that the detector really listens after a start.
      const vad = {
        listening: false,
        options,
        start: vi.fn(async () => {
          vad.listening = true;
        }),
        pause: vi.fn(async () => {
          vad.listening = false;
        }),
        destroy: vi.fn(async () => {}),
      };
      return vad;
    }),
  },
}));

vi.mock("onnxruntime-web/wasm", () => ({
  InferenceSession: { create: mocks.createSession },
  Tensor: class {
    constructor(
      public type: string,
      public data: Float32Array,
      public dims: number[],
    ) {}
  },
  env: { wasm: {} },
}));

import { setSpeechLogLevel } from "../src/internal/logger";
import { VADController, type TurnCheckEvent } from "../src/stt/vad-controller";

const FRAME_MS = 32;

function listen(controller: VADController) {
  const log: string[] = [];
  const checks: TurnCheckEvent[] = [];
  controller.onVoiceStart(() => log.push("start"));
  controller.onVoiceStop(() => log.push("stop"));
  controller.onVoiceMisfire(() => log.push("misfire"));
  controller.onTurnCheck((event) => checks.push(event));
  return { log, checks };
}

/** Feed frames through the VAD's per-frame callback for about `ms`. */
function feed(options: Record<string, any>, probability: number, ms: number) {
  const count = Math.ceil(ms / FRAME_MS);
  for (let i = 0; i < count; i++) {
    vi.advanceTimersByTime(FRAME_MS);
    options.onFrameProcessed({ isSpeech: probability }, new Float32Array(512).fill(0.1));
  }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  setSpeechLogLevel("silent");
  mocks.vadOptions.length = 0;
  mocks.createSession.mockReset();
  // The controller refuses to exist without a microphone API.
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setSpeechLogLevel("warn");
});

describe("VADController, default end of turn (silence)", () => {
  it("behaves as before: the VAD's silence window ends the turn", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const controller = new VADController();
    const { log, checks } = listen(controller);
    await controller.prepare();

    const options = mocks.vadOptions[0];
    expect(options.redemptionMs).toBe(1200);
    expect(options.minSpeechMs).toBe(400);
    // No model download in the default mode, and a frame asks no turn
    // model: the frame handler only tells the controller that audio flows.
    options.onFrameProcessed({ isSpeech: 0.9 }, new Float32Array(512));
    expect(checks).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    options.onSpeechRealStart();
    expect(log).toEqual(["start"]);
    options.onSpeechEnd(new Float32Array(16000));
    expect(log).toEqual(["start", "stop"]);
    options.onVADMisfire();
    expect(log).toEqual(["start", "stop", "misfire"]);
    expect(checks).toEqual([]);
  });

  it("uses minSilenceMs as the window", async () => {
    const controller = new VADController({ minSilenceMs: 700, endOfTurn: "silence" });
    await controller.prepare();
    expect(mocks.vadOptions[0].redemptionMs).toBe(700);
  });

  it("ignores smartTurn settings unless endOfTurn is smart", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const controller = new VADController({ smartTurn: { maxWaitMs: 5000 } });
    await controller.prepare();
    expect(mocks.vadOptions[0].redemptionMs).toBe(1200);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("VADController, smart end of turn", () => {
  function modelAnswers(probability: number) {
    vi.stubGlobal("caches", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array(1_200_000))),
    );
    mocks.createSession.mockResolvedValue({
      inputNames: ["input_features"],
      outputNames: ["logits"],
      run: vi.fn(async () => ({ logits: { data: [probability] } })),
      release: vi.fn(async () => {}),
    });
  }

  it("keeps the VAD window long and ends the turn when the model says finished", async () => {
    modelAnswers(0.92);
    const controller = new VADController({ endOfTurn: "smart" });
    const { log, checks } = listen(controller);
    await controller.prepare();
    await settle();

    const options = mocks.vadOptions[0];
    expect(options.redemptionMs).toBe(3000);
    expect(options.minSpeechMs).toBe(400);

    feed(options, 0.9, 420);
    options.onSpeechRealStart();
    expect(log).toEqual(["start"]);
    feed(options, 0.9, 400);
    feed(options, 0.01, 320);
    await settle();
    feed(options, 0.01, 100);

    expect(log).toEqual(["start", "stop"]);
    expect(checks[0]).toMatchObject({ type: "check", probability: 0.92, complete: true });
    expect(checks[1]).toMatchObject({ type: "end", reason: "model" });

    // The VAD's own end of segment adds nothing.
    options.onSpeechEnd(new Float32Array(16000));
    expect(log).toEqual(["start", "stop"]);
  });

  it("waits for the recogniser before ending the turn", async () => {
    modelAnswers(0.92);
    const controller = new VADController({ endOfTurn: "smart" });
    const { log } = listen(controller);
    let quietMs: number | null = 20;
    controller.setTranscriptProbe(() => quietMs);
    await controller.prepare();
    await settle();
    const options = mocks.vadOptions[0];

    feed(options, 0.9, 420);
    options.onSpeechRealStart();
    feed(options, 0.9, 400);
    feed(options, 0.01, 320);
    await settle();
    feed(options, 0.01, 300);
    expect(log).toEqual(["start"]);

    quietMs = 400;
    feed(options, 0.01, 32);
    expect(log).toEqual(["start", "stop"]);
  });

  it("waits up to maxWaitMs when the model says not finished", async () => {
    modelAnswers(0.08);
    const controller = new VADController({
      endOfTurn: "smart",
      smartTurn: { maxWaitMs: 2500, pauseMs: 200, threshold: 0.6 },
    });
    const { log, checks } = listen(controller);
    await controller.prepare();
    await settle();
    const options = mocks.vadOptions[0];
    expect(options.redemptionMs).toBe(2500);

    feed(options, 0.9, 420);
    options.onSpeechRealStart();
    feed(options, 0.01, 220);
    await settle();
    feed(options, 0.01, 2200);
    expect(log).toEqual(["start"]);
    expect(checks[0]).toMatchObject({ type: "check", complete: false });

    options.onSpeechEnd(new Float32Array(16000));
    expect(log).toEqual(["start", "stop"]);
    expect(checks.at(-1)).toMatchObject({ type: "end", reason: "timeout" });
  });

  it("uses the old silence timing when the model cannot be downloaded", async () => {
    vi.stubGlobal("caches", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    const controller = new VADController({ endOfTurn: "smart", minSilenceMs: 900 });
    const { log, checks } = listen(controller);
    await controller.prepare();
    await settle();
    const options = mocks.vadOptions[0];

    feed(options, 0.9, 420);
    options.onSpeechRealStart();
    feed(options, 0.01, 320);
    await settle();
    feed(options, 0.01, 500);
    expect(log).toEqual(["start"]);
    feed(options, 0.01, 120);
    expect(log).toEqual(["start", "stop"]);
    expect(checks[0]).toMatchObject({ type: "check", probability: null });
    expect(checks.at(-1)).toMatchObject({ type: "end", reason: "fallback" });
  });

  it("does not wait for the model download before it is ready to listen", async () => {
    vi.stubGlobal("caches", undefined);
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const controller = new VADController({ endOfTurn: "smart" });
    await expect(controller.prepare()).resolves.toBeUndefined();
  });

  it("loads the model when listening starts without a separate prepare step", async () => {
    modelAnswers(0.92);
    const controller = new VADController({ endOfTurn: "smart" });
    await controller.start();
    await settle();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
  });

  it("passes on a misfire (speech too short to be a turn)", async () => {
    modelAnswers(0.9);
    const controller = new VADController({ endOfTurn: "smart" });
    const { log } = listen(controller);
    await controller.prepare();
    mocks.vadOptions[0].onVADMisfire();
    expect(log).toEqual(["misfire"]);
  });

  it("still tells the controller that audio is flowing: one frame handler serves both", async () => {
    modelAnswers(0.92);
    const controller = new VADController({ endOfTurn: "smart" });
    const failures: Array<{ code: string }> = [];
    controller.onError((failure) => failures.push(failure));
    await controller.start();
    await settle();
    const options = mocks.vadOptions[0];

    // Frames arrive for 40 s: no "the microphone stopped" alarm.
    for (let second = 0; second < 40; second++) {
      options.onFrameProcessed({ isSpeech: 0.01 }, new Float32Array(512));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(failures).toEqual([]);
    expect(controller.isActive()).toBe(true);

    // No frames for 40 s: the alarm that the frames were holding off.
    await vi.advanceTimersByTimeAsync(40000);
    expect(failures.map((failure) => failure.code)).toEqual(["audio-capture"]);
  });

  it("drops the open turn when listening stops", async () => {
    modelAnswers(0.92);
    const controller = new VADController({ endOfTurn: "smart" });
    const { log, checks } = listen(controller);
    await controller.start();
    await settle();
    const options = mocks.vadOptions[0];

    feed(options, 0.9, 420);
    options.onSpeechRealStart();
    feed(options, 0.01, 320);
    controller.stop();
    await settle();
    feed(options, 0.01, 200);
    expect(log).toEqual(["start"]);
    expect(checks).toEqual([]);
  });

  it("keeps the VAD window long enough for the model to be asked and answer", async () => {
    modelAnswers(0.95);
    const controller = new VADController({
      endOfTurn: "smart",
      smartTurn: { pauseMs: 600, maxWaitMs: 100, threshold: 7 },
    });
    const { log, checks } = listen(controller);
    await controller.prepare();
    await settle();
    const options = mocks.vadOptions[0];
    expect(options.redemptionMs).toBe(1600);

    // A threshold above 1 is treated as 1: 0.95 is not enough to end the turn.
    feed(options, 0.9, 420);
    options.onSpeechRealStart();
    feed(options, 0.01, 640);
    await settle();
    feed(options, 0.01, 200);
    expect(checks[0]).toMatchObject({ type: "check", probability: 0.95, complete: false });
    expect(log).toEqual(["start"]);
  });

  it("falls back to the defaults for settings that are not numbers", async () => {
    modelAnswers(0.5);
    const controller = new VADController({
      endOfTurn: "smart",
      smartTurn: { pauseMs: Number.NaN, maxWaitMs: Number.NaN, threshold: Number.NaN },
    });
    await controller.prepare();
    expect(mocks.vadOptions[0].redemptionMs).toBe(3000);
  });

  it("tries the model download again the next time listening starts", async () => {
    vi.stubGlobal("caches", undefined);
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(new Response(new Uint8Array(1_200_000)));
    vi.stubGlobal("fetch", fetchMock);
    mocks.createSession.mockResolvedValue({
      inputNames: ["input_features"],
      outputNames: ["logits"],
      run: vi.fn(async () => ({ logits: { data: [0.9] } })),
      release: vi.fn(async () => {}),
    });
    const controller = new VADController({ endOfTurn: "smart" });
    await controller.prepare();
    await settle();
    expect(mocks.createSession).not.toHaveBeenCalled();

    await controller.start();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
  });
});
