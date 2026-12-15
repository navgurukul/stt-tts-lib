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

import {
  conversationVadOptions,
  createSpeechToSpeechControls,
} from "../src/consumer/speech-to-speech";
import { speechRuntime } from "../src/consumer/runtime";
import { internalSpeechState } from "../src/internal/speech-state";
import { STTLogic } from "../src/stt/stt-logic";
import type { VADController } from "../src/stt/vad-controller";
import type { SpeechToSpeechInitConfig } from "../src/consumer/types";

type Clip = { id: string; kind?: "filler" };

/** The shared player as the conversation layer uses it: a queue of clips. */
function fakePlayer() {
  let onPlaying: ((playing: boolean) => void) | null = null;
  const player = {
    queue: [] as Clip[],
    current: null as Clip | null,
    calls: [] as string[],
    isPlaying: () => player.current !== null,
    getQueueSize: () => player.queue.length,
    getAgentQueueSize: () =>
      player.queue.filter((clip) => clip.kind !== "filler").length,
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
    discardQueuedBefore: (count: number) => {
      player.calls.push("discard");
      player.current = null;
      player.queue = player.queue.slice(count);
    },
    discardAgentAudio: (queuedBefore = 0) => {
      player.calls.push("discard");
      player.current = null;
      player.queue = player.queue.filter(
        (clip, index) => index >= queuedBefore && clip.kind === "filler",
      );
    },
    stopAndClear: () => {
      player.calls.push("clear");
      player.current = null;
      player.queue = [];
      onPlaying?.(false);
    },
    stop: () => {},
    resume: () => {},
    /** The assistant starts saying the first queued clip. */
    play: () => {
      player.current = player.queue.shift() ?? null;
      onPlaying?.(player.current !== null);
    },
    /** A filler arrives from the filler manager. */
    filler: (id: string) => player.queue.push({ id, kind: "filler" }),
    ids: () => player.queue.map((clip) => clip.id),
  };
  return player;
}

function fakeVad() {
  const listeners = {
    start: new Set<() => void>(),
    stop: new Set<() => void>(),
  };
  const vad = {
    prepare: async () => {},
    start: async () => {},
    stop: () => {},
    destroy: () => {},
    isActive: () => true,
    onVoiceStart: (fn: () => void) => (listeners.start.add(fn), () => {}),
    onVoiceStop: (fn: () => void) => (listeners.stop.add(fn), () => {}),
    onVoiceMisfire: () => () => {},
    onError: () => () => {},
  };
  return {
    vad: vad as unknown as VADController,
    voiceStart: () => listeners.start.forEach((fn) => fn()),
    voiceStop: () => listeners.stop.forEach((fn) => fn()),
  };
}

async function setup(config: Partial<SpeechToSpeechInitConfig> = {}) {
  const player = fakePlayer();
  const mic = fakeVad();
  speechRuntime.stsInit = {
    stt: { mode: "vad" },
    tts: {},
    ...config,
  } as SpeechToSpeechInitConfig;
  speechRuntime.vad = mic.vad;
  const finals: string[] = [];
  const events: string[] = [];
  const controls = createSpeechToSpeechControls(
    {
      onFinalTranscript: (text) => {
        finals.push(text);
        events.push(`final:${text}`);
      },
      onBargeIn: () => events.push("bargeIn"),
    },
    { player: player as any },
  );
  await controls.startConversation();
  await controls.startTranscription();

  /** The assistant is replying: clips queued, the first one sounding. */
  const assistantSpeaks = (count: number) => {
    for (let i = 1; i <= count; i++) {
      controls.enqueueAudioIntoPlayer(new Float32Array([i]));
    }
    player.play();
  };
  /** The recogniser hears these words in the session that is open. */
  const hears = (text: string) => {
    const recognition = FakeSpeechRecognition.last;
    recognition.emitStart();
    recognition.emitResults([{ text, final: false }]);
  };
  /** The user says something: VAD start, words, VAD end. */
  const userSays = (text: string) => {
    mic.voiceStart();
    if (text) hears(text);
    mic.voiceStop();
    // Let the browser close the session, so that the next one can open.
    FakeSpeechRecognition.instances.forEach((r) => r.open && r.emitEnd());
  };
  return { controls, player, mic, finals, events, assistantSpeaks, hears, userSays };
}

