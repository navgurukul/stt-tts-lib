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
    enqueue: () => {
      player.queue += 1;
    },
    pauseKeepingPosition: () => {
      player.playing = false;
      tell(false);
    },
    discardAgentAudio: () => {
      player.queue = 0;
      player.playing = false;
    },
    discardFillers: () => {},
    discardQueuedBefore: () => {},
    stopAndClear: () => {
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
) {
  const player = fakePlayer();
  const mic = fakeVad();
  speechRuntime.stsInit = {
    stt: { mode: "vad", ...stt },
    tts: {},
  } as SpeechToSpeechInitConfig;
  speechRuntime.stt = null;
  speechRuntime.vad = mic.vad;
  const finals: string[] = [];
  const interims: string[] = [];
  const errors: string[] = [];
  const controls = createSpeechToSpeechControls(
    {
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
  return { controls, player, mic, finals, interims, errors, rec, hears, speechEnds };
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
    vi.advanceTimersByTime(900);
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
    vi.advanceTimersByTime(900);
    t.mic.voiceStart();
    t.speechEnds();
    expect(t.finals).toEqual([]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("still leaves out earlier words whose last word the recogniser rewrote", async () => {
    const t = await setup();
    t.hears("dinner is ready at to");
    vi.advanceTimersByTime(900);
    t.mic.voiceStart();
    t.hears("dinner is ready at two my name is Ravi");
    t.speechEnds();
    expect(t.finals).toEqual(["my name is Ravi"]);
  });

  it("delivers the whole text when the recogniser rewrote the earlier words from the start", async () => {
    const t = await setup();
    t.hears("dinner is ready");
    vi.advanceTimersByTime(900);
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
    vi.advanceTimersByTime(900);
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
    vi.advanceTimersByTime(900);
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
    // Taken once the recogniser has finished handing the words over.
    expect(t.rec().stopCalls).toBe(0);
    vi.advanceTimersByTime(1);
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
