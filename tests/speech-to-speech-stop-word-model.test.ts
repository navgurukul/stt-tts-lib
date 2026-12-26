import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeSpeechRecognition,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";

vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));
vi.mock("@ricky0123/vad-web", () => ({
  getDefaultRealTimeVADOptions: () => ({}),
  MicVAD: { new: vi.fn() },
}));
vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} } }));
// The real package must never be loaded by a test.
vi.mock("vosk-browser", () => {
  throw new Error("vosk-browser was imported");
});

import { createSpeechToSpeechControls } from "../src/consumer/speech-to-speech";
import { speechRuntime } from "../src/consumer/runtime";
import { internalSpeechState } from "../src/internal/speech-state";
import type { VADController, VadShortSound } from "../src/stt/vad-controller";
import type { StopWordModel } from "../src/stt/stop-word-model";
import type {
  SpeechToSpeechInitConfig,
  StopWordModelConfig,
  StopWordModelEvent,
} from "../src/consumer/types";

type Clip = { id: string; kind?: "filler" };

/** Lets promise callbacks run. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function fakePlayer() {
  let onPlaying: ((playing: boolean) => void) | null = null;
  const player = {
    queue: [] as Clip[],
    current: null as Clip | null,
    calls: [] as string[],
    /** What the assistant has said in the last few seconds. */
    said: [] as string[],
    isPlaying: () => player.current !== null,
    getQueueSize: () => player.queue.length,
    getAgentQueueSize: () =>
      player.queue.filter((clip) => clip.kind !== "filler").length,
    getRecentlySpokenText: () => player.said,
    setPlayingChangeCallback: (cb: (playing: boolean) => void) => {
      onPlaying = cb;
    },
    enqueue: (audio: Float32Array) => {
      player.queue.push({ id: `a${audio[0]}` });
    },
    pauseKeepingPosition: () => {
      player.calls.push("pause");
      if (player.current) player.queue.unshift(player.current);
      player.current = null;
      onPlaying?.(false);
    },
    discardAgentAudio: (queuedBefore = 0) => {
      player.calls.push("discard");
      player.current = null;
      player.queue = player.queue.filter(
        (clip, index) => index >= queuedBefore && clip.kind === "filler",
      );
    },
    discardFillers: () => {},
    stopAndClear: () => {
      player.current = null;
      player.queue = [];
      onPlaying?.(false);
    },
    stop: () => {},
    resume: () => {},
    play: () => {
      player.current = player.queue.shift() ?? null;
      onPlaying?.(player.current !== null);
      FakeSpeechRecognition.settle();
    },
    ids: () => player.queue.map((clip) => clip.id),
  };
  return player;
}

function fakeVad(withShortSounds = true) {
  const listeners = {
    start: new Set<() => void>(),
    stop: new Set<() => void>(),
    misfire: new Set<() => void>(),
    short: new Set<(sound: VadShortSound) => void>(),
  };
  const vad: Record<string, unknown> = {
    prepare: async () => {},
    start: async () => {},
    stop: () => {},
    destroy: () => {},
    isActive: () => true,
    onVoiceStart: (fn: () => void) => (listeners.start.add(fn), () => {}),
    onVoiceStop: (fn: () => void) => (listeners.stop.add(fn), () => {}),
    onVoiceMisfire: (fn: () => void) => (listeners.misfire.add(fn), () => {}),
    onError: () => () => {},
  };
  if (withShortSounds) {
    vad.onShortSound = (fn: (sound: VadShortSound) => void) => {
      listeners.short.add(fn);
      return () => listeners.short.delete(fn);
    };
  }
  return {
    vad: vad as unknown as VADController,
    listeners,
    voiceStart: () => listeners.start.forEach((fn) => fn()),
    voiceStop: () => {
      listeners.stop.forEach((fn) => fn());
      FakeSpeechRecognition.settle();
    },
    misfire: () => {
      listeners.misfire.forEach((fn) => fn());
      FakeSpeechRecognition.settle();
    },
    /** A short sound has just ended (or ended `agoMs` ago), after `quietBeforeMs` of quiet (null: not known). */
    shortSound: (agoMs = 0, quietBeforeMs: number | null = null) => {
      const endedAt = Date.now() - agoMs;
      const sound: VadShortSound = {
        audio: new Float32Array(8000),
        soundMs: 420,
        speechMs: 320,
        startedAt: endedAt - 700,
        endedAt,
        quietBeforeMs,
        confirmed: true,
      };
      listeners.short.forEach((fn) => fn(sound));
      return sound;
    },
  };
}

