import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A stand-in for vad-web's MicVAD, modelled on version 0.0.30:
 * - `start()` only logs when called in a state it cannot start from;
 * - a first start whose microphone request fails leaves it "errored";
 * - `pause()` stops hearing frames only after the stream has been closed;
 * - `destroy()` throws before freeing the model if it never opened a mic.
 */
const mocks = vi.hoisted(() => {
  type State =
    | "uninitialized"
    | "initializing"
    | "initialized"
    | "errored"
    | "destroyed";

  const control = {
    instances: [] as FakeMicVAD[],
    newCalls: 0,
    failNew: null as Error | null,
    gateNew: null as Promise<void> | null,
    failAfterStream: null as Error | null,
  };

  class FakeMicVAD {
    listening = false;
    state: State = "uninitialized";
    stream: unknown = null;
    /** vad-web's frame processor: frames are ignored while this is false. */
    hearing = false;
    modelReleases = 0;
    options: any;

    constructor(options: any) {
      this.options = { ...options };
    }

    static async new(options: any) {
      control.newCalls += 1;
      if (control.gateNew) await control.gateNew;
      if (control.failNew) throw control.failNew;
      const vad = new FakeMicVAD(options);
      control.instances.push(vad);
      return vad;
    }

    start = async () => {
      switch (this.state) {
        case "uninitialized": {
          this.state = "initializing";
          this.hearing = true;
          try {
            this.stream = await this.options.getStream();
          } catch (error) {
            this.state = "errored";
            throw error;
          }
          if (control.failAfterStream) throw control.failAfterStream;
          this.listening = true;
          this.state = "initialized";
          break;
        }
        case "initialized": {
          if (this.listening) return;
          this.listening = true;
          this.hearing = true;
          this.stream = await this.options.resumeStream(this.stream);
          break;
        }
        default:
          break; // vad-web logs and returns
      }
    };

    pause = async () => {
      if (!this.listening) return;
      this.listening = false;
      if (!this.stream) throw new Error("MicVAD has null stream");
      await this.options.pauseStream(this.stream);
      this.hearing = false;
    };

    destroy = async () => {
      this.state = "destroyed";
      if (!this.stream) throw new Error("MicVAD has null stream");
      if (this.listening) await this.pause();
      await this.model.release();
    };

    model = {
      release: async () => {
        this.modelReleases += 1;
      },
    };

    /** The audio thread delivering one frame. */
    frame(samples: Float32Array | null = null, isSpeech = 0) {
      if (!this.listening || !this.hearing) return false;
      this.options.onFrameProcessed({ isSpeech, notSpeech: 1 - isSpeech }, samples);
      return true;
    }
  }

  return { control, FakeMicVAD };
});

vi.mock("@ricky0123/vad-web", () => ({
  getDefaultRealTimeVADOptions: () => ({
    positiveSpeechThreshold: 0.3,
    negativeSpeechThreshold: 0.25,
  }),
  MicVAD: mocks.FakeMicVAD,
}));
vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} } }));

import {
  VADController,
  describeVadFailure,
  type VadFailure,
} from "../src/stt/vad-controller";

