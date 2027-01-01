import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/tts/piper-synthesizer", () => ({
  TTSLogic: class {
    async initialize() {}
  },
}));

import { useSharedAudioPlayer } from "../src/consumer/shared-audio-player";
import { initializeTextToSpeech } from "../src/consumer/text-to-speech";
import { createSpeechService } from "../src/internal/speech-service";
import { AudioPlayer } from "../src/tts/audio-player";

const wasmPaths = { onnxWasm: "/ort/", piperData: "/piper.data", piperWasm: "/piper.wasm" };
const clip = () => new Float32Array([1]);

/** The rates of the clips handed to the loudspeaker, in order. */
let played: number[];

beforeEach(async () => {
  await AudioPlayer.reset();
  AudioPlayer.configure({ autoPlay: true, sampleRate: 22050, volume: 1 });
  played = [];
  vi.spyOn(AudioPlayer.prototype, "play").mockImplementation(async (_audio, rate) => {
    played.push(rate);
  });
});

afterEach(async () => {
  await AudioPlayer.reset();
});

describe("Settings for the shared player once it exists", () => {
  it("autoPlay: false keeps audio waiting until the app plays it", async () => {
    const player = useSharedAudioPlayer();
    // The React hooks do this on mount, before initialize() is called.
    expect(player.getQueueSize()).toBe(0);

    await initializeTextToSpeech({ voiceId: "amy", wasmPaths, autoPlay: false });
    player.enqueue(clip(), 22050);

    expect(played).toEqual([]);
    expect(player.getQueueSize()).toBe(1);
    player.playAudiosFromQueue();
    await player.waitUntilIdle();
    expect(played).toEqual([22050]);
  });

  it("autoPlay can be turned back on", async () => {
    const player = useSharedAudioPlayer({ autoPlay: false });
    expect(player.getQueueSize()).toBe(0);

    await initializeTextToSpeech({ voiceId: "amy", wasmPaths, autoPlay: true });
    player.enqueue(clip(), 22050);
    await player.waitUntilIdle();

    expect(played).toEqual([22050]);
  });

  it("autoPlay left out keeps what the app set on the player", async () => {
    const player = useSharedAudioPlayer({ autoPlay: false });
    expect(player.getQueueSize()).toBe(0);

    await initializeTextToSpeech({ voiceId: "amy", wasmPaths });
    await createSpeechService().initializeTTS({ voiceId: "amy" });
    player.enqueue(clip(), 22050);

    expect(played).toEqual([]);
    expect(player.getQueueSize()).toBe(1);
  });

  it("autoPlay left out plays at once when nobody changed it", async () => {
    const player = useSharedAudioPlayer();
    await initializeTextToSpeech({ voiceId: "amy", wasmPaths });
    player.enqueue(clip(), 22050);
    await player.waitUntilIdle();
    expect(played).toEqual([22050]);
  });

  it("sampleRate is used for audio queued without a rate", async () => {
    const player = useSharedAudioPlayer();
    expect(player.getQueueSize()).toBe(0);

    await initializeTextToSpeech({ voiceId: "amy", wasmPaths, sampleRate: 16000 });
    player.enqueue(clip());
    player.enqueue(clip(), 48000);
    await player.waitUntilIdle();

    expect(played).toEqual([16000, 48000]);
  });

  it("settings given before first use still apply, and survive a reset", async () => {
    AudioPlayer.configure({ autoPlay: false });
    const player = useSharedAudioPlayer();
    player.enqueue(clip(), 22050);
    expect(player.getQueueSize()).toBe(1);

    await AudioPlayer.reset();
    player.enqueue(clip(), 22050);
    expect(player.getQueueSize()).toBe(1);
    expect(played).toEqual([]);
  });
});