/** A model the test answers for. */
function fakeModel() {
  const waiting: Array<{
    audio: Float32Array;
    resolve: (words: string[]) => void;
    reject: (error: Error) => void;
  }> = [];
  let loaded!: () => void;
  let loadFailed!: (error: Error) => void;
  const loading = new Promise<void>((resolve, reject) => {
    loaded = resolve;
    loadFailed = reject;
  });
  const state = { loads: 0, destroyed: 0, checks: 0 };
  const model: StopWordModel = {
    load: () => {
      state.loads += 1;
      return loading;
    },
    check: (audio) => {
      state.checks += 1;
      return new Promise((resolve, reject) => waiting.push({ audio, resolve, reject }));
    },
    destroy: () => {
      state.destroyed += 1;
    },
  };
  return {
    model,
    state,
    ready: async () => {
      loaded();
      await settle();
    },
    failToLoad: async (message: string) => {
      loadFailed(new Error(message));
      await settle();
    },
    /** The model's answer for the sound it is checking. */
    hears: async (...words: string[]) => {
      waiting.shift()!.resolve(words);
      await settle();
    },
    fails: async (message: string) => {
      waiting.shift()!.reject(new Error(message));
      await settle();
    },
  };
}

async function setup(
  options: {
    stopWordModel?: Partial<StopWordModelConfig> | false;
    config?: Partial<SpeechToSpeechInitConfig>;
    ready?: boolean;
    shortSounds?: boolean;
    onStopWordModel?: (event: StopWordModelEvent) => void;
  } = {},
) {
  const player = fakePlayer();
  const mic = fakeVad(options.shortSounds !== false);
  const model = fakeModel();
  const config = options.config ?? {};
  speechRuntime.stsInit = {
    tts: {},
    stopWordModel:
      options.stopWordModel === false
        ? undefined
        : { modelUrl: "/model.tar.gz", model: model.model, ...options.stopWordModel },
    ...config,
    stt: { mode: "vad", listenAhead, ...config.stt },
  } as SpeechToSpeechInitConfig;
  speechRuntime.stt = null;
  speechRuntime.vad = mic.vad;
  const events: string[] = [];
  const logs: string[] = [];
  const reports: StopWordModelEvent[] = [];
  const controls = createSpeechToSpeechControls(
    {
      onFinalTranscript: (text) => events.push(`final:${text}`),
      onBargeIn: () => events.push("bargeIn"),
      onLog: (message) => logs.push(message),
      onStopWordModel:
        options.onStopWordModel ?? ((event) => reports.push(event)),
    },
    { player: player as any },
  );
  await controls.startConversation();
  await controls.startTranscription();
  if (options.ready !== false) await model.ready();

  const assistantSpeaks = (count: number) => {
    for (let i = 1; i <= count; i++) {
      controls.enqueueAudioIntoPlayer(new Float32Array([i]));
    }
    player.play();
  };
  const hears = (text: string) => {
    const recognition = FakeSpeechRecognition.last;
    recognition.emitStart();
    recognition.emitResults([{ text, final: false }]);
  };
  /** The detector's speech is over; the browser closes the stopped session. */
  const voiceStops = () => {
    mic.voiceStop();
    FakeSpeechRecognition.instances.forEach((r) => r.open && r.emitEnd());
  };
  const heard = () =>
    reports.filter(
      (event): event is Extract<StopWordModelEvent, { type: "heard" }> =>
        event.type === "heard",
    );
  const states = () =>
    reports.flatMap((event) => (event.type === "state" ? [event.state] : []));
  return {
    controls, player, mic, model, events, logs, reports,
    assistantSpeaks, hears, voiceStops, heard, states,
  };
}