class FakeTrack extends EventTarget {
  readyState: "live" | "ended" = "live";
  stop() {
    this.readyState = "ended";
  }
  /** The device went away: unplugged, or taken by another app. */
  lose() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

class FakeStream {
  track = new FakeTrack();
  getTracks() {
    return [this.track];
  }
  getAudioTracks() {
    return [this.track];
  }
}

function domError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

/** A promise the test settles by hand. */
function gate<T = void>() {
  let open!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

const mic = {
  streams: [] as FakeStream[],
  calls: 0,
  /** The permission prompt: when set, the request waits for it. */
  prompt: null as ReturnType<typeof gate> | null,
  error: null as Error | null,
};

const openMics = () =>
  mic.streams.filter((stream) => stream.track.readyState === "live").length;
const vadAt = (index: number) => mocks.control.instances[index];
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

let rejections: unknown[] = [];
const onRejection = (reason: unknown) => rejections.push(reason);

beforeEach(() => {
  mocks.control.instances.length = 0;
  mocks.control.newCalls = 0;
  mocks.control.failNew = null;
  mocks.control.gateNew = null;
  mocks.control.failAfterStream = null;
  mic.streams.length = 0;
  mic.calls = 0;
  mic.prompt = null;
  mic.error = null;
  rejections = [];
  process.on("unhandledRejection", onRejection);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => {
        mic.calls += 1;
        if (mic.prompt) await mic.prompt.promise;
        if (mic.error) throw mic.error;
        const stream = new FakeStream();
        mic.streams.push(stream);
        return stream;
      },
    },
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await new Promise((resolve) => setTimeout(resolve, 0));
  process.off("unhandledRejection", onRejection);
  expect(rejections).toEqual([]);
});

describe("VADController: start and stop", () => {
  it("opens the microphone on start and closes it on stop", async () => {
    const controller = new VADController();
    await controller.start();
    expect(controller.isActive()).toBe(true);
    expect(openMics()).toBe(1);

    controller.stop();
    await flush();
    expect(controller.isActive()).toBe(false);
    expect(openMics()).toBe(0);
  });

  it("hands out its microphone track only while the microphone is open", async () => {
    const controller = new VADController();
    expect(controller.getAudioTrack()).toBeNull();

    await controller.start();
    expect(controller.getAudioTrack()).toBe(mic.streams.at(-1)!.track);

    controller.stop();
    await flush();
    expect(controller.getAudioTrack()).toBeNull();
  });

  it("does not hand out a track that has ended", async () => {
    const controller = new VADController();
    await controller.start();
    mic.streams.at(-1)!.track.readyState = "ended";
    expect(controller.getAudioTrack()).toBeNull();
  });

  it("does not leave the microphone on when stop arrives during the permission prompt", async () => {
    mic.prompt = gate();
    const controller = new VADController();
    const starting = controller.start();
    await flush();

    controller.stop();
    mic.prompt.open();
    await starting;
    await flush();

    expect(controller.isActive()).toBe(false);
    expect(openMics()).toBe(0);
    expect(vadAt(0).listening).toBe(false);
  });

  it("ends up listening when stop and then start arrive during the prompt", async () => {
    mic.prompt = gate();
    const controller = new VADController();
    const first = controller.start();
    await flush();
    controller.stop();
    const second = controller.start();
    mic.prompt.open();
    await Promise.all([first, second]);

    expect(controller.isActive()).toBe(true);
    expect(openMics()).toBe(1);
  });

  it("asks for the microphone once when start is called twice", async () => {
    mic.prompt = gate();
    const controller = new VADController();
    const first = controller.start();
    const second = controller.start();
    await flush();
    mic.prompt.open();
    await Promise.all([first, second]);

    expect(mic.calls).toBe(1);
    expect(mocks.control.newCalls).toBe(1);
    expect(controller.isActive()).toBe(true);
  });

  it("still hears audio when start follows stop straight away", async () => {
    const controller = new VADController();
    await controller.start();

    controller.stop();
    await controller.start();
    await flush();

    expect(controller.isActive()).toBe(true);
    expect(vadAt(0).frame()).toBe(true);
    expect(openMics()).toBe(1);
  });

  it("does not leave the microphone on when stop arrives while it is reopening", async () => {
    const controller = new VADController();
    await controller.start();
    controller.stop();
    await flush();

    mic.prompt = gate();
    const starting = controller.start();
    await flush();
    controller.stop();
    mic.prompt.open();
    await starting;
    await flush();

    expect(openMics()).toBe(0);
    expect(controller.isActive()).toBe(false);
  });

  it("closes the microphone when stop follows a start on a running detector", async () => {
    const controller = new VADController();
    await controller.start();

    void controller.start();
    controller.stop();
    await flush();

    expect(openMics()).toBe(0);
    expect(controller.isActive()).toBe(false);
  });

  it("does not report a denied microphone the caller had already given up on", async () => {
    mic.prompt = gate();
    const controller = new VADController();
    const starting = controller.start();
    await flush();

    controller.stop();
    mic.error = domError("NotAllowedError");
    mic.prompt.open();

    await expect(starting).resolves.toBeUndefined();
    expect(controller.isActive()).toBe(false);
    mic.error = null;
    mic.prompt = null;
    await controller.start();
    expect(controller.isActive()).toBe(true);
  });

  it("stops while the model is still loading", async () => {
    const loading = gate();
    mocks.control.gateNew = loading.promise;
    const controller = new VADController();
    const starting = controller.start();
    await flush();

    controller.stop();
    loading.open();
    await starting;

    expect(mic.calls).toBe(0);
    expect(controller.isActive()).toBe(false);
  });
});

describe("VADController: failures", () => {
  it("reports a denied microphone and works on the next try", async () => {
    mic.error = domError("NotAllowedError");
    const controller = new VADController();

    const failure = await controller.start().then(
      () => null,
      (error) => describeVadFailure(error),
    );
    expect(failure).toEqual({
      code: "not-allowed",
      message: "Microphone permission was denied.",
    });
    expect(controller.isActive()).toBe(false);
    await flush();
    // The stuck detector is thrown away, with its model.
    expect(vadAt(0).modelReleases).toBe(1);

    mic.error = null;
    await controller.start();
    expect(mocks.control.instances).toHaveLength(2);
    expect(controller.isActive()).toBe(true);
  });

  it("releases the microphone when start fails after it was opened", async () => {
    mocks.control.failAfterStream = new Error("createScriptProcessor failed");
    const controller = new VADController();

    await expect(controller.start()).rejects.toThrow("createScriptProcessor");
    await flush();
    expect(openMics()).toBe(0);
    expect(controller.isActive()).toBe(false);

    mocks.control.failAfterStream = null;
    await controller.start();
    expect(controller.isActive()).toBe(true);
    expect(openMics()).toBe(1);
  });

  it("does not claim to be listening when the detector refuses to start", async () => {
    const controller = new VADController();
    await controller.prepare();
    vadAt(0).state = "errored";

    await expect(controller.start()).rejects.toThrow("did not start");
    expect(controller.isActive()).toBe(false);

    await controller.start();
    expect(controller.isActive()).toBe(true);
  });

  it("tries the model again after a failed load", async () => {
    mocks.control.failNew = new Error("404 silero_vad_v5.onnx");
    const controller = new VADController();
    await expect(controller.start()).rejects.toThrow("404");
    expect(describeVadFailure(new Error("404")).code).toBe("vad-failed");

    mocks.control.failNew = null;
    await controller.start();
    expect(mocks.control.newCalls).toBe(2);
    expect(controller.isActive()).toBe(true);
  });

  it("names the failure for the app", () => {
    expect(describeVadFailure(domError("NotFoundError")).code).toBe(
      "audio-capture",
    );
    expect(describeVadFailure(domError("NotReadableError")).code).toBe(
      "audio-capture",
    );
    expect(describeVadFailure(domError("SecurityError")).code).toBe(
      "not-allowed",
    );
    expect(describeVadFailure("boom")).toEqual({
      code: "vad-failed",
      message: "Voice detection could not start: boom",
    });
  });
});

describe("VADController: destroy", () => {
  it("frees a detector that was prepared but never started", async () => {
    const controller = new VADController();
    await controller.prepare();

    controller.destroy();
    await flush();
    // vad-web's own destroy throws here; no unhandled rejection (checked in
    // afterEach) and the model is still freed.
    expect(vadAt(0).modelReleases).toBe(1);
  });

  it("frees the detector when destroyed while the model loads", async () => {
    const loading = gate();
    mocks.control.gateNew = loading.promise;
    const controller = new VADController();
    const preparing = controller.prepare();
    await flush();

    controller.destroy();
    loading.open();
    await preparing;
    await flush();

    expect(mocks.control.instances).toHaveLength(1);
    expect(vadAt(0).state).toBe("destroyed");
    expect(vadAt(0).modelReleases).toBe(1);
  });

  it("releases the microphone when destroyed during the permission prompt", async () => {
    mic.prompt = gate();
    const controller = new VADController();
    const starting = controller.start();
    await flush();

    controller.destroy();
    mic.prompt.open();
    await starting;
    await flush();

    expect(openMics()).toBe(0);
    expect(controller.isActive()).toBe(false);
  });

  it("closes the microphone and the model of a running detector", async () => {
    const controller = new VADController();
    await controller.start();

    controller.destroy();
    await flush();
    expect(openMics()).toBe(0);
    expect(vadAt(0).modelReleases).toBe(1);
  });

  it("can be started again after destroy", async () => {
    const controller = new VADController();
    await controller.start();
    controller.destroy();

    await controller.start();
    expect(mocks.control.instances).toHaveLength(2);
    expect(controller.isActive()).toBe(true);
    expect(openMics()).toBe(1);
  });

  it("does not pass on events from a detector it has let go of", async () => {
    const controller = new VADController();
    await controller.start();
    const old = vadAt(0);
    controller.destroy();

    const heard: string[] = [];
    controller.onVoiceStart(() => heard.push("start"));
    await controller.start();
    old.options.onSpeechRealStart();
    expect(heard).toEqual([]);
    vadAt(1).options.onSpeechRealStart();
    expect(heard).toEqual(["start"]);
  });

  it("reports the first sound of a stretch of speech, before it is confirmed", async () => {
    const controller = new VADController();
    await controller.start();
    const heard: string[] = [];
    const off = controller.onSoundStart(() => heard.push("sound"));
    controller.onVoiceStart(() => heard.push("start"));
    controller.onVoiceMisfire(() => heard.push("misfire"));

    vadAt(0).options.onSpeechStart();
    vadAt(0).options.onSpeechRealStart();
    expect(heard).toEqual(["sound", "start"]);

    vadAt(0).options.onSpeechStart();
    vadAt(0).options.onVADMisfire();
    expect(heard).toEqual(["sound", "start", "sound", "misfire"]);

    off();
    vadAt(0).options.onSpeechStart();
    expect(heard).toHaveLength(4);

    // Not from a detector that has been let go of.
    controller.onSoundStart(() => heard.push("sound"));
    controller.destroy();
    vadAt(0).options.onSpeechStart();
    expect(heard).toHaveLength(4);
  });
});

describe("VADController: a microphone that goes away", () => {
  const listen = (controller: VADController) => {
    const failures: VadFailure[] = [];
    controller.onError((failure) => failures.push(failure));
    return failures;
  };

  it("opens the microphone again when the device is lost", async () => {
    const controller = new VADController();
    const failures = listen(controller);
    await controller.start();

    mic.streams[0].track.lose();
    await flush();

    expect(mic.calls).toBe(2);
    expect(openMics()).toBe(1);
    expect(controller.isActive()).toBe(true);
    expect(vadAt(0).frame()).toBe(true);
    expect(failures).toEqual([]);
  });

  it("reports it when the microphone cannot be opened again", async () => {
    const controller = new VADController();
    const failures = listen(controller);
    await controller.start();

    mic.error = domError("NotFoundError");
    mic.streams[0].track.lose();
    await flush();

    expect(failures).toEqual([
      {
        code: "audio-capture",
        message: "The microphone stopped and could not be opened again.",
      },
    ]);
    expect(controller.isActive()).toBe(false);

    // Plugged back in: a later start works.
    mic.error = null;
    await controller.start();
    expect(controller.isActive()).toBe(true);
  });

  it("says nothing when stop arrives before a reopen fails", async () => {
    const controller = new VADController();
    const failures = listen(controller);
    await controller.start();

    mic.prompt = gate();
    mic.streams[0].track.lose();
    await flush();
    controller.stop();
    mic.error = domError("NotFoundError");
    mic.prompt.open();
    await flush();

    expect(failures).toEqual([]);
    expect(openMics()).toBe(0);
    expect(controller.isActive()).toBe(false);
  });

  it("closes the microphone when a reopen outlives a destroy", async () => {
    const controller = new VADController();
    await controller.start();

    const reopening = gate();
    mic.prompt = reopening;
    mic.streams[0].track.lose();
    await flush();
    controller.destroy();

    // A new start and stop on the same controller, while the old request
    // for the microphone is still open.
    mic.prompt = null;
    await controller.start();
    controller.stop();
    await flush();
    expect(openMics()).toBe(0);

    reopening.open();
    await flush();
    expect(openMics()).toBe(0);
    expect(controller.isActive()).toBe(false);
  });

  it("gives up on a microphone that keeps going away", async () => {
    const controller = new VADController();
    const failures = listen(controller);
    await controller.start();

    for (let i = 0; i < 3; i++) {
      mic.streams.at(-1)!.track.lose();
      await flush();
      expect(controller.isActive()).toBe(true);
    }
    expect(mic.calls).toBe(4);

    mic.streams.at(-1)!.track.lose();
    await flush();
    expect(mic.calls).toBe(4);
    expect(failures).toEqual([
      { code: "audio-capture", message: "The microphone keeps going away." },
    ]);
    expect(openMics()).toBe(0);
  });

  it("does not blame the microphone when the page itself was held up", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    await controller.start();
    vadAt(0).frame();

    // Ten seconds in which neither audio nor timers ran.
    vi.setSystemTime(Date.now() + 10000);
    await vi.advanceTimersByTimeAsync(4100);

    expect(mic.calls).toBe(1);
    controller.stop();
  });

  it("reopens a microphone that silently stopped sending audio", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    const failures = listen(controller);
    await controller.start();

    // Audio flows: nothing happens.
    for (let i = 0; i < 10; i++) {
      vadAt(0).frame();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(mic.calls).toBe(1);

    // Audio stops.
    await vi.advanceTimersByTimeAsync(8000);
    expect(mic.calls).toBe(2);
    expect(controller.isActive()).toBe(true);

    // It comes back: no error, and the count of tries starts again.
    for (let i = 0; i < 10; i++) {
      vadAt(0).frame();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(mic.calls).toBe(2);
    expect(failures).toEqual([]);
    controller.stop();
  });

  it("counts its tries afresh each time audio has come back", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    const failures = listen(controller);
    await controller.start();

    for (let stall = 1; stall <= 3; stall++) {
      await vi.advanceTimersByTimeAsync(8000);
      expect(mic.calls).toBe(1 + stall);
      for (let i = 0; i < 6; i++) {
        vadAt(0).frame();
        await vi.advanceTimersByTimeAsync(1000);
      }
    }
    expect(failures).toEqual([]);
    expect(controller.isActive()).toBe(true);
    controller.stop();
  });

  it("gives up and reports it when no audio ever comes back", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    const failures = listen(controller);
    await controller.start();

    await vi.advanceTimersByTimeAsync(30000);

    expect(mic.calls).toBe(3); // the first start and two tries
    expect(failures).toEqual([
      { code: "audio-capture", message: "No audio is arriving from the microphone." },
    ]);
    expect(controller.isActive()).toBe(false);
    expect(openMics()).toBe(0);

    // The next start does not inherit whatever broke.
    await controller.start();
    expect(mocks.control.instances).toHaveLength(2);
    expect(controller.isActive()).toBe(true);
    controller.stop();
  });