beforeEach(() => {
  installFakeSpeechRecognition();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  speechRuntime.stsInit = null;
  speechRuntime.vad = null;
  speechRuntime.stt = null;
  internalSpeechState.setSpeaking(false);
});

describe("interrupting the assistant", () => {
  it("pauses the assistant as soon as the user speaks over it", async () => {
    const t = await setup();
    t.assistantSpeaks(2);

    t.mic.voiceStart();

    expect(t.player.calls).toEqual(["pause"]);
    expect(t.player.isPlaying()).toBe(false);
    expect(FakeSpeechRecognition.last.open).toBe(true);
    expect(internalSpeechState.isSpeaking()).toBe(true);
  });

  it("takes two or more words as an interruption", async () => {
    const t = await setup();
    t.assistantSpeaks(2);

    t.userSays("wait I have a question");

    expect(t.events).toEqual(["bargeIn", "final:wait I have a question"]);
    expect(t.player.ids()).toEqual([]);
  });

  it("does not play the rest of the old reply that arrived during the interruption", async () => {
    const t = await setup();
    t.assistantSpeaks(2);

    t.mic.voiceStart();
    // The reply is still being synthesised while the user talks.
    t.controls.enqueueAudioIntoPlayer(new Float32Array([3]));
    t.player.filler("f1");
    t.controls.enqueueAudioIntoPlayer(new Float32Array([4]));
    t.hears("no that is not what I meant");
    t.mic.voiceStop();

    expect(t.events).toEqual(["bargeIn", "final:no that is not what I meant"]);
    // Only the filler for the user's new turn is left.
    expect(t.player.ids()).toEqual(["f1"]);
  });

  it("carries on after one ordinary word", async () => {
    const t = await setup();
    t.assistantSpeaks(2);

    t.userSays("okay");

    expect(t.events).toEqual([]);
    expect(t.player.ids()).toEqual(["a1", "a2"]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("drops a filler left over from the turn before, and keeps the new one", async () => {
    const t = await setup();
    // The assistant's reply is sounding; an old filler is still queued.
    t.controls.enqueueAudioIntoPlayer(new Float32Array([1]));
    t.player.filler("old");
    t.controls.enqueueAudioIntoPlayer(new Float32Array([2]));
    t.player.play();

    t.mic.voiceStart();
    t.player.filler("new");
    t.hears("no wait listen to me");
    t.mic.voiceStop();

    expect(t.player.ids()).toEqual(["new"]);
  });

  it("makes no filler for a false alarm", async () => {
    const cancel = vi.spyOn(STTLogic.prototype, "cancelPendingFillers");
    const t = await setup();
    t.assistantSpeaks(2);
    t.mic.voiceStart();
    t.hears("okay");
    cancel.mockClear();

    t.mic.voiceStop();

    expect(cancel).toHaveBeenCalled();
    expect(t.events).toEqual([]);
    cancel.mockRestore();
  });

  it("carries on after a noise with no words", async () => {
    const t = await setup();
    t.assistantSpeaks(2);

    t.userSays("");

    expect(t.events).toEqual([]);
    expect(t.player.ids()).toEqual(["a1", "a2"]);
  });

  it.each(["stop", "Wait.", "no", "pause"])(
    "takes the single word %s as an interruption",
    async (word) => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.userSays(word);
      expect(t.events[0]).toBe("bargeIn");
      expect(t.player.ids()).toEqual([]);
    },
  );

  it.each([
    ["two words in Devanagari", "ज़रा रुकिए"],
    ["a sentence in Devanagari", "नहीं मुझे यह नहीं चाहिए"],
    ["one Hindi stop word", "रुको"],
    ["one Hindi stop word in Latin letters", "ruko"],
    ["a number and a word", "option 2"],
  ])("takes %s as an interruption", async (_name, words) => {
    const t = await setup();
    t.assistantSpeaks(2);
    t.userSays(words);
    expect(t.events).toEqual(["bargeIn", `final:${words}`]);
  });

  it("carries on after one ordinary Hindi word", async () => {
    const t = await setup();
    t.assistantSpeaks(2);
    t.userSays("अच्छा");
    expect(t.events).toEqual([]);
    expect(t.player.ids()).toEqual(["a1", "a2"]);
  });

  it("accepts the app's own interruption words", async () => {
    const t = await setup({ interruptWords: ["Basta"] } as any);
    t.assistantSpeaks(2);
    t.userSays("basta");
    expect(t.events).toEqual(["bargeIn", "final:basta"]);
  });

  it("can be interrupted again after a false alarm", async () => {
    const t = await setup();
    t.assistantSpeaks(2);
    t.userSays("hmm");
    t.player.play(); // the assistant carries on

    t.userSays("hold on a second");

    expect(t.events).toEqual(["bargeIn", "final:hold on a second"]);
    expect(t.player.ids()).toEqual([]);
  });

  it("stops at once when smart barge-in is off", async () => {
    const t = await setup({ smartBargeIn: false });
    t.assistantSpeaks(2);

    t.mic.voiceStart();

    expect(t.events).toEqual(["bargeIn"]);
    expect(t.player.calls).toEqual(["clear"]);
    expect(t.player.ids()).toEqual([]);
  });

  it("ignores speech over the assistant when barge-in is off", async () => {
    const t = await setup({ bargeIn: false });
    t.assistantSpeaks(2);

    t.mic.voiceStart();

    expect(t.player.calls).toEqual([]);
    expect(t.player.isPlaying()).toBe(true);
    expect(t.events).toEqual([]);
  });
});

describe("how much speech counts as the user speaking", () => {
  it("is short enough for a lone 'no' or 'stop' unless the app says otherwise", () => {
    expect(conversationVadOptions(undefined).minSpeechMs).toBe(250);
    expect(conversationVadOptions({ minSilenceMs: 900 })).toEqual({
      minSilenceMs: 900,
      minSpeechMs: 250,
    });
    expect(
      conversationVadOptions({ minSpeechMs: undefined }).minSpeechMs,
    ).toBe(250);
  });

  it("keeps the app's own value", () => {
    expect(conversationVadOptions({ minSpeechMs: 400 }).minSpeechMs).toBe(400);
  });

  it("is what the conversation's own detector is built with", () => {
    speechRuntime.stsInit = {
      stt: { mode: "vad", vad: { minSilenceMs: 900 } },
      tts: {},
    } as SpeechToSpeechInitConfig;
    speechRuntime.vad = null;

    createSpeechToSpeechControls({}, { player: fakePlayer() as any });

    const built = speechRuntime.vad as unknown as {
      options: { minSpeechMs: number; minSilenceMs: number };
    };
    expect(built.options).toEqual({ minSilenceMs: 900, minSpeechMs: 250 });
  });
});

describe("speaking while the assistant is between two sentences", () => {
  it("drops the rest of the old reply when the user says something new", async () => {
    const t = await setup();
    // The assistant is mid-reply, but the next sentence is not ready yet:
    // nothing is sounding when the user starts.
    t.mic.voiceStart();
    t.controls.enqueueAudioIntoPlayer(new Float32Array([1]));
    t.controls.enqueueAudioIntoPlayer(new Float32Array([2]));
    t.player.filler("f1");
    t.hears("actually tell me about something else");
    t.mic.voiceStop();

    expect(t.events).toEqual([
      "bargeIn",
      "final:actually tell me about something else",
    ]);
    expect(t.player.ids()).toEqual(["f1"]);
  });

  it("lets the assistant carry on after one ordinary word", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.controls.enqueueAudioIntoPlayer(new Float32Array([1]));
    t.hears("okay");
    t.mic.voiceStop();

    expect(t.events).toEqual([]);
    expect(t.player.ids()).toEqual(["a1"]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("delivers an ordinary turn untouched when the assistant is silent", async () => {
    const t = await setup();
    t.userSays("yes");
    expect(t.events).toEqual(["final:yes"]);
  });

  it("keeps the old behaviour when barge-in is off", async () => {
    const t = await setup({ bargeIn: false });
    t.mic.voiceStart();
    t.controls.enqueueAudioIntoPlayer(new Float32Array([1]));
    t.hears("tell me more about that");
    t.mic.voiceStop();

    expect(t.events).toEqual(["final:tell me more about that"]);
    expect(t.player.ids()).toEqual(["a1"]);
  });
});
