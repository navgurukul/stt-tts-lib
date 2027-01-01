import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeAudioOutput,
  installFakeAudioOutput,
  settleAudio,
} from "./helpers/fake-audio-output";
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

import { speechRuntime } from "../src/consumer/runtime";
import { createSharedAudioPlayer } from "../src/consumer/shared-audio-player";
import { createSpeechToSpeechControls } from "../src/consumer/speech-to-speech";
import type { SpeechToSpeechInitConfig } from "../src/consumer/types";
import { internalSpeechState } from "../src/internal/speech-state";
import type { VADController } from "../src/stt/vad-controller";
import { AudioPlayer } from "../src/tts/audio-player";

const RATE = 22050;

/** One second of sound. Its first sample is its name; the others count up. */
const second = (name: number) =>
  Float32Array.from({ length: RATE }, (_, i) => (i === 0 ? name : i));

let endTest: Array<() => void> = [];

beforeEach(() => {
  installFakeSpeechRecognition();
  installFakeAudioOutput();
  internalSpeechState.setSpeaking(false);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  for (const end of endTest) end();
  endTest = [];
  speechRuntime.stsInit = null;
  speechRuntime.vad = null;
  speechRuntime.stt = null;
  internalSpeechState.setSpeaking(false);
});

/** The conversation layer with the real player; only the browser is a stand-in. */
async function conversation(config: Partial<SpeechToSpeechInitConfig> = {}) {
  const starts = new Set<() => void>();
  const stops = new Set<() => void>();
  speechRuntime.vad = {
    prepare: async () => {},
    start: async () => {},
    stop: () => {},
    destroy: () => {},
    isActive: () => true,
    onVoiceStart: (fn: () => void) => (starts.add(fn), () => {}),
    onVoiceStop: (fn: () => void) => (stops.add(fn), () => {}),
    onVoiceMisfire: () => () => {},
    onError: () => () => {},
  } as unknown as VADController;
  speechRuntime.stsInit = {
    tts: {},
    ...config,
    stt: { mode: "vad", listenAhead: false },
  } as SpeechToSpeechInitConfig;
  const player = createSharedAudioPlayer({ autoPlay: true, sampleRate: RATE });
  const events: string[] = [];
  const controls = createSpeechToSpeechControls(
    {
      onFinalTranscript: (text) => events.push(`final:${text}`),
      onBargeIn: () => events.push("bargeIn"),
    },
    { player },
  );
  endTest.push(() => controls.destroy());
  await controls.startConversation();
  await controls.startTranscription();
  return {
    controls,
    player,
    events,
    /** The assistant's reply: clips of one second each. */
    replies: async (...names: number[]) => {
      for (const n of names) controls.enqueueAudioIntoPlayer(second(n), RATE);
      await settleAudio();
    },
    userStarts: async () => {
      starts.forEach((fn) => fn());
      await settleAudio();
    },
    userEnds: async (text: string) => {
      FakeSpeechRecognition.last.emitStart();
      FakeSpeechRecognition.last.emitResults([{ text, final: false }]);
      stops.forEach((fn) => fn());
      FakeSpeechRecognition.settle();
      await settleAudio();
    },
  };
}

