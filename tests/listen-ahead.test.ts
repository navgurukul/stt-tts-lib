import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeMicTrack,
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
  createSpeechToSpeechControls,
  isRunOf,
  textAfter,
} from "../src/consumer/speech-to-speech";
import { speechRuntime } from "../src/consumer/runtime";
import { internalSpeechState } from "../src/internal/speech-state";
import type { VADController } from "../src/stt/vad-controller";
import type { SpeechToSpeechInitConfig } from "../src/consumer/types";

/** A player with listeners, as the shared player has. */
function fakePlayer() {
  const listeners = new Set<(playing: boolean) => void>();
  let single: ((playing: boolean) => void) | null = null;
  const tell = (playing: boolean) => {
    single?.(playing);
    listeners.forEach((fn) => fn(playing));
    FakeSpeechRecognition.settle();
  };
  const player = {
    queue: 0,
    playing: false,
    /** How often the reply was paused, stopped outright, or had its audio removed. */
    pauses: 0,
    stops: 0,
    discards: 0,
    /** What `enqueue` was called with. */
    enqueued: [] as unknown[][],
    /** The words of the clips that sounded lately, as the test sets them. */
    said: [] as string[],
    /** The time spans `getRecentlySpokenText` was asked for. */
    askedFor: [] as number[],
    getRecentlySpokenText: (withinMs: number) => {
      player.askedFor.push(withinMs);
      return player.said;
    },
    isPlaying: () => player.playing,
    getQueueSize: () => player.queue,
    getAgentQueueSize: () => player.queue,
    setPlayingChangeCallback: (cb: (playing: boolean) => void) => {
      single = cb;
    },
    addPlayingChangeListener: (cb: (playing: boolean) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    enqueue: (...args: unknown[]) => {
      player.queue += 1;
      player.enqueued.push(args);
    },
    pauseKeepingPosition: () => {
      player.pauses += 1;
      player.playing = false;
      tell(false);
    },
    discardAgentAudio: () => {
      player.discards += 1;
      player.queue = 0;
      player.playing = false;
    },
    discardFillers: () => {},
    discardQueuedBefore: () => {},
    stopAndClear: () => {
      player.stops += 1;
      player.queue = 0;
      if (player.playing) {
        player.playing = false;
        tell(false);
      }
    },
    stop: () => {},
    resume: () => {},
    /** The assistant starts to speak; `more` clips are still queued. */
    starts: (more = 0) => {
      player.queue = more;
      player.playing = true;
      tell(true);
    },
    /** The assistant goes quiet; `more` clips are still queued. */
    ends: (more = 0) => {
      player.queue = more;
      player.playing = false;
      tell(false);
    },
    listenerCount: () => listeners.size,
  };
  return player;
}

function fakeVad() {
  /** The microphone track the detector is listening to. */
  const track = new FakeMicTrack();
  const on = {
    start: new Set<() => void>(),
    stop: new Set<() => void>(),
    misfire: new Set<() => void>(),
    sound: new Set<() => void>(),
  };
  const vad = {
    prepare: async () => {},
    start: async () => {},
    stop: () => {},
    destroy: () => {},
    isActive: () => true,
    onVoiceStart: (fn: () => void) => (on.start.add(fn), () => {}),
    onVoiceStop: (fn: () => void) => (on.stop.add(fn), () => {}),
    onVoiceMisfire: (fn: () => void) => (on.misfire.add(fn), () => {}),
    onSoundStart: (fn: () => void) => (on.sound.add(fn), () => {}),
    onError: () => () => {},
    getAudioTrack: () => track,
  };
  return {
    vad: vad as unknown as VADController,
    track,
    voiceStart: () => on.start.forEach((fn) => fn()),
    voiceStop: () => on.stop.forEach((fn) => fn()),
    misfire: () => on.misfire.forEach((fn) => fn()),
    /** The VAD's first frame of speech, before it knows what the sound is. */
    soundStart: () => on.sound.forEach((fn) => fn()),
  };
}

async function setup(
  stt: Partial<SpeechToSpeechInitConfig["stt"]> = {},
  onSpeakingChange?: (speaking: boolean, player: ReturnType<typeof fakePlayer>) => void,
  config: Partial<SpeechToSpeechInitConfig> = {},
) {
  const player = fakePlayer();
  const mic = fakeVad();
  speechRuntime.stsInit = {
    stt: { mode: "vad", ...stt },
    tts: {},
    ...config,
  } as SpeechToSpeechInitConfig;
  speechRuntime.stt = null;
  speechRuntime.vad = mic.vad;
  const finals: string[] = [];
  const interims: string[] = [];
  const errors: string[] = [];
  const logs: string[] = [];
  /** One entry for each `onBargeIn`. */
  const barges: number[] = [];
  const controls = createSpeechToSpeechControls(
    {
      onLog: (message) => logs.push(message),
      onBargeIn: () => barges.push(Date.now()),
      onFinalTranscript: (text) => finals.push(text),
      onInterimTranscript: (text) => interims.push(text),
      onError: (error) => errors.push((error as { code: string }).code),
      onSpeakingChange: (speaking) => onSpeakingChange?.(speaking, player),
    },
    { player: player as any },
  );
  await controls.startConversation();
  await controls.startTranscription();
  const rec = () => FakeSpeechRecognition.last;
  /** The recogniser reports this text for the session that is open. */
  const hears = (text: string) => {
    // A recogniser that is not open hears nothing.
    expect(rec().open && !rec().stopping).toBe(true);
    rec().emitStart();
    rec().emitResults([{ text, final: false }]);
  };
  /** The VAD reports the end of speech, and the browser closes the session. */
  const speechEnds = () => {
    mic.voiceStop();
    FakeSpeechRecognition.settle();
  };
  return { controls, player, mic, finals, interims, errors, logs, barges, rec, hears, speechEnds };
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  vi.useRealTimers();
  speechRuntime.stt?.destroy();
  speechRuntime.stt = null;
  speechRuntime.vad = null;
  speechRuntime.stsInit = null;
  internalSpeechState.setSpeaking(false);
  vi.restoreAllMocks();
});

describe("listening ahead: the recogniser is open before the user speaks", () => {
  it("opens the recogniser as soon as the conversation is listening", async () => {
    const t = await setup();
    expect(t.rec().startCalls).toBe(1);
    expect(t.rec().open).toBe(true);
  });

  it("does not open it before speech when listenAhead is off", async () => {
    const t = await setup({ listenAhead: false });
    expect(t.rec().startCalls).toBe(0);
    t.mic.voiceStart();
    expect(t.rec().startCalls).toBe(1);
  });

  it("is off by default on a phone", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131 Mobile Safari/537.36",
    );
    const t = await setup();
    expect(t.rec().startCalls).toBe(0);
  });

  it("delivers the words said before the VAD reported speech", async () => {
    const t = await setup();
    // The VAD reports speech 250 ms after it began; the recogniser has the
    // first words a little later.
    t.mic.voiceStart();
    t.hears("my name is");
    t.hears("my name is Ravi");
    t.speechEnds();

    expect(t.finals).toEqual(["my name is Ravi"]);
    expect(t.rec().open).toBe(true); // listening ahead again
  });

  it("delivers a one-word answer", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("yes");
    t.speechEnds();
    expect(t.finals).toEqual(["yes"]);
  });

  it("keeps words the recogniser reported just before the VAD did", async () => {
    const t = await setup();
    t.hears("my");
    vi.advanceTimersByTime(100);
    t.mic.voiceStart();
    t.hears("my name is Ravi");
    t.speechEnds();
    expect(t.finals).toEqual(["my name is Ravi"]);
  });

  it("leaves out what was heard before the user began to speak", async () => {
    const t = await setup();
    t.hears("Dinner is ready");
    vi.advanceTimersByTime(2000);
    t.mic.voiceStart();
    t.hears("Dinner is ready my name is Ravi");
    t.speechEnds();

    expect(t.finals).toEqual(["my name is Ravi"]);
    // The app never saw the earlier words.
    expect(t.interims.join("|")).not.toContain("Dinner");
    expect(t.interims.at(-1)).toBe("my name is Ravi");
  });

  it("delivers nothing when only earlier words were heard", async () => {
    const t = await setup();
    t.hears("Dinner is ready");
    vi.advanceTimersByTime(2000);
    t.mic.voiceStart();
    t.speechEnds();
    expect(t.finals).toEqual([]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("still leaves out earlier words whose last word the recogniser rewrote", async () => {
    const t = await setup();
    t.hears("dinner is ready at to");
    vi.advanceTimersByTime(2000);
    t.mic.voiceStart();
    t.hears("dinner is ready at two my name is Ravi");
    t.speechEnds();
    expect(t.finals).toEqual(["my name is Ravi"]);
  });

  it("delivers the whole text when the recogniser rewrote the earlier words from the start", async () => {
    const t = await setup();
    t.hears("dinner is ready");
    vi.advanceTimersByTime(2000);
    t.mic.voiceStart();
    t.hears("in a steady my name is Ravi");
    t.speechEnds();
    expect(t.finals).toEqual(["in a steady my name is Ravi"]);
  });

  it("shows the app no text while nobody is speaking", async () => {
    const t = await setup();
    t.hears("somebody far away");
    expect(t.interims).toEqual([]);
  });

  it("leaves the recogniser alone after a sound too short to be a turn", async () => {
    const t = await setup();
    t.mic.misfire();
    expect(t.rec().stopCalls).toBe(0);
    expect(t.rec().startCalls).toBe(1);
  });

  it("listens again after a turn, also one with no words", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.speechEnds();
    expect(t.finals).toEqual([]);
    expect(t.rec().open).toBe(true);

    t.mic.voiceStart();
    t.hears("five");
    t.speechEnds();
    expect(t.finals).toEqual(["five"]);
  });

  it("ignores the end of speech whose start was not accepted", async () => {
    const t = await setup();
    t.hears("somebody far away");
    t.mic.voiceStop();
    expect(t.finals).toEqual([]);
    expect(t.rec().stopCalls).toBe(0);
  });
});

