import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));
vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} } }));

import { FillerManager } from "../src/tts/filler-manager";
import { AudioPlayer } from "../src/tts/audio-player";
import { internalSpeechState } from "../src/internal/speech-state";

afterEach(() => {
  AudioPlayer.getInstance().clearQueue();
  internalSpeechState.setSpeaking(false);
});

describe("fillers in the shared audio queue", () => {
  it("are marked as fillers, so an interruption keeps them", async () => {
    // The user is speaking: clips are queued, nothing plays.
    internalSpeechState.setSpeaking(true);
    const player = AudioPlayer.getInstance();
    player.setUserSpeaking(true);
    player.addAudioIntoQueue(new Float32Array([1])); // the assistant's reply

    const fillers = new FillerManager({
      enableShortFiller: true,
      shortFillerDelayMs: 0,
      completeFiller: async () => "Hmm, let me think.",
      synthesize: async () => ({
        audio: new Float32Array([2]),
        sampleRate: 22050,
      }),
    } as never);
    fillers.beginUtteranceFillers();
    fillers.updatePartialTranscript("tell me about the weather");
    await vi.waitFor(() => expect(player.getQueueSize()).toBe(2));

    expect(player.getAgentQueueSize()).toBe(1);
    player.discardAgentAudio();
    expect(player.getQueueSize()).toBe(1);
    fillers.destroy();
  });
});
