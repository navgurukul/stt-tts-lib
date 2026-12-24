import { describe, expect, it, vi } from "vitest";
import { AudioPlayer } from "../src/tts/audio-player";

const clip = (id: number) => new Float32Array([id]);

/** A player that only queues: while the user is speaking nothing is played. */
function quietPlayer() {
  const player = new AudioPlayer({ autoPlay: true });
  player.setUserSpeaking(true);
  return player;
}

class FakeAudioContext {
  static current: FakeAudioContext | null = null;
  currentTime = 0;
  state = "running";
  destination = {};
  sampleRate = 22050;
  constructor() {
    FakeAudioContext.current = this;
  }
  resume = async () => {};
  close = async () => {};
  createBuffer = (_channels: number, length: number) => {
    const data = new Float32Array(length);
    return { getChannelData: () => data };
  };
  /** Every clip started on this context, oldest first. */
  sources: Array<{ onended: null | (() => void) }> = [];
  createBufferSource = () => {
    const source = {
      buffer: null,
      onended: null as null | (() => void),
      connect() {},
      start() {},
      stop() {},
    };
    this.sources.push(source);
    return source;
  };
  createGain = () => ({ gain: { value: 1 }, connect() {} });
}

describe("AudioPlayer: pausing in the middle of a clip", () => {
  it("puts the rest of a filler back as a filler", async () => {
    (window as unknown as Record<string, unknown>).AudioContext = FakeAudioContext;
    const player = new AudioPlayer({ autoPlay: true, sampleRate: 22050 });
    player.addAudioIntoQueue(new Float32Array(22050), 22050, "filler"); // 1 s
    player.addAudioIntoQueue(new Float32Array(22050), 22050); // the reply
    await vi.waitFor(() => expect(player.isAudioPlaying()).toBe(true));
    expect(player.getQueueSize()).toBe(1);

    FakeAudioContext.current!.currentTime = 0.4;
    player.pauseKeepingPosition();

    // The unplayed 0.6 s of the filler is back at the front, still a filler.
    expect(player.getQueueSize()).toBe(2);
    expect(player.getAgentQueueSize()).toBe(1);
    player.discardAgentAudio();
    expect(player.getQueueSize()).toBe(1);
  });
});

describe("AudioPlayer: the words of what it has just played", () => {
  const playing = async (text?: string) => {
    (window as unknown as Record<string, unknown>).AudioContext = FakeAudioContext;
    const player = new AudioPlayer({ autoPlay: true, sampleRate: 22050 });
    player.addAudioIntoQueue(new Float32Array(22050), 22050, undefined, text);
    await vi.waitFor(() => expect(player.isAudioPlaying()).toBe(true));
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    return {
      player,
      ctx: FakeAudioContext.current!,
      later: (ms: number) => {
        clock += ms;
      },
    };
  };

  it("knows the words of the clip that is sounding, however long it is asked for", async () => {
    const t = await playing("No.");
    expect(t.player.getRecentlySpokenText(3000)).toEqual(["No."]);
    t.later(10_000);
    expect(t.player.getRecentlySpokenText(0)).toEqual(["No."]);
    vi.restoreAllMocks();
  });

  it("knows them for the time asked after the clip has played to its end", async () => {
    const t = await playing("No.");
    t.later(900);
    t.ctx.sources[0].onended?.();
    t.later(3000);
    expect(t.player.getRecentlySpokenText(3000)).toEqual(["No."]);
    t.later(1);
    expect(t.player.getRecentlySpokenText(3000)).toEqual([]);
    vi.restoreAllMocks();
  });

  it("counts a pause and a stop as the end of the sound", async () => {
    const paused = await playing("No.");
    paused.later(400);
    paused.player.pauseKeepingPosition();
    paused.later(3001);
    expect(paused.player.getRecentlySpokenText(3000)).toEqual([]);

    vi.restoreAllMocks();
    const stopped = await playing("Wait.");
    stopped.later(400);
    stopped.player.stop();
    stopped.later(2000);
    expect(stopped.player.getRecentlySpokenText(3000)).toEqual(["Wait."]);
    stopped.later(1001);
    expect(stopped.player.getRecentlySpokenText(3000)).toEqual([]);
    vi.restoreAllMocks();
  });

  it("keeps the words on the rest of a clip that was paused part-way", async () => {
    const t = await playing("No, that is not right.");
    t.ctx.currentTime = 0.4;
    t.player.pauseKeepingPosition();
    t.ctx.sources[0].onended?.(); // the browser reports the stopped clip
    t.later(5000);
    expect(t.player.getRecentlySpokenText(3000)).toEqual([]);
    vi.restoreAllMocks();
    await vi.waitFor(() => {
      t.player.resume();
      expect(t.player.isAudioPlaying()).toBe(true);
    });
    expect(t.player.getRecentlySpokenText(0)).toEqual(["No, that is not right."]);
  });

  it("knows nothing of a clip queued without its words", async () => {
    const t = await playing();
    expect(t.player.getRecentlySpokenText(3000)).toEqual([]);
    vi.restoreAllMocks();
  });
});

describe("AudioPlayer: the assistant's audio and fillers in one queue", () => {
  it("drops only the fillers queued after a given point", () => {
    const player = quietPlayer();
    player.addAudioIntoQueue(clip(1));
    player.addAudioIntoQueue(clip(2), 22050, "filler");
    player.addAudioIntoQueue(clip(3));
    player.addAudioIntoQueue(clip(4), 22050, "filler");

    player.discardFillers(2);

    expect(player.getQueueSize()).toBe(3);
    expect(player.getAgentQueueSize()).toBe(2);
    player.discardFillers();
    expect(player.getQueueSize()).toBe(2);
  });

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