describe("listening ahead: first words said before the VAD confirmed speech", () => {
  it("keeps short words with gaps between them, which the VAD confirms late", async () => {
    const t = await setup();
    // "one ... two ... three four five": the VAD has 250 ms of speech only
    // by the third word, more than a second after the first.
    t.mic.soundStart();
    vi.advanceTimersByTime(500);
    t.hears("one");
    vi.advanceTimersByTime(600);
    t.hears("one two");
    vi.advanceTimersByTime(300);
    t.mic.voiceStart();
    t.hears("one two three four five");
    t.speechEnds();
    expect(t.finals).toEqual(["one two three four five"]);
  });

  it("still leaves out what was heard before the sound began", async () => {
    const t = await setup();
    t.hears("Dinner is ready");
    vi.advanceTimersByTime(1500);
    t.mic.soundStart();
    vi.advanceTimersByTime(600);
    t.hears("Dinner is ready one");
    vi.advanceTimersByTime(600);
    t.mic.voiceStart();
    t.hears("Dinner is ready one two three");
    t.speechEnds();
    expect(t.finals).toEqual(["one two three"]);
    expect(t.interims.join("|")).not.toContain("Dinner");
  });

  it("reaches back no further than two and a half seconds", async () => {
    const t = await setup();
    // A sound that has gone on for long with little speech in it: a far voice.
    t.mic.soundStart();
    t.hears("somebody far away");
    vi.advanceTimersByTime(4000);
    t.mic.voiceStart();
    t.hears("somebody far away hello there");
    t.speechEnds();
    expect(t.finals).toEqual(["hello there"]);
  });

  it("forgets a sound's beginning once the VAD has ruled on it", async () => {
    const t = await setup();
    t.mic.soundStart();
    t.mic.voiceStart();
    t.hears("first");
    t.speechEnds();
    expect(t.finals).toEqual(["first"]);

    t.hears("Dinner is ready");
    vi.advanceTimersByTime(2000);
    t.mic.voiceStart(); // a VAD that reports no beginning: as before
    t.hears("Dinner is ready second");
    t.speechEnds();
    expect(t.finals).toEqual(["first", "second"]);
  });
});

describe("listening ahead: a word the VAD called too short", () => {
  /** The VAD gives up on the sound, and the browser closes a stopped session. */
  const tooShort = (t: Awaited<ReturnType<typeof setup>>) => {
    t.mic.misfire();
    FakeSpeechRecognition.settle();
  };

  it("delivers a quick 'yes' the recogniser heard", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.hears("yes");
    vi.advanceTimersByTime(1200);
    tooShort(t);
    expect(t.finals).toEqual(["yes"]);
    expect(t.rec().open).toBe(true); // listening ahead again
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("waits a moment for words that arrive after the VAD gave up", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(1300);
    tooShort(t);
    expect(t.finals).toEqual([]);
    vi.advanceTimersByTime(400);
    t.hears("no");
    // Taken once the recogniser has finished handing the words over, and
    // delivered once it has added nothing for a moment.
    expect(t.rec().stopCalls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(t.interims.at(-1)).toBe("no");
    expect(t.rec().stopCalls).toBe(0);
    vi.advanceTimersByTime(800);
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual(["no"]);
  });

  it("ignores a short sound the recogniser heard nothing in", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(1300);
    tooShort(t);
    vi.advanceTimersByTime(2000);
    expect(t.finals).toEqual([]);
    expect(t.rec().stopCalls).toBe(0);
  });

  it("does not take words that arrive too late for the sound", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(1300);
    tooShort(t);
    vi.advanceTimersByTime(900);
    t.hears("somebody far away");
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual([]);
  });

  it("does not take a run of words: that is a faint or far voice", async () => {
    const t = await setup();
    t.mic.soundStart();
    t.hears("this is somebody talking far away");
    vi.advanceTimersByTime(1300);
    tooShort(t);
    expect(t.finals).toEqual([]);
    expect(t.rec().stopCalls).toBe(0);
  });

  it("leaves out words heard before the short sound", async () => {
    const t = await setup();
    t.hears("Dinner is ready");
    vi.advanceTimersByTime(1000);
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.hears("Dinner is ready yes");
    vi.advanceTimersByTime(1200);
    tooShort(t);
    expect(t.finals).toEqual(["yes"]);
  });

  it("makes one turn of a short word and the speech that follows it", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(1300);
    tooShort(t); // no words yet: waiting for them
    vi.advanceTimersByTime(200);
    t.mic.soundStart(); // the user goes on
    t.hears("yes I");
    vi.advanceTimersByTime(400);
    t.mic.voiceStart();
    t.hears("yes I agree");
    t.speechEnds();
    expect(t.finals).toEqual(["yes I agree"]);
  });

  it("delivers nothing from it with listenAhead off, as before", async () => {
    const t = await setup({ listenAhead: false });
    t.mic.soundStart();
    vi.advanceTimersByTime(1300);
    tooShort(t);
    vi.advanceTimersByTime(2000);
    expect(t.finals).toEqual([]);
  });

  it("does not take a short sound that began over the assistant's voice", async () => {
    const t = await setup();
    t.player.playing = true;
    t.mic.soundStart(); // the end of the reply, or its echo
    t.player.playing = false;
    vi.advanceTimersByTime(300);
    t.hears("goodbye");
    vi.advanceTimersByTime(1000);
    tooShort(t);
    vi.advanceTimersByTime(2000);
    expect(t.finals).toEqual([]);
  });

  it("delivers nothing from it while the microphone is paused", async () => {
    const t = await setup();
    t.mic.soundStart();
    t.hears("yes");
    t.controls.pauseMicrophone();
    tooShort(t);
    vi.advanceTimersByTime(2000);
    expect(t.finals).toEqual([]);
  });
});

