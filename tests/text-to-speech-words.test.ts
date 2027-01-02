import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));
vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} } }));

import { createTextToSpeechControls } from "../src/consumer/text-to-speech";
import { speechRuntime } from "../src/consumer/runtime";
import type { SharedAudioPlayer } from "../src/consumer/types";

/** A synthesiser that returns one sample for whatever it is given. */
function ready() {
  const audio = new Float32Array(1);
  speechRuntime.tts = {
    synthesize: async () => ({ audio, sampleRate: 22050 }),
  } as unknown as typeof speechRuntime.tts;
  speechRuntime.ttsReady = true;
  const enqueued: unknown[][] = [];
  const player = {
    enqueue: (...args: unknown[]) => enqueued.push(args),
  } as unknown as SharedAudioPlayer;
  return { audio, enqueued, tts: createTextToSpeechControls({ player }) };
}

afterEach(() => {
  speechRuntime.tts = null;
  speechRuntime.ttsReady = false;
});

// The player is told what each clip says, so that the conversation layer
// can tell the assistant's own "No." from the user's.
describe("text to speech: each clip is queued with its words", () => {
  it("speak() queues the audio with the text", async () => {
    const t = ready();
    await t.tts.speak("No.");
    expect(t.enqueued).toEqual([[t.audio, 22050, "No."]]);
  });

  it("speakSentences() queues each sentence with its own words", async () => {
    const t = ready();
    await t.tts.speakSentences("No. That is not right.");
    expect(t.enqueued.map((args) => args[2])).toEqual([
      "No.",
      "That is not right.",
    ]);
  });
});
