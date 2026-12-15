import { describe, expect, it } from "vitest";
import { AudioPlayer } from "../src/tts/audio-player";

const clip = (id: number) => new Float32Array([id]);

/** A player that only queues: while the user is speaking nothing is played. */
function quietPlayer() {
  const player = new AudioPlayer({ autoPlay: true });
  player.setUserSpeaking(true);
  return player;
}

describe("AudioPlayer: the assistant's audio and fillers in one queue", () => {
  it("counts only the assistant's clips", () => {
    const player = quietPlayer();
    player.addAudioIntoQueue(clip(1));
    player.addAudioIntoQueue(clip(2), 22050, "filler");
    player.addAudioIntoQueue(clip(3));

    expect(player.getQueueSize()).toBe(3);
    expect(player.getAgentQueueSize()).toBe(2);
  });

  it("drops the assistant's clips wherever they are and keeps fillers in order", () => {
    const player = quietPlayer();
    const sizes: number[] = [];
    player.addQueueChangeListener((size) => sizes.push(size));
    player.addAudioIntoQueue(clip(1));
    player.addAudioIntoQueue(clip(2), 22050, "filler");
    player.addAudioIntoQueue(clip(3));
    player.addAudioIntoQueue(clip(4), 22050, "filler");

    player.discardAgentAudio();

    expect(player.getQueueSize()).toBe(2);
    expect(player.getAgentQueueSize()).toBe(0);
    expect(sizes.at(-1)).toBe(2);
  });

  it("also drops what was queued before the interruption, fillers included", () => {
    const player = quietPlayer();
    player.addAudioIntoQueue(clip(1));
    player.addAudioIntoQueue(clip(2), 22050, "filler"); // from the turn before
    player.addAudioIntoQueue(clip(3));
    player.addAudioIntoQueue(clip(4), 22050, "filler"); // for the new turn

    player.discardAgentAudio(2);

    expect(player.getQueueSize()).toBe(1);
    expect(player.getAgentQueueSize()).toBe(0);
  });

  it("treats a bad count as none", () => {
    const player = quietPlayer();
    player.addAudioIntoQueue(clip(1), 22050, "filler");
    player.discardAgentAudio(Number.NaN);
    player.discardAgentAudio(-3);
    expect(player.getQueueSize()).toBe(1);
  });

  it("does nothing to a queue of fillers", () => {
    const player = quietPlayer();
    player.addAudioIntoQueue(clip(1), 22050, "filler");
    player.discardAgentAudio();
    expect(player.getQueueSize()).toBe(1);
  });
});