describe("listening ahead: a first word the VAD did not notice", () => {
  it("keeps a word the recogniser reported before the VAD noticed any sound", async () => {
    const t = await setup();
    // "one two three four five": the VAD missed "one" and noticed "two".
    t.hears("one");
    vi.advanceTimersByTime(500);
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.mic.voiceStart();
    t.hears("one two three four five");
    t.speechEnds();

    expect(t.finals).toEqual(["one two three four five"]);
    expect(t.logs.join("\n")).toMatch(
      /The turn begins with words the recogniser reported 4\d\d ms before the voice detector noticed a sound/,
    );
  });

  it("keeps it up to the pause that would end a turn, and no further", async () => {
    const t = await setup();
    t.hears("Dinner is ready");
    vi.advanceTimersByTime(800);
    t.hears("Dinner is ready one");
    vi.advanceTimersByTime(700); // "Dinner is ready" is now 1.5 s old
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.mic.voiceStart();
    t.hears("Dinner is ready one two three");
    t.speechEnds();
    expect(t.finals).toEqual(["one two three"]);
  });

  it("keeps a first word the recogniser had already settled when the VAD noticed the next one", async () => {
    const t = await setup();
    // Chrome settles single words in the middle of a sentence: "one" is
    // reported and settled before the VAD notices "two".
    t.rec().emitStart();
    t.rec().emitResults([{ text: "one", final: false }]);
    vi.advanceTimersByTime(500);
    t.rec().emitResults([{ text: "One", final: true }]);
    vi.advanceTimersByTime(400);
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.mic.voiceStart();
    t.rec().emitResults([
      { text: "One", final: true },
      { text: "two three", final: false },
    ]);
    t.speechEnds();
    expect(t.finals).toEqual(["One two three"]);
  });

  it("leaves out the end of a sentence that was going on before the turn could have begun", async () => {
    const t = await setup();
    // A far voice the VAD does not hear says "wait, tell me about that".
    // The recogniser reports it word by word and has not settled it when
    // the user speaks, 0.6 s after its last word.
    t.rec().emitStart();
    t.rec().emitResults([{ text: "wait tell", final: false }]);
    vi.advanceTimersByTime(300);
    t.rec().emitResults([{ text: "wait tell me", final: false }]);
    vi.advanceTimersByTime(300);
    t.rec().emitResults([{ text: "wait tell me about", final: false }]);
    vi.advanceTimersByTime(300);
    t.rec().emitResults([{ text: "wait tell me about that", final: false }]);
    vi.advanceTimersByTime(600);
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.mic.voiceStart();
    t.rec().emitResults([{ text: "wait tell me about that my name is Ravi", final: false }]);
    t.speechEnds();
    expect(t.finals).toEqual(["my name is Ravi"]);
    expect(t.logs.join("\n")).not.toContain("The turn begins with words");
  });

  it("keeps a first word that came after such a sentence and a quiet moment", async () => {
    const t = await setup();
    t.rec().emitStart();
    t.rec().emitResults([{ text: "wait tell", final: false }]);
    vi.advanceTimersByTime(300);
    t.rec().emitResults([{ text: "wait tell me", final: false }]);
    vi.advanceTimersByTime(300);
    t.rec().emitResults([{ text: "wait tell me about that", final: false }]);
    // The far voice stops. 0.6 s later the user's "one", which the VAD
    // misses; it notices "two".
    vi.advanceTimersByTime(600);
    t.rec().emitResults([{ text: "wait tell me about that one", final: false }]);
    vi.advanceTimersByTime(400);
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.mic.voiceStart();
    t.rec().emitResults([{ text: "wait tell me about that one two three", final: false }]);
    t.speechEnds();
    expect(t.finals).toEqual(["one two three"]);
  });

  it("keeps an unsettled first word that follows settled words", async () => {
    const t = await setup();
    t.rec().emitStart();
    t.rec().emitResults([{ text: "Tell me about that.", final: true }]);
    vi.advanceTimersByTime(3000);
    t.rec().emitResults([
      { text: "Tell me about that.", final: true },
      { text: "one", final: false },
    ]);
    vi.advanceTimersByTime(400);
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.mic.voiceStart();
    t.rec().emitResults([
      { text: "Tell me about that.", final: true },
      { text: "one two three", final: false },
    ]);
    t.speechEnds();
    expect(t.finals).toEqual(["one two three"]);
  });

  it("follows the app's own pause length", async () => {
    const t = await setup({ vad: { minSilenceMs: 400 } });
    t.hears("one");
    vi.advanceTimersByTime(600);
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.mic.voiceStart();
    t.hears("one two three");
    t.speechEnds();
    expect(t.finals).toEqual(["two three"]);
  });

  it("says nothing in the log when the first words came after the sound", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.hears("one");
    t.mic.voiceStart();
    t.hears("one two");
    t.speechEnds();
    expect(t.finals).toEqual(["one two"]);
    expect(t.logs.join("\n")).not.toContain("The turn begins with words");
  });
});

describe("listening ahead: a turn taken from a short sound ends when the recogniser goes quiet", () => {
  it("does not end the turn while new words still arrive", async () => {
    const t = await setup();
    // The VAD heard only a moment of "two three four five" and gave up.
    t.mic.soundStart();
    vi.advanceTimersByTime(1300);
    t.mic.misfire();
    vi.advanceTimersByTime(300);
    t.hears("two three four");
    vi.advanceTimersByTime(1); // taken as a turn
    expect(t.interims.at(-1)).toBe("two three four");
    vi.advanceTimersByTime(500);
    expect(t.rec().stopCalls).toBe(0); // still open
    t.hears("two three four five");
    vi.advanceTimersByTime(799);
    expect(t.rec().stopCalls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(t.rec().stopCalls).toBe(1);
    FakeSpeechRecognition.settle();

    expect(t.finals).toEqual(["two three four five"]);
    expect(t.rec().open).toBe(true); // listening ahead again
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("makes one turn, not two, of a word and the words that follow it", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(1000);
    t.hears("one");
    vi.advanceTimersByTime(300);
    t.mic.misfire(); // "one" is 300 ms old: the speaker may be going on
    expect(t.rec().stopCalls).toBe(0);
    vi.advanceTimersByTime(400);
    t.hears("one four five");
    vi.advanceTimersByTime(800);
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual(["one four five"]);
  });

  it("does not count a change of capitals or a full stop as a new word", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.hears("yes");
    vi.advanceTimersByTime(700);
    t.rec().emitResults([{ text: "Yes.", final: true }]);
    vi.advanceTimersByTime(300);
    t.mic.misfire(); // 1 s after the word: over
    expect(t.rec().stopCalls).toBe(1);
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual(["Yes."]);
  });

  it("hands the turn to the VAD when the VAD confirms speech after all", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(1300);
    t.mic.misfire();
    vi.advanceTimersByTime(200);
    t.hears("yes I");
    vi.advanceTimersByTime(1); // taken as a turn
    vi.advanceTimersByTime(300);
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.mic.voiceStart(); // the VAD hears the speaker now
    vi.advanceTimersByTime(3000); // a long word: the quiet rule no longer applies
    expect(t.rec().stopCalls).toBe(0);
    t.hears("yes I agree with that");
    t.speechEnds();

    expect(t.finals).toEqual(["yes I agree with that"]);
    expect(t.interims.filter((text) => text === "")).toEqual([]);
  });

  it("is not disturbed by another short sound during the turn", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(1300);
    t.mic.misfire();
    vi.advanceTimersByTime(200);
    t.hears("two three");
    vi.advanceTimersByTime(300);
    t.mic.soundStart();
    t.mic.misfire();
    t.hears("two three four");
    vi.advanceTimersByTime(800);
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual(["two three four"]);
  });

  it("is dropped, with no final, when the conversation stops", async () => {
    const t = await setup();
    t.mic.soundStart();
    vi.advanceTimersByTime(1300);
    t.mic.misfire();
    t.hears("yes");
    vi.advanceTimersByTime(1);
    t.controls.stopConversation();
    vi.advanceTimersByTime(5000);
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual([]);
  });
});

