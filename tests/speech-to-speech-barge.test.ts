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
import { createTextToSpeechControls } from "../src/consumer/text-to-speech";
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
    discardFillers: (queuedBefore = 0) => {
      player.queue = player.queue.filter(
        (clip, index) => index < queuedBefore || clip.kind !== "filler",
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
      // A recogniser that was listening ahead is closed when the assistant
      // starts. Let the browser finish closing it.
      FakeSpeechRecognition.settle();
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
    onTurnCheck: () => () => {},
    setTranscriptProbe: () => {},
  };
  return {
    vad: vad as unknown as VADController,
    voiceStart: () => listeners.start.forEach((fn) => fn()),
    /** The VAD reports the end of speech, and the browser closes the stopped session. */
    voiceStop: () => {
      listeners.stop.forEach((fn) => fn());
      FakeSpeechRecognition.settle();
    },
  };
}

async function setup(config: Partial<SpeechToSpeechInitConfig> = {}) {
  const player = fakePlayer();
  const mic = fakeVad();
  speechRuntime.stsInit = {
    tts: {},
    ...config,
    stt: { mode: "vad", listenAhead, ...config.stt },
  } as SpeechToSpeechInitConfig;
  speechRuntime.stt = null;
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
  speechRuntime.tts = null;
  speechRuntime.ttsReady = false;
  speechRuntime.stsInit = null;
  speechRuntime.vad = null;
  // A recogniser left listening would reopen its session after the test.
  speechRuntime.stt?.destroy();
  speechRuntime.stt = null;
  internalSpeechState.setSpeaking(false);
});

/** Every conversation test runs twice: recogniser opened on speech, and listening ahead. */
let listenAhead = false;