  it("does not judge a hidden page", async () => {
    vi.useFakeTimers();
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    const controller = new VADController();
    const failures = listen(controller);
    await controller.start();

    await vi.advanceTimersByTimeAsync(60000);
    expect(mic.calls).toBe(1);
    expect(failures).toEqual([]);

    // Back in view with audio flowing: still nothing to do.
    visibility.mockReturnValue("visible");
    for (let i = 0; i < 5; i++) {
      vadAt(0).frame();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(mic.calls).toBe(1);
    controller.stop();
  });

  it("stops checking once it is stopped", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    const failures = listen(controller);
    await controller.start();
    controller.stop();

    await vi.advanceTimersByTimeAsync(30000);
    expect(mic.calls).toBe(1);
    expect(failures).toEqual([]);
  });
});

describe("VADController: audio context", () => {
  class FakeAudioContext extends EventTarget {
    static instances: FakeAudioContext[] = [];
    state: "running" | "suspended" | "closed" = "running";
    resumeCalls = 0;
    constructor() {
      super();
      FakeAudioContext.instances.push(this);
    }
    async resume() {
      this.resumeCalls += 1;
      this.state = "running";
    }
    async close() {
      this.state = "closed";
    }
    suspend() {
      this.state = "suspended";
    }
  }

  beforeEach(() => {
    FakeAudioContext.instances.length = 0;
    vi.stubGlobal("AudioContext", FakeAudioContext);
  });

  it("hands vad-web a context and closes it with the detector", async () => {
    const controller = new VADController();
    await controller.start();
    const context = FakeAudioContext.instances[0];
    expect(vadAt(0).options.audioContext).toBe(context);

    controller.stop();
    await controller.start();
    expect(FakeAudioContext.instances).toHaveLength(1);

    controller.destroy();
    await flush();
    expect(context.state).toBe("closed");
  });

  it("wakes a suspended context instead of reopening the microphone", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    await controller.start();
    const context = FakeAudioContext.instances[0];

    context.suspend();
    await vi.advanceTimersByTimeAsync(8000);

    expect(context.resumeCalls).toBe(1);
    expect(mic.calls).toBe(1);
    controller.stop();
  });

  it("wakes the context as soon as the browser suspends it", async () => {
    const controller = new VADController();
    await controller.start();
    const context = FakeAudioContext.instances[0];

    context.suspend();
    context.dispatchEvent(new Event("statechange"));

    expect(context.resumeCalls).toBe(1);
    controller.stop();
  });
});