describe("listening ahead: the last word of a turn", () => {
  it("delivers a word the recogniser reports only after it was told to stop", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("one two three four");
    t.mic.voiceStop();
    // The final waits for the browser to close the session.
    expect(t.rec().stopCalls).toBe(1);
    expect(t.finals).toEqual([]);

    t.rec().emitResults([{ text: "one two three four five", final: true }]);
    expect(t.interims.at(-1)).toBe("one two three four five");
    t.rec().emitEnd();

    expect(t.finals).toEqual(["one two three four five"]);
    expect(t.rec().open).toBe(true); // listening ahead again
    expect(t.logs.join("\n")).toMatch(
      /The recogniser closed \d+ ms after the stop — its last result changed the text/,
    );
  });

  it("delivers a word the recogniser had settled without, and reports next", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("two three");
    // The browser settles "two" alone; "three" is to follow in its next result.
    t.rec().emitResults([{ text: "Two", final: true }]);
    t.mic.voiceStop();
    t.rec().emitResults([
      { text: "Two", final: true },
      { text: "three", final: true },
    ]);
    t.rec().emitEnd();
    expect(t.finals).toEqual(["Two three"]);
  });

  it("delivers a quick 'yes' that the recogniser had not reported at all by the end of speech", async () => {
    const t = await setup();
    t.mic.soundStart();
    t.mic.voiceStart();
    t.mic.voiceStop();
    expect(t.finals).toEqual([]);
    t.rec().emitStart();
    t.rec().emitResults([{ text: "yes", final: true }]);
    t.rec().emitEnd();
    expect(t.finals).toEqual(["yes"]);
  });

  it("waits no longer than 600 ms, then delivers what was reported", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("one two three four");
    t.mic.voiceStop();
    vi.advanceTimersByTime(599);
    expect(t.finals).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.finals).toEqual(["one two three four"]);
    expect(t.logs.join("\n")).toContain("had not closed 600 ms after the stop");

    // What the old session reports now is too late, and is not carried
    // into the next turn.
    const old = t.rec();
    old.emitResults([{ text: "one two three four five", final: true }]);
    expect(t.finals).toEqual(["one two three four"]);
    old.emitEnd();
    expect(t.rec().open).toBe(true);
    t.mic.voiceStart();
    t.hears("next");
    t.speechEnds();
    expect(t.finals).toEqual(["one two three four", "next"]);
  });

  it("still hears the next turn when the browser never closes the session", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("one two three four");
    t.mic.voiceStop();
    vi.advanceTimersByTime(600);
    expect(t.finals).toEqual(["one two three four"]);

    // The browser never reports `end`: not for the stop, not for the abort.
    const old = t.rec();
    vi.advanceTimersByTime(1);
    expect(old.abortCalls).toBe(1);
    vi.advanceTimersByTime(1000);
    const fresh = t.rec();
    expect(fresh).not.toBe(old);
    expect(fresh.open).toBe(true); // listening ahead again, on a new recogniser

    t.mic.voiceStart();
    t.hears("next");
    t.speechEnds();
    expect(t.finals).toEqual(["one two three four", "next"]);
    expect(t.errors ?? []).toEqual([]);
  });

  it("sends the final at once when the user speaks again before it has come", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("first turn");
    t.mic.voiceStop();
    expect(t.finals).toEqual([]);

    t.mic.soundStart();
    t.mic.voiceStart();
    expect(t.finals).toEqual(["first turn"]);

    FakeSpeechRecognition.settle(); // the old session closes; the new one opens
    t.hears("second turn");
    t.speechEnds();
    expect(t.finals).toEqual(["first turn", "second turn"]);
  });

  it("ignores a short sound while the final is awaited", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("hello there");
    t.mic.voiceStop();
    t.mic.soundStart();
    t.mic.misfire();
    vi.advanceTimersByTime(100);
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual(["hello there"]);
    expect(t.rec().open).toBe(true);
  });

  it("keeps the assistant quiet and shows the turn as open until the final is out", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("hello");
    t.mic.voiceStop();
    // Words reported now still belong to the turn and are shown to the app.
    t.rec().emitResults([{ text: "hello there", final: false }]);
    expect(t.interims.at(-1)).toBe("hello there");
    t.rec().emitEnd();
    expect(t.finals).toEqual(["hello there"]);
  });

  it("still delivers the final of a turn that had ended when the conversation is stopped", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("goodbye");
    t.mic.voiceStop();
    t.controls.stopConversation();
    expect(t.finals).toEqual(["goodbye"]);
    FakeSpeechRecognition.settle();
    vi.advanceTimersByTime(5000);
    expect(t.finals).toEqual(["goodbye"]);
    expect(t.rec().open).toBe(false);
  });

  it("delivers it before the microphone is paused or the transcript is cleared", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("one");
    t.mic.voiceStop();
    t.controls.pauseMicrophone();
    expect(t.finals).toEqual(["one"]);

    await t.controls.resumeMicrophone();
    FakeSpeechRecognition.settle();
    t.mic.voiceStart();
    t.hears("two");
    t.mic.voiceStop();
    t.controls.clearTranscription();
    expect(t.finals).toEqual(["one", "two"]);
  });

  it("does not throw when destroyed while the final is awaited", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("hello");
    t.mic.voiceStop();
    t.controls.destroy();
    vi.advanceTimersByTime(5000);
    expect(t.finals).toEqual([]);
  });

  it("does not wait with listenAhead off: the final is sent at once, as before", async () => {
    const t = await setup({ listenAhead: false });
    t.mic.voiceStart();
    t.hears("hello");
    t.mic.voiceStop();
    expect(t.finals).toEqual(["hello"]);
  });
});

describe("listening ahead: while the assistant speaks", () => {
  it("closes the recogniser, forgets what it heard, and delivers nothing", async () => {
    const t = await setup();
    t.hears("half a thought");
    t.player.starts();

    expect(t.rec().stopCalls).toBe(1);
    expect(t.finals).toEqual([]);

    t.player.ends();
    t.mic.voiceStart();
    t.hears("hello");
    t.speechEnds();
    expect(t.finals).toEqual(["hello"]);
  });

  it("listens again at once when the reply is over", async () => {
    const t = await setup();
    t.player.starts();
    expect(t.rec().open).toBe(false);
    t.player.ends();
    expect(t.rec().open).toBe(true);
    expect(t.rec().startCalls).toBe(2);
  });

  it("waits while more of the reply is queued, but not for ever", async () => {
    const t = await setup();
    t.player.starts(1);
    t.player.ends(1);
    vi.advanceTimersByTime(1000);
    expect(t.rec().open).toBe(false);
    vi.advanceTimersByTime(600);
    expect(t.rec().open).toBe(true);
  });

  it("does not open between two sentences when the next one starts in time", async () => {
    const t = await setup();
    t.player.starts(1);
    t.player.ends(1);
    vi.advanceTimersByTime(300);
    t.player.starts();
    vi.advanceTimersByTime(3000);
    expect(t.rec().startCalls).toBe(1);
  });

  it("opens the recogniser for an interruption, as before", async () => {
    const t = await setup();
    t.player.starts();
    t.mic.voiceStart();
    t.hears("wait I have a question");
    t.speechEnds();
    expect(t.finals).toEqual(["wait I have a question"]);
  });
});