beforeEach(() => {
  installFakeSpeechRecognition();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  // A recogniser left listening would reopen its session, and set timers, after the test.
  speechRuntime.stt?.destroy();
  speechRuntime.tts = null;
  speechRuntime.ttsReady = false;
  speechRuntime.stsInit = null;
  speechRuntime.vad = null;
  speechRuntime.stt = null;
  internalSpeechState.setSpeaking(false);
});

let listenAhead: boolean | "always" = false;

describe.each([
  ["opened on speech", false],
  ["listening ahead", true],
  ["listening always", "always"],
] as const)("stop-word model, recogniser %s", (_name, ahead) => {
  beforeEach(() => {
    listenAhead = ahead;
  });

  describe("the reply is paused for a sound and the model hears a stop word", () => {
    it("stops the reply at once, without the recogniser", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      expect(t.player.calls).toEqual(["pause"]);

      t.mic.shortSound();
      await t.model.hears("stop");

      expect(t.events).toEqual(["bargeIn"]);
      expect(t.player.ids()).toEqual([]);
      expect(t.heard()).toMatchObject([
        { words: ["stop"], stopWord: "stop", acted: true, soundMs: 420 },
      ]);
    });

    it("gives the word as the turn's text when the recogniser wrote nothing", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("wait");

      t.voiceStops();

      expect(t.events).toEqual(["bargeIn", "final:wait"]);
      expect(internalSpeechState.isSpeaking()).toBe(false);
    });

    it("keeps the turn open: what the recogniser writes is the turn's text", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");

      t.hears("stop tell me about the weather");
      t.voiceStops();

      expect(t.events).toEqual(["bargeIn", "final:stop tell me about the weather"]);
    });

    it("says so once: the detector's ruling does not announce it again", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("no", "no");
      t.hears("no no");
      t.voiceStops();

      expect(t.events.filter((event) => event === "bargeIn")).toHaveLength(1);
      expect(t.events[t.events.length - 1]).toBe("final:no no");
    });

    it("does not play what is synthesised after the stop", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      const epoch = speechRuntime.bargeEpoch;
      await t.model.hears("stop");

      expect(speechRuntime.bargeEpoch).toBe(epoch + 1);
    });

    it("does not play what the app queues for the old reply after the stop", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");
      // The app's reply was still arriving when the model stopped it.
      t.controls.enqueueAudioIntoPlayer(new Float32Array([3]));

      t.voiceStops();

      expect(t.player.ids()).toEqual([]);
      expect(t.events).toEqual(["bargeIn", "final:stop"]);
    });

    it("gives the word as the text also when the detector calls the sound too short", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");

      t.mic.misfire();

      expect(t.events).toEqual(["bargeIn", "final:stop"]);
      expect(internalSpeechState.isSpeaking()).toBe(false);
    });

    it("does not carry the word into a later turn", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");
      t.voiceStops();
      expect(t.events).toEqual(["bargeIn", "final:stop"]);

      // A noise with no words, later, while nothing is playing.
      t.mic.voiceStart();
      t.voiceStops();

      expect(t.events).toEqual(["bargeIn", "final:stop"]);
    });
  });

  describe("a turn that the model stopped the reply for, and that never ended", () => {
    it("does not give its word to the next turn", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");
      // The app pauses the microphone before the detector has ended the turn.
      t.controls.pauseMicrophone();
      await t.controls.resumeMicrophone();
      FakeSpeechRecognition.settle();

      // Later: a noise with no words.
      t.mic.voiceStart();
      t.voiceStops();

      expect(t.events).toEqual(["bargeIn"]);
    });
  });

  describe("everything else is only reported", () => {
    it("leaves a sound that is another word to the detector and the recogniser", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("okay");

      expect(t.events).toEqual([]);
      expect(t.heard()).toMatchObject([{ words: ["okay"], stopWord: null, acted: false }]);
      t.hears("okay");
      t.voiceStops();
      // One ordinary word: the reply carries on, as without the model.
      expect(t.events).toEqual([]);
      expect(t.player.ids()).toEqual(["a1", "a2"]);
    });

    it("does not take a stop word with another word next to it", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop", "[unk]");

      expect(t.events).toEqual([]);
      expect(t.heard()[0]).toMatchObject({ stopWord: null, acted: false });
    });

    it("does nothing when the detector has not paused the reply", async () => {
      const t = await setup();
      t.assistantSpeaks(2);

      t.mic.shortSound();
      await t.model.hears("stop");

      expect(t.events).toEqual([]);
      expect(t.player.isPlaying()).toBe(true);
      expect(t.heard()).toMatchObject([{ stopWord: "stop", acted: false }]);
      expect(t.heard()[0].why).toMatch(/had not paused the reply/);
    });

    it("does nothing when no reply is in progress", async () => {
      const t = await setup();

      t.mic.shortSound();
      await t.model.hears("stop");

      expect(t.events).toEqual([]);
      expect(t.heard()[0]).toMatchObject({ stopWord: "stop", acted: false, why: "no reply was in progress" });
    });

    it("does nothing once the detector has ruled and the reply has resumed", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      // The detector rules before the model answers: no words, a false alarm.
      t.voiceStops();
      await t.model.hears("stop");

      expect(t.events).toEqual([]);
      expect(t.player.ids()).toEqual(["a1", "a2"]);
      expect(t.heard()[0].acted).toBe(false);
    });

    it("does nothing when the reply is paused for a later sound", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      // The sound the model is given ended before the detector paused the reply.
      t.mic.shortSound(1000);
      t.mic.voiceStart();
      await t.model.hears("stop");

      expect(t.events).toEqual([]);
      expect(t.heard()[0]).toMatchObject({ acted: false, why: "the reply is paused for a later sound" });
    });

    it("does nothing for a stop word the assistant has just said itself", async () => {
      const t = await setup();
      t.player.said = ["Please stop me if this is too fast."];
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");

      expect(t.events).toEqual([]);
      expect(t.heard()[0].acted).toBe(false);
      expect(t.heard()[0].why).toMatch(/the assistant said it/);
    });

    it("listening only: reports the word and never stops the reply", async () => {
      const t = await setup({ stopWordModel: { act: false } });
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");

      expect(t.events).toEqual([]);
      expect(t.heard()).toMatchObject([{ stopWord: "stop", acted: false }]);
      expect(t.heard()[0].why).toMatch(/^listening only: .*would have been stopped/);
      t.voiceStops();
      expect(t.player.ids()).toEqual(["a1", "a2"]);
    });

    it("listening only: says so only where it would have stopped the reply", async () => {
      const t = await setup({ stopWordModel: { act: false } });

      // No reply in progress: the same reason as with the model on.
      t.mic.shortSound();
      await t.model.hears("stop");

      expect(t.heard()[0].why).toBe("no reply was in progress");
    });

    it("does nothing while the microphone is paused", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.controls.pauseMicrophone();

      t.mic.shortSound();

      expect(t.model.state.checks).toBe(0);
    });
  });

  describe("a stop word in a quiet moment (`quietMoment`)", () => {
    /** The browser closes whatever recogniser session the library has stopped. */
    const recogniserCloses = () => {
      FakeSpeechRecognition.settle();
      FakeSpeechRecognition.instances.forEach((r) => r.open && r.emitEnd());
    };

    it("is off unless asked for: the word is only reported", async () => {
      const t = await setup();
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");
      t.voiceStops();

      expect(t.events).toEqual([]);
      expect(t.heard()).toMatchObject([{ stopWord: "stop", acted: false, asTurn: false }]);
      expect(t.heard()[0].why).toBe("no reply was in progress");
    });

    it("is the turn's text when the recogniser writes nothing for the turn", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");
      expect(t.events).toEqual([]);

      t.voiceStops();

      expect(t.events).toEqual(["final:stop"]);
      expect(t.heard()).toMatchObject([{ stopWord: "stop", acted: false, asTurn: true }]);
      expect(t.heard()[0].why).toMatch(/it is the user's turn, unless the recogniser has words/);
    });

    it("is not taken when other sound ended just before it: a piece of running talk", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.mic.voiceStart();
      t.mic.shortSound(0, 420);
      await t.model.hears("no");
      t.voiceStops();
      recogniserCloses();

      expect(t.events).toEqual([]);
      expect(t.heard()).toMatchObject([{ stopWord: "no", acted: false, asTurn: false, quietBeforeMs: 420 }]);
      expect(t.heard()[0].why).toMatch(/other sound ended 420 ms before it/);
    });

    it("is taken after a pause, and when the length of the quiet is not known", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.mic.voiceStart();
      t.mic.shortSound(0, 700);
      await t.model.hears("no");
      t.voiceStops();
      expect(t.events).toEqual(["final:no"]);
      expect(t.heard()).toMatchObject([{ stopWord: "no", asTurn: true, quietBeforeMs: 700 }]);
    });

    it("gives way to the recogniser's words, and the app gets one turn", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.mic.voiceStart();
      t.hears("no thank you");
      t.mic.shortSound();
      await t.model.hears("no");

      t.voiceStops();

      expect(t.events).toEqual(["final:no thank you"]);
    });

    it("opens a turn for a sound the detector called too short", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.mic.misfire();
      t.mic.shortSound();
      await t.model.hears("no");
      recogniserCloses();

      expect(t.events).toEqual(["final:no"]);
      expect(t.heard()).toMatchObject([{ stopWord: "no", asTurn: true }]);
    });

    it("opens a turn when the detector's own turn has already ended with nothing", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.mic.voiceStart();
      t.voiceStops();
      expect(t.events).toEqual([]);

      t.mic.shortSound();
      await t.model.hears("wait");
      recogniserCloses();

      expect(t.events).toEqual(["final:wait"]);
    });

    it("does nothing when the app already has the turn's text", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.mic.voiceStart();
      t.hears("stop");
      t.voiceStops();
      expect(t.events).toEqual(["final:stop"]);

      t.mic.shortSound();
      await t.model.hears("stop");
      recogniserCloses();

      expect(t.events).toEqual(["final:stop"]);
      expect(t.heard()[0]).toMatchObject({ asTurn: false });
      expect(t.heard()[0].why).toMatch(/the app has had a turn's text since the sound began/);
    });

    it("does not take a word the assistant has just said itself", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.player.said = ["You can always say no."];
      t.mic.misfire();
      t.mic.shortSound();
      await t.model.hears("no");
      recogniserCloses();

      expect(t.events).toEqual([]);
      expect(t.heard()[0]).toMatchObject({ asTurn: false });
      expect(t.heard()[0].why).toMatch(/the assistant said it/);
    });

    it("listening only: says where it would have taken the turn, and takes none", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true, act: false } });
      t.mic.misfire();
      t.mic.shortSound();
      await t.model.hears("stop");
      recogniserCloses();

      expect(t.events).toEqual([]);
      expect(t.heard()[0]).toMatchObject({ asTurn: false });
      expect(t.heard()[0].why).toMatch(/^listening only: .*taken as the user's turn/);
    });

    it("leaves any other word alone", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.mic.misfire();
      t.mic.shortSound();
      await t.model.hears("yes");
      recogniserCloses();

      expect(t.events).toEqual([]);
    });

    it("still stops a reply the detector has paused, as without it", async () => {
      const t = await setup({ stopWordModel: { quietMoment: true } });
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");

      expect(t.events).toEqual(["bargeIn"]);
      expect(t.heard()[0]).toMatchObject({ acted: true, asTurn: false });
    });
  });

  describe("loading", () => {
    it("starts loading with the conversation, and says when it is ready", async () => {
      const t = await setup({ ready: false });

      expect(t.model.state.loads).toBe(1);
      expect(t.states()).toEqual(["loading"]);
      await t.model.ready();

      expect(t.states()).toEqual(["loading", "ready"]);
      expect(t.logs.some((line) => line.startsWith("[Stop-word model] Ready"))).toBe(true);
    });

    it("checks nothing until it is ready", async () => {
      const t = await setup({ ready: false });
      t.assistantSpeaks(2);
      t.mic.voiceStart();

      t.mic.shortSound();

      expect(t.model.state.checks).toBe(0);
    });

    it("does not load again for a second conversation", async () => {
      const t = await setup();

      t.controls.stopConversation();
      await t.controls.startConversation();

      expect(t.model.state.loads).toBe(1);
      expect(t.model.state.destroyed).toBe(0);
    });

    it("carries on without it when it cannot be loaded", async () => {
      const t = await setup({ ready: false });
      await t.model.failToLoad("404");

      expect(t.states()).toEqual(["loading", "failed"]);
      expect(t.reports[1]).toMatchObject({ message: "404" });
      // A model of the app's own is asked again later, so it is not destroyed.
      expect(t.model.state.destroyed).toBe(0);
      // The conversation works as it does without the model.
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      t.hears("wait I have a question");
      t.voiceStops();
      expect(t.events).toEqual(["bargeIn", "final:wait I have a question"]);
    });

    it("tries again at the next conversation after a failure", async () => {
      const t = await setup({ ready: false });
      await t.model.failToLoad("offline");

      await t.controls.startConversation();

      expect(t.model.state.loads).toBe(2);
    });

    it("fails, and says why, when no address is given", async () => {
      const t = await setup({ stopWordModel: { modelUrl: "  ", model: undefined } });

      expect(t.states()).toEqual(["failed"]);
      expect(t.reports[0]).toMatchObject({ message: expect.stringMatching(/modelUrl/) });
    });

    it("frees the model when the conversation is destroyed", async () => {
      const t = await setup();

      t.controls.destroy();

      expect(t.model.state.destroyed).toBe(1);
    });

    it("ignores an answer that comes after it was destroyed", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();

      t.controls.destroy();
      await t.model.hears("stop");

      expect(t.events).toEqual([]);
      expect(t.heard()).toEqual([]);
    });

    it("ignores a model that becomes ready after it was destroyed", async () => {
      const t = await setup({ ready: false });

      t.controls.destroy();
      await t.model.ready();

      expect(t.states()).toEqual(["loading"]);
    });
  });

  describe("one sound at a time", () => {
    it("does not check a sound that ends while another is being checked", async () => {
      const t = await setup();
      t.assistantSpeaks(2);

      t.mic.shortSound();
      t.mic.shortSound();

      expect(t.model.state.checks).toBe(1);
      await t.model.hears("okay");
      t.mic.shortSound();
      expect(t.model.state.checks).toBe(2);
    });

    it("goes on after a check that failed", async () => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.fails("no answer");
      expect(t.events).toEqual([]);

      t.mic.shortSound();
      await t.model.hears("stop");

      expect(t.events).toEqual(["bargeIn"]);
    });

    it("is not stopped by an app whose handler throws", async () => {
      const t = await setup({
        onStopWordModel: () => {
          throw new Error("app bug");
        },
      });
      t.assistantSpeaks(2);
      t.mic.voiceStart();
      t.mic.shortSound();
      await t.model.hears("stop");

      expect(t.events).toEqual(["bargeIn"]);
      expect(t.logs.some((line) => line.includes("onStopWordModel failed: app bug"))).toBe(true);
    });
  });
});