describe("VADController: how loud the microphone is", () => {
  /** One 32 ms frame at a steady level. */
  const frameAt = (level: number) => new Float32Array(512).fill(level);

  it("says nothing, not silence, when no frames have arrived", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    expect(controller.getInputLevel()).toBeNull();
    await controller.start();
    expect(controller.getInputLevel()).toBeNull();
    vadAt(0).frame(frameAt(0.2));
    expect(controller.getInputLevel()).toBeCloseTo(0.2, 5);
    // The microphone stalls: the old level is not reported for ever.
    vi.advanceTimersByTime(300);
    expect(controller.getInputLevel()).toBeNull();
    controller.destroy();
  });

  it("reports the level of the frames in the window asked for", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    await controller.start();
    vadAt(0).frame(frameAt(0.5));
    vi.advanceTimersByTime(200);
    vadAt(0).frame(frameAt(0.1));
    vadAt(0).frame(frameAt(0.1));
    expect(controller.getInputLevel(100)).toBeCloseTo(0.1, 5);
    expect(controller.getInputLevel(500)!).toBeGreaterThan(0.25);
    controller.destroy();
  });

  it("counts the speech heard since a moment, frame by frame", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    await controller.start();
    for (let i = 0; i < 5; i++) {
      vadAt(0).frame(frameAt(0.1), 0.9);
      vi.advanceTimersByTime(32);
    }
    const mark = Date.now();
    vadAt(0).frame(frameAt(0.1), 0.1); // not speech
    vi.advanceTimersByTime(32);
    for (let i = 0; i < 3; i++) {
      vadAt(0).frame(frameAt(0.1), 0.9);
      vi.advanceTimersByTime(32);
    }
    expect(controller.getSpeechMsSince(mark)).toBe(96);
    expect(controller.getSpeechMsSince(mark - 1000)).toBe(256);
    expect(controller.getSpeechMsSince(Date.now() + 1)).toBe(0);
    controller.destroy();
  });
});