describe("listening ahead: limits and failures", () => {
  it("stops after two minutes with no turn, and starts again with the next one", async () => {
    const t = await setup();
    t.hears("a television in the next room");
    vi.advanceTimersByTime(120_000);
    FakeSpeechRecognition.settle();
    expect(t.rec().open).toBe(false);
    expect(t.finals).toEqual([]);

    t.mic.voiceStart();
    expect(t.rec().open).toBe(true);
    t.hears("are you there");
    t.speechEnds();
    expect(t.finals).toEqual(["are you there"]);
    expect(t.rec().open).toBe(true); // listening ahead again
  });

  it("does not report a recogniser failure that happened while waiting, or retry in a loop", async () => {
    const t = await setup();
    t.rec().emitError("not-allowed");
    FakeSpeechRecognition.settle();
    expect(t.errors).toEqual([]);

    const starts = t.rec().startCalls;
    t.player.starts();
    t.player.ends();
    vi.advanceTimersByTime(5000);
    expect(t.rec().startCalls).toBe(starts);

    // The user speaks: tried again, and a failure now is reported.
    t.mic.voiceStart();
    expect(t.rec().startCalls).toBe(starts + 1);
    t.rec().emitError("not-allowed");
    expect(t.errors).toEqual(["not-allowed"]);
  });

  it("lets the assistant speak again when the recogniser failed during a turn", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.rec().emitError("not-allowed");
    FakeSpeechRecognition.settle();
    t.mic.voiceStop();
    expect(t.finals).toEqual([]);
    expect(t.errors).toEqual(["not-allowed"]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("reports a failure from the wait when the next turn then comes out empty", async () => {
    const t = await setup();
    t.rec().emitError("not-allowed");
    FakeSpeechRecognition.settle();
    expect(t.errors).toEqual([]);
    t.mic.voiceStart();
    t.speechEnds();
    expect(t.errors).toEqual(["not-allowed"]);
  });

  it("forgets a failure from the wait when the next turn works", async () => {
    const t = await setup();
    t.hears("hello");
    t.rec().emitError("not-allowed");
    FakeSpeechRecognition.settle();
    t.mic.voiceStart();
    // The earlier "hello" was heard by a session that is gone: this one is the user's.
    t.hears("hello are you there");
    t.speechEnds();
    expect(t.finals).toEqual(["hello are you there"]);
    t.mic.voiceStart();
    t.speechEnds();
    expect(t.errors).toEqual([]);
  });

  it("delivers a confirmed interruption even if a filler starts the moment the user stops", async () => {
    // The player starts a queued filler as soon as the speaking state is
    // released, which is before the recogniser has been stopped.
    const t = await setup({}, (speaking, player) => {
      if (!speaking && !player.isPlaying()) player.starts();
    });
    t.player.starts();
    t.mic.voiceStart();
    t.hears("wait I have a question");
    t.speechEnds();
    expect(t.finals).toEqual(["wait I have a question"]);
  });

  it("closes while the microphone is paused and listens again after", async () => {
    const t = await setup();
    t.hears("half a thought");
    t.controls.pauseMicrophone();
    FakeSpeechRecognition.settle();
    expect(t.rec().open).toBe(false);
    expect(t.finals).toEqual([]);

    await t.controls.resumeMicrophone();
    expect(t.rec().open).toBe(true);
    t.mic.voiceStart();
    t.hears("hello");
    t.speechEnds();
    expect(t.finals).toEqual(["hello"]);
  });

  it("pausing the microphone during a turn delivers nothing", async () => {
    const t = await setup();
    t.mic.voiceStart();
    t.hears("I was saying");
    t.controls.pauseMicrophone();
    FakeSpeechRecognition.settle();
    t.mic.voiceStop();
    expect(t.finals).toEqual([]);
  });

  it("clearTranscription while waiting starts a clean session", async () => {
    const t = await setup();
    t.hears("somebody far away");
    t.controls.clearTranscription();
    FakeSpeechRecognition.settle();
    t.mic.voiceStart();
    t.hears("hello");
    t.speechEnds();
    expect(t.finals).toEqual(["hello"]);
  });

  it("opens nothing after the conversation is stopped or destroyed", async () => {
    const t = await setup();
    t.player.starts(1);
    t.player.ends(1); // a look is scheduled
    t.controls.stopConversation();
    FakeSpeechRecognition.settle();
    expect(vi.getTimerCount()).toBe(0);
    const starts = t.rec().startCalls;
    vi.advanceTimersByTime(200_000);
    expect(t.rec().startCalls).toBe(starts);

    t.controls.destroy();
    expect(t.player.listenerCount()).toBe(0);
    t.player.ends();
    vi.advanceTimersByTime(200_000);
    expect(t.rec().startCalls).toBe(starts);
  });

  it("listens ahead again when startConversation is called on a live conversation", async () => {
    const t = await setup();
    await t.controls.startConversation();
    FakeSpeechRecognition.settle();
    expect(t.rec().open).toBe(true);
  });
});

describe("textAfter", () => {
  it("removes the earlier words from the start", () => {
    expect(textAfter("Dinner is ready. My name is Ravi", "dinner is ready")).toBe(
      "My name is Ravi",
    );
  });
  it("returns the text whole when it does not begin with them", () => {
    expect(textAfter("my name is Ravi", "dinner is ready")).toBe("my name is Ravi");
  });
  it("removes as many of the earlier words as are still there", () => {
    expect(textAfter("dinner", "dinner is ready")).toBe("");
    expect(textAfter("dinner was good", "dinner is ready")).toBe("was good");
  });
  it("removes earlier words by count when most match and the last were rewritten", () => {
    expect(
      textAfter("dinner is ready at two my name is Ravi", "dinner is ready at to"),
    ).toBe("my name is Ravi");
  });
  it("keeps a token that the earlier words end inside (text without spaces)", () => {
    expect(textAfter("你好世界", "你好")).toBe("你好世界");
    expect(textAfter("你好 世界", "你好")).toBe("世界");
  });
  it("returns the text whole when there were no earlier words", () => {
    expect(textAfter("  hello there ", "")).toBe("hello there");
  });
  it("works for Devanagari", () => {
    expect(textAfter("खाना तैयार है मेरा नाम रवि है", "खाना तैयार है")).toBe(
      "मेरा नाम रवि है",
    );
  });
  it("returns nothing when only the earlier words are there", () => {
    expect(textAfter("Dinner is ready.", "dinner is ready")).toBe("");
  });
});

describe('listening ahead: "always", also while the assistant speaks', () => {
  it("keeps the recogniser open when the assistant starts", async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.starts();
    expect(t.rec().stopCalls).toBe(0);
    expect(t.rec().open).toBe(true);
  });

  it("lets a single 'stop' interrupt, though it was said before the VAD reported speech", async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.hears("stop");
    vi.advanceTimersByTime(50);
    t.mic.voiceStart();
    t.speechEnds();
    expect(t.finals).toEqual(["stop"]);
  });

  it("takes no words from before the sound: they may be the assistant's own", async () => {
    const t = await setup({ listenAhead: "always" });
    // The assistant's last word, heard through the loudspeaker.
    t.hears("okay");
    vi.advanceTimersByTime(500);
    t.mic.soundStart();
    vi.advanceTimersByTime(300);
    t.mic.voiceStart();
    t.hears("okay my name is Ravi");
    t.speechEnds();
    expect(t.finals).toEqual(["my name is Ravi"]);
  });

  it("does not count what was heard before the user spoke as an interruption", async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.starts();
    t.hears("the capital of France"); // the loudspeaker, heard by the recogniser
    vi.advanceTimersByTime(900);
    t.mic.voiceStart();
    t.hears("the capital of France okay");
    t.speechEnds();
    expect(t.finals).toEqual([]); // one ordinary word: the reply carries on
  });

  it("keeps the first word of an answer given as the assistant finishes", async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.starts();
    t.player.ends();
    t.mic.voiceStart();
    t.hears("forty two");
    t.speechEnds();
    expect(t.finals).toEqual(["forty two"]);
    expect(t.rec().stopCalls).toBe(1); // only the end of the turn closed it
  });

  it("still closes while the microphone is paused", async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.starts();
    t.controls.pauseMicrophone();
    expect(t.rec().stopCalls).toBe(1);
  });
});