describe.each([
  ["opened on speech", false],
  ["listening ahead", true],
])("recogniser %s", (_name, ahead) => {
beforeEach(() => {
  listenAhead = ahead;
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

  it("makes no filler for a false alarm, and removes one already queued for it", async () => {
    const cancel = vi.spyOn(STTLogic.prototype, "cancelPendingFillers");
    const t = await setup();
    t.controls.enqueueAudioIntoPlayer(new Float32Array([1]));
    t.player.filler("earlier"); // queued before the false alarm: stays
    t.player.play();
    t.mic.voiceStart();
    t.player.filler("for the false alarm");
    t.hears("okay");
    cancel.mockClear();

    t.mic.voiceStop();

    expect(cancel).toHaveBeenCalled();
    expect(t.events).toEqual([]);
    expect(t.player.ids()).toEqual(["a1", "earlier"]);
    cancel.mockRestore();
  });

  it("stops a reply that is still being synthesised, even if the app does not", async () => {
    const t = await setup();
    const waiting: Array<() => void> = [];
    speechRuntime.tts = {
      synthesize: () =>
        new Promise((resolve) =>
          waiting.push(() =>
            resolve({ audio: new Float32Array([waiting.length]), sampleRate: 22050 }),
          ),
        ),
    } as never;
    speechRuntime.ttsReady = true;
    const tts = createTextToSpeechControls({ player: t.player as any });
    // No abort signal: the app relies on the library.
    const speaking = tts.speakSentences("One. Two. Three.");
    await vi.waitFor(() => expect(waiting.length).toBe(1));
    waiting[0]();
    await vi.waitFor(() => expect(t.player.ids().length).toBe(1));
    t.player.play();

    t.mic.voiceStart();
    t.hears("stop that is enough");
    t.mic.voiceStop();
    waiting[1](); // sentence two finishes after the interruption
    await speaking;

    expect(t.events).toEqual(["bargeIn", "final:stop that is enough"]);
    expect(t.player.ids()).toEqual([]);
    expect(waiting.length).toBe(2); // sentence three was never started
  });

  it("does not queue a single spoken line that finishes after the interruption", async () => {
    const t = await setup();
    let finish: () => void = () => {};
    speechRuntime.tts = {
      synthesize: () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({ audio: new Float32Array([9]), sampleRate: 22050 });
        }),
    } as never;
    speechRuntime.ttsReady = true;
    const tts = createTextToSpeechControls({ player: t.player as any });
    t.assistantSpeaks(1);
    const speaking = tts.speak("And another thing.");

    t.userSays("stop that is enough");
    finish();
    await speaking;

    expect(t.player.ids()).toEqual([]);
  });

  it("carries on speaking a reply when nobody interrupts", async () => {
    const t = await setup();
    speechRuntime.tts = {
      synthesize: async () => ({ audio: new Float32Array([7]), sampleRate: 22050 }),
    } as never;
    speechRuntime.ttsReady = true;
    const tts = createTextToSpeechControls({ player: t.player as any });
    await tts.speakSentences("One. Two. Three.");
    await tts.speak("Four.");
    expect(t.player.ids().length).toBe(4);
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
    ["Chinese, which has no spaces", "不要这样做"],
    ["Japanese, which has no spaces", "やめてください"],
    ["Thai, which has no spaces", "หยุดก่อน"],
  ])("takes %s as an interruption", async (_name, words) => {
    const t = await setup();
    t.assistantSpeaks(2);
    t.userSays(words);
    expect(t.events).toEqual(["bargeIn", `final:${words}`]);
  });

  it.each(["uh-huh", "mm-hmm", "okay...", "'kay"])(
    "carries on after the murmur %s",
    async (murmur) => {
      const t = await setup();
      t.assistantSpeaks(2);
      t.userSays(murmur);
      expect(t.events).toEqual([]);
      expect(t.player.ids()).toEqual(["a1", "a2"]);
    },
  );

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

  it("takes each of the app's words as one word, and ignores what is not a word", async () => {
    const t = await setup({
      interruptWords: ["hold on", 42, null, "", "Écoute!"],
    } as any);
    t.assistantSpeaks(2);
    t.userSays("on"); // "hold on" does not make "on" an interruption
    expect(t.events).toEqual([]);
    t.player.play();
    t.userSays("écoute");
    expect(t.events).toEqual(["bargeIn", "final:écoute"]);
  });

  it("ignores interruptWords that is not a list", async () => {
    const t = await setup({ interruptWords: "basta" } as any);
    t.assistantSpeaks(2);
    t.userSays("a"); // one of the letters of "basta"
    expect(t.events).toEqual([]);
  });

  it("works with a player that lacks the newer methods", async () => {
    const t = await setup();
    const old = t.player as any;
    delete old.discardAgentAudio;
    delete old.getAgentQueueSize;
    delete old.discardFillers;
    t.assistantSpeaks(2);
    t.userSays("okay");
    t.player.play();
    t.userSays("wait I have a question");
    expect(t.events).toEqual(["bargeIn", "final:wait I have a question"]);
    expect(t.player.ids()).toEqual([]);
    t.userSays("yes");
    expect(t.events.at(-1)).toBe("final:yes");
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

  it("with smart barge-in off, also drops what arrives late, and says so once", async () => {
    const t = await setup({ smartBargeIn: false });
    t.assistantSpeaks(2);

    t.mic.voiceStart();
    t.controls.enqueueAudioIntoPlayer(new Float32Array([3]));
    t.hears("stop");
    t.mic.voiceStop();

    expect(t.events).toEqual(["bargeIn", "final:stop"]);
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

  it("keeps a one-word answer as a turn and leaves the reply alone", async () => {
    // The assistant asked a question; its next sentence is still on the way.
    const t = await setup();
    t.mic.voiceStart();
    t.controls.enqueueAudioIntoPlayer(new Float32Array([1]));
    t.hears("five");
    t.mic.voiceStop();

    expect(t.events).toEqual(["final:five"]);
    expect(t.player.ids()).toEqual(["a1"]);
  });

  it("does nothing for a noise with no words", async () => {
    for (const smartBargeIn of [true, false]) {
      const t = await setup({ smartBargeIn });
      t.mic.voiceStart();
      t.controls.enqueueAudioIntoPlayer(new Float32Array([1]));
      t.mic.voiceStop();

      expect(t.events).toEqual([]);
      expect(t.player.ids()).toEqual(["a1"]);
    }
  });

  it("with smart barge-in off, any word is an interruption", async () => {
    const t = await setup({ smartBargeIn: false });
    t.mic.voiceStart();
    t.controls.enqueueAudioIntoPlayer(new Float32Array([1]));
    t.hears("five");
    t.mic.voiceStop();

    expect(t.events).toEqual(["bargeIn", "final:five"]);
    expect(t.player.ids()).toEqual([]);
  });

  it("leaves alone audio that was already waiting before the user spoke", async () => {
    // For example after stopSpeaking(), or with autoPlay off.
    const t = await setup();
    t.controls.enqueueAudioIntoPlayer(new Float32Array([1]));

    t.userSays("tell me about something else");

    expect(t.events).toEqual(["final:tell me about something else"]);
    expect(t.player.ids()).toEqual(["a1"]);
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
});
