import { describe, expect, it } from "vitest";
import { ShortSoundWatcher, type ShortSound } from "../src/stt/short-sound";

/** 32 ms frames, as the voice detector gets them. Each frame holds its own number, so a piece can be read back. */
function feeder(watcher = new ShortSoundWatcher()) {
  let n = 0;
  const sounds: ShortSound[] = [];
  const feed = (count: number, speech: boolean) => {
    for (let i = 0; i < count; i++) {
      n += 1;
      const sound = watcher.push(new Float32Array(512).fill(n), speech, n * 32);
      if (sound) sounds.push(sound);
    }
  };
  /** The numbers of the frames a piece is made of, first and last. */
  const span = (audio: Float32Array) => [audio[0], audio[audio.length - 1], audio.length / 512];
  return { watcher, feed, sounds, span, frames: () => n };
}

describe("short sounds: when one is reported", () => {
  it("reports a sound once 8 quiet frames follow it", () => {
    const { feed, sounds } = feeder();
    feed(20, false);
    feed(10, true);
    feed(7, false);
    expect(sounds).toHaveLength(0); // 224 ms of quiet is not yet a pause
    feed(1, false);
    expect(sounds).toHaveLength(1);
    expect(sounds[0].soundMs).toBe(320);
    expect(sounds[0].speechMs).toBe(320);
    expect(sounds[0].startedAt).toBe(21 * 32);
    expect(sounds[0].endedAt).toBe(38 * 32);
  });

  it("says how long it was quiet before a sound began", () => {
    const { feed, sounds, watcher } = feeder();
    feed(20, false);
    feed(10, true);
    feed(8, false);
    // Nothing had been called speech before the first sound.
    expect(sounds[0].quietBeforeMs).toBeNull();

    feed(12, false); // 20 quiet frames in all since the first sound's last speech frame
    feed(5, true);
    feed(8, false);
    expect(sounds[1].quietBeforeMs).toBe(20 * 32);

    // A sound too long to be a short one is not reported, and the quiet is still counted from its end.
    feed(60, true);
    feed(10, false);
    expect(sounds).toHaveLength(2);
    feed(5, true);
    feed(8, false);
    expect(sounds[2].quietBeforeMs).toBe(10 * 32);

    // After a clear, what came before belongs to nothing.
    watcher.clear();
    feed(5, true);
    feed(8, false);
    expect(sounds[3].quietBeforeMs).toBeNull();
  });

  it("hands over the sound with 0.3 s from before it and the quiet that ended it", () => {
    const { feed, sounds, span } = feeder();
    feed(20, false);
    feed(10, true); // frames 21 to 30
    feed(8, false); // frames 31 to 38
    // 0.3 s is 4,800 samples: 9 frames and a bit. The piece starts inside frame 11.
    const audio = sounds[0].audio;
    expect(audio.length).toBe(4800 + 18 * 512);
    expect(audio[0]).toBe(11);
    expect(audio[4800 - 1]).toBe(20);
    expect(audio[4800]).toBe(21);
    expect(span(audio)[1]).toBe(38);
  });

  it("gives what there is when the sound came before 0.3 s had been kept", () => {
    const { feed, sounds } = feeder();
    feed(2, false);
    feed(5, true);
    feed(8, false);
    expect(sounds[0].audio.length).toBe(15 * 512);
    expect(sounds[0].audio[0]).toBe(1);
  });

  it("takes two words with a short gap as one sound", () => {
    const { feed, sounds } = feeder();
    feed(15, false);
    feed(8, true);
    feed(6, false); // 192 ms: "stop ... stop"
    feed(8, true);
    feed(8, false);
    expect(sounds).toHaveLength(1);
    expect(sounds[0].soundMs).toBe(22 * 32);
    expect(sounds[0].speechMs).toBe(16 * 32);
  });

  it("reports two sounds that have a pause between them", () => {
    const { feed, sounds } = feeder();
    feed(10, true);
    feed(8, false);
    feed(5, false);
    feed(6, true);
    feed(8, false);
    expect(sounds.map((s) => s.soundMs)).toEqual([320, 192]);
    expect(sounds[1].startedAt).toBe(24 * 32);
  });

  it("does not report a click: under 0.1 s of speech", () => {
    const { feed, sounds } = feeder();
    feed(10, false);
    feed(2, true);
    feed(8, false);
    feed(3, true); // 96 ms
    feed(8, false);
    expect(sounds).toHaveLength(0);
    feed(4, true); // 128 ms
    feed(8, false);
    expect(sounds).toHaveLength(1);
  });

  it("does not report a sound longer than 1.5 s, and is ready for the next", () => {
    const { feed, sounds } = feeder();
    feed(47, true); // 1,504 ms
    feed(8, false);
    expect(sounds).toHaveLength(0);
    feed(46, true); // 1,472 ms
    feed(8, false);
    expect(sounds).toHaveLength(1);
    expect(sounds[0].soundMs).toBe(46 * 32);
  });

  it("measures the length to the last speech frame, not to the end of the quiet", () => {
    const { feed, sounds } = feeder();
    feed(44, true);
    feed(3, false);
    feed(1, true); // 48 frames with the gap: 1,536 ms
    feed(8, false);
    expect(sounds).toHaveLength(0);
  });
});

describe("short sounds: what is kept", () => {
  it("keeps 2.5 s and no more, in whole frames", () => {
    const { watcher, feed, span } = feeder();
    feed(200, false);
    const all = watcher.recent(10000);
    // 2.5 s is 78.1 frames: 79 are kept, so that 2.5 s is always there.
    expect(span(all)).toEqual([122, 200, 79]);
    expect(span(watcher.recent(64))).toEqual([199, 200, 2]);
  });

  it("gives a piece that is whole after the kept sound has turned over many times", () => {
    const { feed, sounds } = feeder();
    feed(500, false);
    feed(12, true);
    feed(8, false);
    const audio = sounds[0].audio;
    for (let i = 1; i < audio.length; i++) {
      const step = audio[i] - audio[i - 1];
      expect(step === 0 || step === 1).toBe(true);
    }
    expect(audio[audio.length - 1]).toBe(520);
  });

  it("hands over a copy: later frames do not change a piece already given", () => {
    const { watcher, feed, sounds } = feeder();
    feed(10, true);
    feed(8, false);
    const before = Array.from(sounds[0].audio.slice(0, 8));
    feed(300, false);
    watcher.clear();
    expect(Array.from(sounds[0].audio.slice(0, 8))).toEqual(before);
  });

  it("forgets the kept sound and an open sound when cleared", () => {
    const { watcher, feed, sounds } = feeder();
    feed(30, false);
    feed(6, true);
    watcher.clear();
    expect(watcher.recent(2500).length).toBe(0);
    feed(8, false); // would have ended the sound
    expect(sounds).toHaveLength(0);
    feed(6, true);
    feed(8, false);
    // Nothing from before the clearing is in the piece.
    expect(sounds[0].audio[0]).toBe(37);
  });

  it("ignores an empty frame", () => {
    const watcher = new ShortSoundWatcher();
    expect(watcher.push(new Float32Array(0), true, 1)).toBeNull();
    expect(watcher.recent(1000).length).toBe(0);
  });

  it("takes its limits from options", () => {
    const { feed, sounds } = feeder(new ShortSoundWatcher({ quietMs: 96, leadInMs: 0, minSpeechMs: 32, maxSoundMs: 200 }));
    feed(5, false);
    feed(1, true);
    feed(3, false);
    expect(sounds).toHaveLength(1);
    expect(sounds[0].audio.length).toBe(4 * 512);
  });
});