describe('listening ahead: "always", one stop word that the VAD does not report', () => {
  /** The assistant has been speaking for a second; the recogniser is open. */
  const speaking = async (
    config: Partial<SpeechToSpeechInitConfig> = {},
  ) => {
    const t = await setup({ listenAhead: "always" }, undefined, config);
    t.player.starts();
    vi.advanceTimersByTime(1000);
    return t;
  };
  /** The recogniser goes quiet, the hold ends, and the browser closes the session. */
  const quiet = (ms: number) => {
    vi.advanceTimersByTime(ms);
    FakeSpeechRecognition.settle();
  };
  const resumed = (t: Awaited<ReturnType<typeof setup>>) =>
    t.logs.filter((line) => line.includes("Not enough speech")).length;

  // This player cannot report its level, so the echo guard cannot tell
  // whose voice it is: the word rests on the two timing checks alone.
  // Nothing says whose "stop" it was either: another voice in the room
  // stops the assistant the same way.
  it("pauses the reply 300 ms after a lone 'stop', and ends it when nothing more is said", async () => {
    const t = await speaking();
    t.hears("stop");
    vi.advanceTimersByTime(299);
    expect(t.player.pauses).toBe(0);
    vi.advanceTimersByTime(1);
    expect(t.player.pauses).toBe(1);
    expect(t.barges).toHaveLength(0);
    quiet(499);
    expect(t.barges).toHaveLength(0);
    quiet(1); // 800 ms since the word
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop"]);
  });

  it("takes the word after earlier words and a pause, and delivers only the word", async () => {
    const t = await speaking();
    t.hears("the capital of France"); // the loudspeaker, heard by the recogniser
    vi.advanceTimersByTime(600);
    t.hears("the capital of France stop");
    quiet(300);
    expect(t.player.pauses).toBe(1);
    quiet(500);
    expect(t.finals).toEqual(["stop"]);
  });

  it("takes a Hindi stop word, and one the app added", async () => {
    const hindi = await speaking();
    hindi.hears("रुको");
    quiet(300);
    quiet(500);
    expect(hindi.finals).toEqual(["रुको"]);

    const own = await speaking({ interruptWords: ["enough"] });
    own.hears("enough");
    quiet(300);
    quiet(500);
    expect(own.finals).toEqual(["enough"]);
  });

  it("leaves an ordinary word alone", async () => {
    const t = await speaking();
    t.hears("okay");
    quiet(2000);
    expect(t.player.pauses).toBe(0);
    expect(t.barges).toHaveLength(0);
    expect(t.finals).toEqual([]);
  });

  it("leaves a stop word alone when more words follow within 300 ms", async () => {
    const t = await speaking();
    t.hears("no");
    vi.advanceTimersByTime(200);
    t.hears("no that is not what I meant"); // perhaps the assistant's own sentence
    quiet(2000);
    expect(t.player.pauses).toBe(0);
  });

  it("leaves it alone when the recogniser changes its mind within 300 ms", async () => {
    const t = await speaking();
    t.hears("stop");
    vi.advanceTimersByTime(200);
    t.hears("shop"); // not "top": that is how Chrome writes "stop", and counts
    quiet(2000);
    expect(t.player.pauses).toBe(0);
  });

  it("leaves a stop word alone that follows other words without a pause", async () => {
    const t = await speaking();
    t.hears("and the answer is");
    vi.advanceTimersByTime(200);
    t.hears("and the answer is no");
    quiet(2000);
    expect(t.player.pauses).toBe(0);
  });


  it("does nothing once the reply is over", async () => {
    const t = await speaking();
    t.player.ends();
    t.hears("stop");
    quiet(2000);
    expect(t.barges).toHaveLength(0);
    expect(t.finals).toEqual([]);

    const during = await speaking();
    during.hears("stop");
    vi.advanceTimersByTime(100);
    during.player.ends(); // over before the 300 ms are
    quiet(2000);
    expect(during.barges).toHaveLength(0);
    expect(during.finals).toEqual([]);
  });

  it("does nothing with interruptions switched off", async () => {
    const t = await speaking({ bargeIn: false });
    t.hears("stop");
    quiet(2000);
    expect(t.player.pauses + t.player.stops).toBe(0);
    expect(t.barges).toHaveLength(0);
  });

  it("removes the rest of the reply for a word said between two sentences", async () => {
    const t = await speaking();
    t.player.ends(1); // one sentence is over, the next is queued
    t.hears("stop");
    vi.advanceTimersByTime(300);
    expect(t.barges).toHaveLength(1);
    expect(t.player.queue).toBe(0);
    // Another sentence arrives from the app while the turn is open.
    t.player.enqueue();
    quiet(500);
    expect(t.finals).toEqual(["stop"]);
    expect(t.barges).toHaveLength(1); // told once
    expect(t.player.queue).toBe(0);
  });

  it("resumes the reply when the recogniser changes its mind during the hold", async () => {
    const t = await speaking();
    t.hears("stop");
    vi.advanceTimersByTime(300);
    expect(t.player.pauses).toBe(1);
    vi.advanceTimersByTime(200);
    t.hears("shop");
    quiet(799);
    expect(resumed(t)).toBe(0);
    quiet(1);
    expect(resumed(t)).toBe(1);
    expect(t.barges).toHaveLength(0);
    expect(t.finals).toEqual([]);
  });

  it("confirms 'stop' said again during the hold", async () => {
    const t = await speaking();
    t.hears("stop");
    vi.advanceTimersByTime(300);
    vi.advanceTimersByTime(300);
    t.hears("stop stop");
    quiet(800);
    expect(t.finals).toEqual(["stop stop"]);
    expect(t.barges).toHaveLength(1);
  });

  it("stops the reply at once with smartBargeIn off, and delivers the word once", async () => {
    const t = await speaking({ smartBargeIn: false });
    t.hears("stop");
    vi.advanceTimersByTime(300);
    expect(t.player.stops).toBe(1);
    expect(t.barges).toHaveLength(1);
    quiet(500);
    expect(t.finals).toEqual(["stop"]);
    expect(t.barges).toHaveLength(1);
  });

  it("hands the turn to the VAD when it reports the speaker after all", async () => {
    const t = await speaking();
    t.hears("stop");
    vi.advanceTimersByTime(300);
    vi.advanceTimersByTime(100);
    t.mic.voiceStart();
    quiet(3000); // the VAD says when this turn ends now
    expect(t.barges).toHaveLength(0);
    t.hears("stop please stop talking");
    t.speechEnds();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop please stop talking"]);
    expect(t.player.pauses).toBe(1);
  });

  it("counts the word in the VAD's own turn when the VAD reports speech while it settles", async () => {
    const t = await speaking();
    t.hears("stop");
    vi.advanceTimersByTime(280); // longer ago than the VAD's turn reaches back
    t.mic.voiceStart();
    expect(t.player.pauses).toBe(1);
    vi.advanceTimersByTime(100); // the 300 ms pass: no second turn
    expect(t.player.pauses).toBe(1);
    t.speechEnds();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop"]);
  });

  it("keeps the hold when the VAD calls a sound too short after the word was taken", async () => {
    const t = await speaking();
    t.hears("stop");
    vi.advanceTimersByTime(300);
    t.mic.soundStart();
    t.mic.misfire(); // a spoken "stop" is about as long as the VAD's minimum
    expect(resumed(t)).toBe(0);
    quiet(500);
    expect(t.finals).toEqual(["stop"]);
  });

  it("judges a word as a new utterance after the transcript was cleared", async () => {
    const t = await speaking();
    t.hears("and the answer is");
    vi.advanceTimersByTime(100);
    t.controls.clearTranscription();
    FakeSpeechRecognition.settle();
    t.hears("stop");
    quiet(300);
    expect(t.player.pauses).toBe(1);
  });

  it("forgets a word that was settling when the conversation stops, the microphone is paused, or all is destroyed", async () => {
    for (const end of ["stopConversation", "pauseMicrophone", "destroy"] as const) {
      const t = await speaking();
      t.hears("stop");
      vi.advanceTimersByTime(100);
      t.controls[end]();
      expect(() => quiet(2000)).not.toThrow();
      expect(t.player.pauses).toBe(0);
      expect(t.barges).toHaveLength(0);
    }
  });
});

describe('listening ahead: "always", a stop word as the recogniser writes it', () => {
  const speaking = async (said: string[] = []) => {
    const t = await setup({ listenAhead: "always" });
    t.player.said = said;
    t.player.starts();
    vi.advanceTimersByTime(1000);
    return t;
  };
  const quiet = (ms: number) => {
    vi.advanceTimersByTime(ms);
    FakeSpeechRecognition.settle();
  };
  const ownWord = (t: Awaited<ReturnType<typeof setup>>) =>
    t.logs.filter((line) => line.includes("the assistant said")).length;

  // Live, 20 December: Chrome wrote "top" for a "Stop" said over the assistant.
  it("takes a lone 'top': that is what Chrome writes for 'stop' said over the assistant", async () => {
    const t = await speaking();
    t.hears("top");
    quiet(299);
    expect(t.player.pauses).toBe(0);
    quiet(1);
    expect(t.player.pauses).toBe(1);
    quiet(500);
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["top"]); // as the recogniser wrote it
  });

  it("takes the words that sound the same as a stop word", async () => {
    for (const word of ["know", "nope", "weight", "hay", "paws", "bus", "नही"]) {
      const t = await speaking();
      t.hears(word);
      quiet(300);
      expect(t.player.pauses, word).toBe(1);
      quiet(500);
      expect(t.finals, word).toEqual([word]);
    }
  });

  it("confirms a pause of the VAD's for which the recogniser wrote 'top'", async () => {
    const t = await speaking();
    t.mic.voiceStart();
    expect(t.player.pauses).toBe(1);
    t.hears("top");
    vi.advanceTimersByTime(600);
    t.speechEnds();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["top"]);
  });

  it("leaves 'top' alone in a sentence, and with words after it", async () => {
    const inside = await speaking();
    inside.hears("at the top");
    quiet(2000);
    expect(inside.player.pauses).toBe(0);

    const first = await speaking();
    first.hears("top");
    vi.advanceTimersByTime(200);
    first.hears("top of the hill");
    quiet(2000);
    expect(first.player.pauses).toBe(0);
  });

  it("leaves alone a word that only looks like a stop word", async () => {
    for (const word of ["shop", "now", "note", "wade", "okay", "hmm", "tops"]) {
      const t = await speaking();
      t.hears(word);
      quiet(2000);
      expect(t.player.pauses, word).toBe(0);
      expect(t.barges, word).toHaveLength(0);
    }
  });

  // What counts as the user's stop word counts as the assistant's own too.
  it("leaves 'top' alone when the assistant has just said 'top', 'stop' or 'stopped'", async () => {
    for (const said of ["The top of the hill.", "Stop.", "Then it stopped raining."]) {
      const t = await speaking([said]);
      t.hears("top");
      quiet(2000);
      expect(t.player.pauses, said).toBe(0);
      expect(t.finals, said).toEqual([]);
      expect(ownWord(t), said).toBe(1);
    }
  });

  it("leaves 'stop' alone when the assistant has just said 'top'", async () => {
    const t = await speaking(["The top of the hill."]);
    t.hears("stop");
    quiet(2000);
    expect(t.player.pauses).toBe(0);
    expect(ownWord(t)).toBe(1);
  });

  it("leaves 'know' and 'weight' alone when the assistant has just said 'no' and 'waiting'", async () => {
    const know = await speaking(["No."]);
    know.hears("know");
    quiet(2000);
    expect(know.player.pauses).toBe(0);
    expect(ownWord(know)).toBe(1);

    const weight = await speaking(["I am waiting for the rain."]);
    weight.hears("weight");
    quiet(2000);
    expect(weight.player.pauses).toBe(0);
    expect(ownWord(weight)).toBe(1);
  });
});