describe("VADController: short sounds", () => {
  const frameAt = (level: number) => new Float32Array(512).fill(level);
  /** `count` frames, 32 ms apart. */
  const feed = (count: number, speech: boolean, level = 0.1) => {
    for (let i = 0; i < count; i++) {
      vadAt(0).frame(frameAt(level), speech ? 0.9 : 0.05);
      vi.advanceTimersByTime(32);
    }
  };

  it("keeps no sound until somebody asks for it", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    await controller.start();
    feed(20, true);
    // The first call starts the keeping: nothing from before it.
    expect(controller.getRecentSound().length).toBe(0);
    feed(3, false);
    expect(controller.getRecentSound().length).toBe(3 * 512);
    controller.destroy();
  });

  it("reports a short sound with its audio, and whether the detector had called it speech", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    const heard: Array<{ soundMs: number; confirmed: boolean; samples: number }> = [];
    controller.onShortSound((s) => heard.push({ soundMs: s.soundMs, confirmed: s.confirmed, samples: s.audio.length }));
    await controller.start();
    feed(20, false);
    feed(6, true);
    feed(8, false);
    expect(heard).toEqual([{ soundMs: 192, confirmed: false, samples: 4800 + 14 * 512 }]);

    // The detector calls the next one speech while it is still going on.
    feed(10, false);
    feed(8, true);
    vadAt(0).options.onSpeechRealStart();
    feed(8, true);
    feed(8, false);
    expect(heard[1]).toMatchObject({ soundMs: 512, confirmed: true });

    // And that does not carry over to the sound after it.
    feed(10, false);
    feed(6, true);
    feed(8, false);
    expect(heard[2]).toMatchObject({ confirmed: false });
    controller.destroy();
  });

  it("forgets the kept sound on stop, and an open sound with it", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    const heard: number[] = [];
    controller.onShortSound((s) => heard.push(s.audio.length));
    await controller.start();
    feed(20, false);
    feed(6, true);
    controller.stop();
    await flush();
    expect(controller.getRecentSound().length).toBe(0);
    await controller.start();
    feed(8, false);
    expect(heard).toEqual([]);
    expect(controller.getRecentSound().length).toBe(8 * 512);
    controller.destroy();
  });

  it("forgets on request while the microphone stays open", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    const heard: number[] = [];
    controller.onShortSound((s) => heard.push(s.audio.length));
    await controller.start();
    feed(20, false);
    feed(6, true);
    controller.forgetRecentSound();
    feed(8, false);
    expect(heard).toEqual([]);
    feed(6, true);
    feed(8, false);
    // 8 quiet frames since the forgetting are all the lead-in there is.
    expect(heard).toEqual([22 * 512]);
    controller.destroy();
  });

  it("reports nothing after the listener has left or the controller is destroyed", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    const heard: number[] = [];
    const leave = controller.onShortSound((s) => heard.push(s.soundMs));
    await controller.start();
    feed(6, true);
    leave();
    feed(8, false);
    expect(heard).toEqual([]);
    controller.onShortSound((s) => heard.push(s.soundMs));
    feed(6, true);
    const vad = vadAt(0);
    controller.destroy();
    for (let i = 0; i < 8; i++) vad.options.onFrameProcessed({ isSpeech: 0.05 }, frameAt(0.1));
    expect(heard).toEqual([]);
  });

  it("goes on reporting when a listener throws", async () => {
    vi.useFakeTimers();
    const controller = new VADController();
    const heard: number[] = [];
    controller.onShortSound(() => {
      throw new Error("listener broke");
    });
    controller.onShortSound((s) => heard.push(s.soundMs));
    await controller.start();
    feed(6, true);
    feed(8, false);
    feed(6, true);
    feed(8, false);
    expect(heard).toEqual([192, 192]);
    controller.destroy();
  });
});