describe("where the stop-word model cannot be used", () => {
  beforeEach(() => {
    listenAhead = false;
  });

  it("is off unless the app turns it on: nothing listens for short sounds", async () => {
    const t = await setup({ stopWordModel: false });

    expect(t.mic.listeners.short.size).toBe(0);
    expect(t.model.state.loads).toBe(0);
    expect(t.reports).toEqual([]);
    expect(t.logs.some((line) => line.includes("[Stop-word model]"))).toBe(false);
  });

  it("is not loaded when interruptions are off", async () => {
    const t = await setup({ config: { bargeIn: false } });

    expect(t.model.state.loads).toBe(0);
    expect(t.logs.some((line) => line.includes("[Stop-word model] Not used"))).toBe(true);
  });

  it("says so when the voice detector reports no short sounds", async () => {
    const t = await setup({ shortSounds: false });

    expect(t.logs.some((line) => line.includes("does not report short sounds"))).toBe(true);
  });

  it("with smart barge-in off, the reply has already stopped: the word is only reported", async () => {
    const t = await setup({ config: { smartBargeIn: false } });
    t.assistantSpeaks(2);
    t.mic.voiceStart();
    expect(t.events).toEqual(["bargeIn"]);

    t.mic.shortSound();
    await t.model.hears("stop");

    expect(t.events).toEqual(["bargeIn"]);
    expect(t.heard()[0].acted).toBe(false);
  });
});