describe('listening ahead: "always", a stop word said more than once', () => {
  const speaking = async (said: string[] = []) => {
    const t = await setup({ listenAhead: "always" });
    t.player.said = said;
    t.player.starts();
    vi.advanceTimersByTime(1000);
    return t;
  };
  const quiet = (ms: number) => {
    vi.advanceTimersByTime(ms);
    FakeSpeechRecognition.settle();
  };
  const ownWord = (t: Awaited<ReturnType<typeof setup>>) =>
    t.logs.filter((line) => line.includes("the assistant said")).length;

  it("takes 'stop stop' that the recogniser reports in one go", async () => {
    const t = await speaking();
    t.hears("stop stop");
    quiet(299);
    expect(t.player.pauses).toBe(0);
    quiet(1);
    expect(t.player.pauses).toBe(1);
    quiet(500);
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop stop"]);
  });

  it("takes a word said again while it settles, 300 ms after it was first reported", async () => {
    const t = await speaking();
    t.hears("stop");
    vi.advanceTimersByTime(150);
    t.hears("stop stop");
    vi.advanceTimersByTime(149);
    expect(t.player.pauses).toBe(0);
    vi.advanceTimersByTime(1);
    expect(t.player.pauses).toBe(1);
    quiet(800);
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop stop"]);
  });

  it("takes 'wait wait wait', 'no no', a word with its sound-alike, and two different stop words", async () => {
    for (const words of ["wait wait wait", "no no", "top stop", "no stop", "रुको रुको"]) {
      const t = await speaking();
      t.hears(words);
      quiet(300);
      expect(t.player.pauses, words).toBe(1);
      quiet(500);
      expect(t.barges, words).toHaveLength(1);
      expect(t.finals, words).toEqual([words]);
    }
  });

  it("leaves stop words alone when another word is among them or follows them", async () => {
    for (const words of ["stop it stop", "no no the", "wait for wait"]) {
      const t = await speaking();
      t.hears(words);
      quiet(2000);
      expect(t.player.pauses, words).toBe(0);
    }
    const t = await speaking();
    t.hears("no no");
    vi.advanceTimersByTime(200);
    t.hears("no no that is wrong"); // perhaps the assistant's own sentence
    quiet(2000);
    expect(t.player.pauses).toBe(0);
  });

  it("leaves repeats alone when they follow other words without a pause", async () => {
    const t = await speaking();
    t.hears("and the answer is");
    vi.advanceTimersByTime(200);
    t.hears("and the answer is no no");
    quiet(2000);
    expect(t.player.pauses).toBe(0);
  });

  it("leaves 'no no' alone when the assistant has just said 'No.', and takes 'no stop'", async () => {
    const own = await speaking(["No."]);
    own.hears("no no");
    quiet(2000);
    expect(own.player.pauses).toBe(0);
    expect(own.finals).toEqual([]);
    expect(ownWord(own)).toBe(1);

    const mixed = await speaking(["No."]);
    mixed.hears("no stop"); // "stop" is not the assistant's
    quiet(300);
    expect(mixed.player.pauses).toBe(1);
    quiet(500);
    expect(mixed.finals).toEqual(["no stop"]);
  });
});

describe('listening ahead: "always", a stop word the assistant has just said itself', () => {
  // This player cannot report its level, so the echo guard cannot tell
  // whose voice it is. Then the words of the clips that have just sounded
  // decide: a lone stop word among them is the assistant's own echo.
  /** The assistant has been speaking for a second; these clips sounded lately. */
  const speaking = async (said: string[]) => {
    const t = await setup({ listenAhead: "always" });
    t.player.said = said;
    t.player.starts();
    vi.advanceTimersByTime(1000);
    return t;
  };
  const quiet = (ms: number) => {
    vi.advanceTimersByTime(ms);
    FakeSpeechRecognition.settle();
  };
  const ownWord = (t: Awaited<ReturnType<typeof setup>>) =>
    t.logs.filter((line) => line.includes("the assistant said it")).length;
  const leftAlone = (t: Awaited<ReturnType<typeof setup>>) => {
    quiet(2000);
    expect(t.player.pauses).toBe(0);
    expect(t.barges).toHaveLength(0);
    expect(t.finals).toEqual([]);
    expect(ownWord(t)).toBe(1);
  };
  const taken = (t: Awaited<ReturnType<typeof setup>>, word: string) => {
    quiet(300);
    expect(t.player.pauses).toBe(1);
    quiet(500);
    expect(t.finals).toEqual([word]);
    expect(ownWord(t)).toBe(0);
  };

  it("leaves a lone 'no' alone when the reply holds a 'No.'", async () => {
    const t = await speaking(["That is a good question.", "No."]);
    t.hears("no");
    leftAlone(t);
  });

  it("looks at the clips of the last 3 s", async () => {
    const t = await speaking(["No."]);
    t.hears("no");
    quiet(300);
    expect(t.player.askedFor).toEqual([3000]);
  });

  it("leaves it alone when the reply holds a word a recogniser writes the same way", async () => {
    const know = await speaking(["I know the answer."]);
    know.hears("no");
    leftAlone(know);

    const weight = await speaking(["Your weight is fine."]);
    weight.hears("wait");
    leftAlone(weight);

    const stopped = await speaking(["It stopped raining."]);
    stopped.hears("stop");
    leftAlone(stopped);
  });

  it("leaves a Hindi stop word alone in either script", async () => {
    const latin = await speaking(["नहीं, ऐसा नहीं है।"]);
    latin.hears("nahi");
    leftAlone(latin);

    const devanagari = await speaking(["Ruko, ek minute."]);
    devanagari.hears("रुको");
    leftAlone(devanagari);
  });

  it("takes the word when the reply holds no such word", async () => {
    // "not", "snowing" and "now" are not "no".
    const t = await speaking(["It is not snowing now."]);
    t.hears("no");
    taken(t, "no");
  });

  it("takes another stop word than the one the assistant said", async () => {
    const t = await speaking(["No."]);
    t.hears("stop");
    taken(t, "stop");
  });

  it("takes the word when nothing has sounded with known words", async () => {
    const t = await speaking([]);
    t.hears("no");
    taken(t, "no");
  });

  it("takes the word with a player that does not keep track of its words", async () => {
    const t = await speaking(["No."]);
    delete (t.player as Partial<typeof t.player>).getRecentlySpokenText;
    t.hears("no");
    taken(t, "no");
  });

  it("hands the words of an app's own audio to the player", async () => {
    const t = await setup({ listenAhead: "always" });
    const audio = new Float32Array(4);
    t.controls.enqueueAudioIntoPlayer(audio, 22050, "No.");
    expect(t.player.enqueued).toEqual([[audio, 22050, "No."]]);
  });
});

describe("words that follow one another in what the assistant said", () => {
  const said = "first the sun heats the oceans and the water turns into vapour".split(" ");

  it("finds a run of two or more words, anywhere", () => {
    expect(isRunOf(["first", "the", "sun"], said)).toBe(true);
    expect(isRunOf(["into", "vapour"], said)).toBe(true);
    expect(isRunOf(said, said)).toBe(true);
  });

  it("does not take one word, words in another order, or a run with a word of the user's in it", () => {
    expect(isRunOf(["sun"], said)).toBe(false);
    expect(isRunOf(["sun", "the", "first"], said)).toBe(false);
    expect(isRunOf(["the", "sun", "wait"], said)).toBe(false);
    expect(isRunOf(["the", "oceans"], [])).toBe(false);
    expect(isRunOf([...said, "stop"], said)).toBe(false);
  });

  it("lets a longer word be one letter out, and a short one not", () => {
    expect(isRunOf(["into", "vapor"], said)).toBe(true); // one letter fewer
    expect(isRunOf(["the", "oceans", "end"], said)).toBe(false); // "and"
    expect(isRunOf(["the", "son"], said)).toBe(false);
    expect(isRunOf(["heats", "the", "motions"], said)).toBe(false); // two letters
  });

  it("takes words a recogniser writes the same way", () => {
    expect(isRunOf(["i", "no"], ["i", "know", "that"])).toBe(true);
  });
});

describe('listening ahead: "always", a pause for the assistant\'s own voice', () => {
  // The recogniser hears the loudspeaker, and something (an echo guard
  // that was fooled, a detector that took the echo for speech) has paused
  // the reply. The words heard are then the assistant's own.
  const resumed = (t: Awaited<ReturnType<typeof setup>>) =>
    t.logs.filter((line) => line.includes("Not enough speech")).length;
  const echoes = (t: Awaited<ReturnType<typeof setup>>) =>
    t.logs.filter((line) => line.includes("taken for its echo")).length;
  /** The VAD pauses the reply, the recogniser reports `heard`, the sound ends. */
  const pausedFor = async (said: string[], heard: string) => {
    const t = await setup({ listenAhead: "always" });
    t.player.said = said;
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    expect(t.player.pauses).toBe(1);
    t.hears(heard);
    vi.advanceTimersByTime(600);
    t.speechEnds();
    return t;
  };
  const REPLY = [
    "The water cycle describes how water moves around our planet.",
    "First, the sun heats the oceans and the water turns into vapour.",
  ];

  it("lets the reply carry on when the words heard are a run of its own", async () => {
    const t = await pausedFor(REPLY, "first the sun");
    expect(t.barges).toHaveLength(0);
    expect(t.finals).toEqual([]);
    expect(echoes(t)).toBe(1);
    expect(resumed(t)).toBe(1);
    expect(t.player.discards).toBe(0);
    expect(t.player.askedFor).toEqual([8000]);
  });

  it("does so for a run that goes from one clip into the next", async () => {
    const t = await pausedFor(REPLY, "our planet first the sun");
    expect(t.barges).toHaveLength(0);
    expect(echoes(t)).toBe(1);
  });

  it("is an interruption as soon as one word is not the assistant's", async () => {
    const t = await pausedFor(REPLY, "first the sun wait");
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["first the sun wait"]);
    expect(echoes(t)).toBe(0);
  });

  it("is an interruption when the user says other words", async () => {
    const t = await pausedFor(REPLY, "can you explain that again");
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["can you explain that again"]);
  });

  it("leaves a single stop word to the rules for single words", async () => {
    const t = await pausedFor(["Stop the tap.", "Then wait."], "stop");
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop"]);
  });

  it("is an interruption with a player that does not keep track of its words", async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.said = REPLY;
    delete (t.player as Partial<typeof t.player>).getRecentlySpokenText;
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    t.hears("first the sun");
    vi.advanceTimersByTime(600);
    t.speechEnds();
    expect(t.barges).toHaveLength(1);
  });

  it("keeps the recogniser open afterwards, and a real interruption still works", async () => {
    const t = await pausedFor(REPLY, "first the sun");
    expect(t.rec().open).toBe(true);
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    t.hears("first the sun no that is wrong");
    vi.advanceTimersByTime(600);
    t.speechEnds();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["no that is wrong"]);
  });
});