describe("a conversation with the real audio player", () => {
  it("plays a reply's clips one after the other", async () => {
    const t = await conversation();
    await t.replies(1, 2);
    expect(FakeAudioOutput.last.sounding()).toEqual([1]);

    FakeAudioOutput.last.clips[0].end();
    await settleAudio();

    expect(FakeAudioOutput.last.sounding()).toEqual([2]);
  });

  it("falls silent when interrupted, drops the reply, and plays the next one", async () => {
    const t = await conversation();
    await t.replies(1, 2);

    await t.userStarts();
    expect(FakeAudioOutput.last.sounding()).toEqual([]);
    await t.replies(3); // the old reply is still being made
    await t.userEnds("wait I have a question");

    expect(t.events).toEqual(["bargeIn", "final:wait I have a question"]);
    expect(FakeAudioOutput.last.sounding()).toEqual([]);
    expect(t.player.getQueueSize()).toBe(0);

    await t.replies(4);
    expect(FakeAudioOutput.last.sounding()).toEqual([4]);
  });

  it("goes on from the same place after a false alarm", async () => {
    const t = await conversation();
    await t.replies(1, 2);
    FakeAudioOutput.last.currentTime = 0.4;

    await t.userStarts();
    await t.userEnds("okay");

    expect(t.events).toEqual([]);
    const { clips } = FakeAudioOutput.last;
    expect(clips.map((c) => c.sounding)).toEqual([false, true]);
    expect(clips[1].samples[0]).toBe(0.4 * RATE);
    expect(clips[1].samples.length).toBe(0.6 * RATE);
    expect(t.player.getQueueSize()).toBe(1);
  });

  it("does not talk over the user when the browser opens the sound late", async () => {
    installFakeAudioOutput(true);
    const t = await conversation();
    await t.replies(1, 2);

    await t.userStarts();
    FakeAudioOutput.last.opens();
    await settleAudio();
    expect(FakeAudioOutput.last.sounding()).toEqual([]);

    await t.userEnds("wait I have a question");
    expect(FakeAudioOutput.last.clips.length).toBe(0);
    expect(t.player.getQueueSize()).toBe(0);
  });

  it("plays the whole reply after a false alarm while the sound was opening", async () => {
    installFakeAudioOutput(true);
    const t = await conversation();
    await t.replies(1, 2);

    await t.userStarts();
    FakeAudioOutput.last.opens();
    await settleAudio();
    await t.userEnds("okay");

    expect(FakeAudioOutput.last.sounding()).toEqual([1]);
    expect(FakeAudioOutput.last.clips[0].samples.length).toBe(RATE);
    expect(t.player.getQueueSize()).toBe(1);
  });
});

describe("AudioPlayer: told to stop while the browser is still opening the sound", () => {
  async function opening() {
    installFakeAudioOutput(true);
    const player = new AudioPlayer({ autoPlay: true, sampleRate: RATE });
    endTest.push(() => void player.close());
    player.addAudioIntoQueue(second(1), RATE);
    player.addAudioIntoQueue(second(2), RATE);
    await settleAudio();
    const opens = async () => {
      FakeAudioOutput.last.opens();
      await settleAudio();
    };
    return { player, opens };
  }

  it("plays the first clip once it is open", async () => {
    const { opens } = await opening();
    expect(FakeAudioOutput.last.clips.length).toBe(0);
    await opens();
    expect(FakeAudioOutput.last.sounding()).toEqual([1]);
  });

  it.each([
    ["stop()", (p: AudioPlayer) => p.stop(), 1],
    ["stopAndClearQueue()", (p: AudioPlayer) => p.stopAndClearQueue(), 0],
    ["discardAgentAudio()", (p: AudioPlayer) => p.discardAgentAudio(), 0],
    // The clip never sounded, so all of it goes back in the queue.
    ["pauseKeepingPosition()", (p: AudioPlayer) => p.pauseKeepingPosition(), 2],
  ])("%s: the clip does not sound afterwards", async (_name, tell, queued) => {
    const { player, opens } = await opening();
    tell(player);
    await opens();

    expect(FakeAudioOutput.last.clips.length).toBe(0);
    expect(player.isAudioPlaying()).toBe(false);
    expect(player.getQueueSize()).toBe(queued);
  });

  /** The user's first click on the page; `onClick` is the app's own handler. */
  async function firstClick(onClick = () => {}) {
    const button = document.body.appendChild(document.createElement("button"));
    button.addEventListener("click", onClick);
    FakeAudioOutput.last.userActive = true;
    button.click();
    button.remove();
    await settleAudio();
  }

  it("speaks at the first click what was queued before it", async () => {
    const { player } = await opening();
    await firstClick();

    expect(FakeAudioOutput.last.sounding()).toEqual([1]);
    expect(player.getQueueSize()).toBe(1);
  });

  it("stays silent when that first click is on the app's Stop button", async () => {
    const { player } = await opening();
    await firstClick(() => player.stopAndClearQueue());
    expect(FakeAudioOutput.last.clips.length).toBe(0);

    player.addAudioIntoQueue(second(3), RATE);
    await settleAudio();
    expect(FakeAudioOutput.last.sounding()).toEqual([3]);
  });

  it("stops listening for clicks once the sound is open", async () => {
    const { opens } = await opening();
    await opens();
    const resume = vi.spyOn(FakeAudioOutput.last, "resume");
    await firstClick();
    expect(resume).not.toHaveBeenCalled();
  });

  it("plays from the start when resumed before the sound is open", async () => {
    const { player, opens } = await opening();
    player.pauseKeepingPosition();
    player.resume();
    await opens();

    expect(FakeAudioOutput.last.sounding()).toEqual([1]);
    expect(player.isAudioPlaying()).toBe(true);
    expect(player.getQueueSize()).toBe(1);
  });
});