describe('listening ahead: "always", a pause that was not an interruption', () => {
  const resumed = (t: Awaited<ReturnType<typeof setup>>) =>
    t.logs.filter((line) => line.includes("Not enough speech")).length;
  /** The VAD pauses the reply for a sound, and the sound ends with no words. */
  const falsePause = async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    vi.advanceTimersByTime(600);
    t.speechEnds();
    expect(resumed(t)).toBe(1);
    return t;
  };

  it("keeps the recogniser open: its word for the sound may still be on the way", async () => {
    const t = await falsePause();
    expect(t.rec().stopCalls).toBe(0);
    expect(t.rec().open).toBe(true);
  });

  it("takes a 'stop' that the recogniser reports after the reply has resumed", async () => {
    const t = await falsePause();
    t.player.starts(); // the reply carries on
    vi.advanceTimersByTime(200);
    t.hears("stop");
    vi.advanceTimersByTime(300);
    expect(t.player.pauses).toBe(2);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop"]);
  });

  it("takes a late 'top', as Chrome writes 'stop'", async () => {
    const t = await falsePause();
    t.player.starts();
    vi.advanceTimersByTime(200);
    t.hears("top");
    vi.advanceTimersByTime(300);
    expect(t.player.pauses).toBe(2);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["top"]);
  });

  // People say the word again when the assistant carries on.
  it("takes a late 'stop stop stop' that the recogniser reports in one go", async () => {
    const t = await falsePause();
    t.player.starts();
    vi.advanceTimersByTime(200);
    t.hears("stop stop stop");
    vi.advanceTimersByTime(300);
    expect(t.player.pauses).toBe(2);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop stop stop"]);
  });

  it("takes a late word whose repeat is reported before the 300 ms are over", async () => {
    const t = await falsePause();
    t.player.starts();
    vi.advanceTimersByTime(200);
    t.hears("wait");
    vi.advanceTimersByTime(200);
    t.hears("wait wait");
    vi.advanceTimersByTime(100);
    expect(t.player.pauses).toBe(2);
    vi.advanceTimersByTime(800);
    FakeSpeechRecognition.settle();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["wait wait"]);
  });

  // The pause has ruled on the words heard in it. A stop word reported
  // right after is a new utterance, however soon it follows them.
  it("takes a late stop word that follows, within half a second, a word the pause has ruled on", async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    vi.advanceTimersByTime(500);
    t.hears("up"); // what the recogniser made of the first "stop"
    vi.advanceTimersByTime(100);
    t.speechEnds(); // one ordinary word: the reply carries on
    expect(resumed(t)).toBe(1);
    t.player.starts();
    vi.advanceTimersByTime(200);
    t.hears("up stop"); // the second "stop", 300 ms after "up"
    vi.advanceTimersByTime(300);
    expect(t.player.pauses).toBe(2);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop"]);
  });

  it("takes a stop word that the recogniser wrote as another word during the pause, and corrects after it", async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    vi.advanceTimersByTime(500);
    t.hears("up");
    vi.advanceTimersByTime(100);
    t.speechEnds(); // one ordinary word: the reply carries on
    t.player.starts();
    vi.advanceTimersByTime(200);
    t.hears("stop"); // the same word, written again
    vi.advanceTimersByTime(300);
    expect(t.player.pauses).toBe(2);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop"]);
  });

  it("still leaves alone a stop word that follows other words without a pause, after such a pause too", async () => {
    const t = await falsePause();
    t.player.starts();
    vi.advanceTimersByTime(200);
    t.hears("and the answer is");
    vi.advanceTimersByTime(200);
    t.hears("and the answer is no");
    vi.advanceTimersByTime(2000);
    expect(t.player.pauses).toBe(1);
    expect(t.barges).toHaveLength(0);
  });

  it("takes a late word that the recogniser reports as a settled result at once", async () => {
    const t = await falsePause();
    t.player.starts();
    vi.advanceTimersByTime(200);
    t.rec().emitStart();
    t.rec().emitResults([{ text: "Stop.", final: true }]);
    vi.advanceTimersByTime(300);
    expect(t.player.pauses).toBe(2);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["Stop."]);
  });

  it("takes a late word after the browser closed the session by itself and it was opened again", async () => {
    const t = await falsePause();
    t.player.starts();
    t.rec().emitStart();
    t.rec().emitEnd(); // Chrome ends a session that hears nothing
    vi.advanceTimersByTime(500);
    expect(t.rec().open).toBe(true);
    t.hears("stop");
    vi.advanceTimersByTime(300);
    expect(t.player.pauses).toBe(2);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.barges).toHaveLength(1);
    expect(t.finals).toEqual(["stop"]);
  });

  it("keeps the words of two such pauses out of the turn that follows", async () => {
    const t = await setup({ listenAhead: "always" });
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    t.hears("okay");
    t.speechEnds(); // one ordinary word: the reply carries on
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    t.hears("okay right");
    t.speechEnds();
    expect(resumed(t)).toBe(2);
    expect(t.finals).toEqual([]);
    t.player.ends();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    t.hears("okay right what is the time");
    t.speechEnds();
    expect(t.finals).toEqual(["what is the time"]);
  });

  it("still closes the recogniser after two minutes with no turn", async () => {
    const t = await falsePause();
    vi.advanceTimersByTime(120_000);
    expect(t.rec().stopCalls).toBe(1);
    expect(t.logs.some((line) => line.includes("No turn for two minutes"))).toBe(true);
  });

  it("restarts the recogniser as before where it does not listen through replies", async () => {
    const t = await setup();
    t.player.starts();
    vi.advanceTimersByTime(1000);
    t.mic.voiceStart();
    const stops = () =>
      FakeSpeechRecognition.instances.reduce((sum, rec) => sum + rec.stopCalls, 0);
    const before = stops();
    vi.advanceTimersByTime(600);
    t.speechEnds();
    expect(resumed(t)).toBe(1);
    expect(stops()).toBe(before + 1);
  });
});

describe("shared microphone: the recogniser listens to the VAD's stream", () => {
  it("gives the recogniser a copy of the VAD's track", async () => {
    const t = await setup();
    const given = t.rec().startTracks[0] as FakeMicTrack;
    expect(given.copyOf).toBe(t.mic.track);
    expect(t.mic.track.readyState).toBe("live");
  });

  it("lets the recogniser open the microphone itself when switched off", async () => {
    const t = await setup({ sharedMicrophone: false });
    expect(t.rec().startTracks).toEqual([undefined]);
  });

  it("lets the recogniser open the microphone itself while the VAD has none open", async () => {
    const t = await setup({ listenAhead: false });
    t.mic.track.stop();
    t.mic.voiceStart();
    expect(t.rec().startTracks).toEqual([undefined]);
  });

  it("is off by default on a phone, and can be switched on there", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131 Mobile Safari/537.36",
    );
    const byDefault = await setup({ listenAhead: true });
    expect(byDefault.rec().startTracks).toEqual([undefined]);

    const asked = await setup({ listenAhead: true, sharedMicrophone: true });
    expect((asked.rec().startTracks[0] as FakeMicTrack).copyOf).toBe(asked.mic.track);
  });

  it("does not hand over a track in manual mode", async () => {
    const t = await setup({ mode: "manual" });
    expect(t.rec().startTracks.every((track) => track === undefined)).toBe(true);
  });
});
