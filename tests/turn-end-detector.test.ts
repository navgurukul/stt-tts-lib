import { describe, expect, it } from "vitest";
import {
  TurnEndDetector,
  type TurnCheckEvent,
  type TurnEndDetectorOptions,
} from "../src/stt/turn-end-detector";

const FRAME_MS = 32;
const FRAME_SAMPLES = 512;
const SPEECH = 0.9;
const SILENCE = 0.01;

type Answer = { probability: number; ms: number } | null;

function setup(options: Partial<TurnEndDetectorOptions> = {}) {
  let now = 0;
  const log: string[] = [];
  const sounds: string[] = [];
  const events: TurnCheckEvent[] = [];
  const checks: Array<{
    audio: Float32Array;
    resolve: (answer: Answer) => void;
    reject: (error: Error) => void;
  }> = [];
  const transcript: { quietMs: number | null } = { quietMs: 10_000 };

  const detector = new TurnEndDetector(
    {
      check: (audio) =>
        new Promise<Answer>((resolve, reject) => {
          checks.push({ audio, resolve, reject });
        }),
      transcriptQuietMs: () => transcript.quietMs,
      now: () => now,
      onTurnStart: () => log.push("start"),
      onTurnEnd: () => log.push("end"),
      onSoundStart: () => sounds.push("sound"),
      onMisfire: () => sounds.push("misfire"),
      onEvent: (event) => {
        events.push(event);
        if (event.type === "end") log.push(`reason:${event.reason}`);
      },
    },
    {
      pauseMs: 300,
      fallbackSilenceMs: 1200,
      threshold: 0.5,
      minSpeechMs: 400,
      positiveSpeechThreshold: 0.3,
      negativeSpeechThreshold: 0.25,
      frameMs: FRAME_MS,
      ...options,
    },
  );

  /** Feed `count` frames of the given speech probability. */
  const frames = (probability: number, count: number) => {
    for (let i = 0; i < count; i++) {
      now += FRAME_MS;
      detector.frame(probability, new Float32Array(FRAME_SAMPLES).fill(probability));
    }
  };
  /** Feed frames for about `ms` milliseconds. */
  const forMs = (probability: number, ms: number) =>
    frames(probability, Math.ceil(ms / FRAME_MS));
  /** Let a resolved check reach the detector. */
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const answer = async (value: Answer, index = checks.length - 1) => {
    checks[index].resolve(value);
    await flush();
  };
  /** The speaker starts a turn the way the VAD reports it. */
  const startTurn = (speechMs = 800) => {
    forMs(SPEECH, 416);
    detector.segmentRealStart();
    forMs(SPEECH, speechMs - 416);
  };

  /** Frames that arrive all at once: the backlog after a check. */
  const burst = (probability: number, count: number) => {
    for (let i = 0; i < count; i++) {
      detector.frame(probability, new Float32Array(FRAME_SAMPLES).fill(probability));
    }
  };
  /** Time passes with no audio processed (the model is running). */
  const block = (ms: number) => {
    now += ms;
  };

  return { detector, log, sounds, events, checks, transcript, frames, forMs, flush, answer, startTurn, block, burst };
}

describe("TurnEndDetector", () => {
  it("ends the turn soon after the model says the speaker has finished", async () => {
    const t = setup();
    t.startTurn();
    expect(t.log).toEqual(["start"]);

    t.forMs(SILENCE, 300);
    expect(t.checks.length).toBe(1);
    await t.answer({ probability: 0.93, ms: 400 });
    expect(t.log).toEqual(["start"]);

    t.frames(SILENCE, 3);
    expect(t.log).toEqual(["start", "reason:model", "end"]);
    expect(t.events[0]).toMatchObject({
      type: "check",
      probability: 0.93,
      complete: true,
      checkMs: 400,
    });
    expect(t.events[1]).toMatchObject({ type: "end", reason: "model" });

    // The VAD closes its own segment later: nothing more is reported.
    t.forMs(SILENCE, 3000);
    t.detector.segmentEnd();
    expect(t.log).toEqual(["start", "reason:model", "end"]);
  });

  it("asks the model once per pause, not on every silent frame", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 600);
    expect(t.checks.length).toBe(1);
    await t.answer({ probability: 0.1, ms: 400 });
    t.forMs(SILENCE, 900);
    expect(t.checks.length).toBe(1);
  });

  it("does not ask before the pause is long enough", () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 250);
    expect(t.checks.length).toBe(0);
  });

  it("keeps waiting when the model says the speaker has not finished", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.12, ms: 400 });
    t.forMs(SILENCE, 2500);
    expect(t.log).toEqual(["start"]);

    // The VAD's long silence window is the backstop.
    t.detector.segmentEnd();
    expect(t.log).toEqual(["start", "reason:timeout", "end"]);
    expect(t.events.at(-1)).toMatchObject({ type: "end", reason: "timeout" });
  });

  it("treats a pause and a continuation as one turn", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.2, ms: 400 });
    t.forMs(SILENCE, 500);
    t.forMs(SPEECH, 700);
    t.forMs(SILENCE, 300);
    expect(t.checks.length).toBe(2);
    await t.answer({ probability: 0.9, ms: 400 });
    t.frames(SILENCE, 3);
    expect(t.log).toEqual(["start", "reason:model", "end"]);
    // The second check heard the whole turn, pause included.
    expect(t.checks[1].audio.length).toBeGreaterThan(t.checks[0].audio.length);
  });

  it("falls back to plain silence timing when the model cannot answer", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    await t.answer(null);
    expect(t.events[0]).toMatchObject({
      type: "check",
      probability: null,
      complete: false,
    });
    t.forMs(SILENCE, 800);
    expect(t.log).toEqual(["start"]);
    t.forMs(SILENCE, 200);
    expect(t.log).toEqual(["start", "reason:fallback", "end"]);
    const end = t.events.at(-1);
    expect(end?.type === "end" && end.silenceMs).toBeGreaterThanOrEqual(1200);
  });

  it("falls back when the check throws", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    t.checks[0].reject(new Error("boom"));
    await t.flush();
    t.forMs(SILENCE, 1000);
    expect(t.log).toEqual(["start", "reason:fallback", "end"]);
  });

  it("ignores an answer that arrives after the speaker carried on", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    t.forMs(SPEECH, 200);
    await t.answer({ probability: 0.99, ms: 400 });
    t.forMs(SPEECH, 200);
    expect(t.log).toEqual(["start"]);
    expect(t.events).toEqual([]);

    // The next pause is judged afresh.
    t.forMs(SILENCE, 300);
    expect(t.checks.length).toBe(2);
  });

  it("does not end the turn on the answer alone: it waits for fresh quiet frames", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.99, ms: 400 });
    // Audio captured while the model was running shows the speaker resumed.
    t.frames(SILENCE, 2);
    t.forMs(SPEECH, 300);
    t.forMs(SILENCE, 200);
    expect(t.log).toEqual(["start"]);
  });

  it("waits out the frames that built up while the model was running", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    // The check holds the main thread for 320 ms: ten frames are not seen.
    t.block(320);
    await t.answer({ probability: 0.99, ms: 320 });
    t.burst(SILENCE, 12);
    expect(t.log).toEqual(["start"]);
    t.burst(SILENCE, 1);
    expect(t.log).toEqual(["start", "reason:model", "end"]);
  });

  it("does not wait for missed frames for ever if the browser dropped them", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    // A slow phone: the check took a second, and those frames never arrive.
    t.block(1000);
    await t.answer({ probability: 0.99, ms: 1000 });
    t.frames(SILENCE, 9);
    expect(t.log).toEqual(["start"]);
    t.frames(SILENCE, 1);
    expect(t.log).toEqual(["start", "reason:model", "end"]);
  });

  it("still opens a new turn after an early end when the silence timer is tiny", async () => {
    const t = setup({ fallbackSilenceMs: 32 });
    t.startTurn();
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.95, ms: 400 });
    t.frames(SILENCE, 3);
    expect(t.log).toEqual(["start", "reason:model", "end"]);
    // Words with ordinary gaps between them.
    for (let i = 0; i < 4; i++) {
      t.forMs(SPEECH, 130);
      t.forMs(SILENCE, 100);
    }
    expect(t.log).toEqual(["start", "reason:model", "end", "start"]);
  });

  it("hears speech that resumed while the model was running", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    t.block(320);
    await t.answer({ probability: 0.99, ms: 320 });
    // The backlog: a little more silence, then the speaker carrying on.
    t.burst(SILENCE, 4);
    t.burst(SPEECH, 6);
    t.forMs(SPEECH, 200);
    t.forMs(SILENCE, 150);
    expect(t.log).toEqual(["start"]);
  });

  it("waits for speech recognition to deliver the last words", async () => {
    const t = setup();
    t.startTurn();
    t.transcript.quietMs = 50;
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.95, ms: 400 });
    t.frames(SILENCE, 6);
    expect(t.log).toEqual(["start"]);

    t.transcript.quietMs = 360;
    t.frames(SILENCE, 1);
    expect(t.log).toEqual(["start", "reason:model", "end"]);
  });

  it("waits for a first result when the recogniser has returned nothing yet", async () => {
    const t = setup();
    t.startTurn();
    t.transcript.quietMs = null;
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.95, ms: 400 });
    t.forMs(SILENCE, 800);
    expect(t.log).toEqual(["start"]);
    // ...but never longer than the cap.
    t.forMs(SILENCE, 150);
    expect(t.log).toEqual(["start", "reason:model", "end"]);
  });

  it("stops waiting for a busy recogniser at the cap", async () => {
    const t = setup();
    t.startTurn();
    t.transcript.quietMs = 10;
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.95, ms: 400 });
    t.forMs(SILENCE, 950);
    expect(t.log).toEqual(["start", "reason:model", "end"]);
  });

  it("ends on the VAD's window if it closes while the last words are settling", async () => {
    const t = setup();
    t.startTurn();
    t.transcript.quietMs = 10;
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.95, ms: 400 });
    t.frames(SILENCE, 2);
    t.detector.segmentEnd();
    expect(t.log).toEqual(["start", "reason:timeout", "end"]);
  });

  /** A turn that the model has ended while the VAD's own segment is still open. */
  const endedEarly = async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.93, ms: 0 });
    t.frames(SILENCE, 3);
    expect(t.log).toEqual(["start", "reason:model", "end"]);
    // The VAD reports the first sound of a segment itself.
    expect(t.sounds).toEqual([]);
    return t;
  };

  it("says that a sound has begun after an early end, before the turn it opens", async () => {
    const t = await endedEarly();
    t.frames(SPEECH, 1);
    expect(t.sounds).toEqual(["sound"]);
    expect(t.log).toHaveLength(3);
    t.forMs(SPEECH, 416);
    expect(t.log.slice(3)).toEqual(["start"]);
    expect(t.sounds).toEqual(["sound"]);
  });

  it("reports a sound too short for a turn after an early end, once", async () => {
    const t = await endedEarly();
    t.forMs(SPEECH, 200);
    t.forMs(SILENCE, 3000);
    t.detector.segmentEnd();
    expect(t.sounds).toEqual(["sound", "misfire"]);
    expect(t.log).toHaveLength(3);
  });

  it("reports it when the VAD's segment ends first, and says nothing after a plain silence", async () => {
    const t = await endedEarly();
    t.forMs(SPEECH, 200);
    t.detector.segmentEnd();
    expect(t.sounds).toEqual(["sound", "misfire"]);

    const quiet = await endedEarly();
    quiet.forMs(SILENCE, 3000);
    quiet.detector.segmentEnd();
    expect(quiet.sounds).toEqual([]);
  });

  it("opens a new turn when the speaker starts again after an early end", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.95, ms: 400 });
    t.frames(SILENCE, 3);
    expect(t.log).toEqual(["start", "reason:model", "end"]);

    // A short noise is not a new turn.
    t.forMs(SPEECH, 100);
    t.forMs(SILENCE, 200);
    expect(t.log.length).toBe(3);

    // Enough speech is.
    t.forMs(SPEECH, 320);
    expect(t.log).toEqual(["start", "reason:model", "end", "start"]);
    t.forMs(SPEECH, 500);
    t.forMs(SILENCE, 300);
    expect(t.checks.length).toBe(2);
    await t.answer({ probability: 0.9, ms: 400 });
    t.frames(SILENCE, 3);
    expect(t.log).toEqual([
      "start",
      "reason:model",
      "end",
      "start",
      "reason:model",
      "end",
    ]);
  });

  it("does not let scattered noises add up to a new turn", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    await t.answer({ probability: 0.95, ms: 400 });
    t.frames(SILENCE, 3);
    expect(t.log).toEqual(["start", "reason:model", "end"]);

    for (let i = 0; i < 6; i++) {
      t.forMs(SPEECH, 100);
      t.forMs(SILENCE, 1300);
    }
    expect(t.log).toEqual(["start", "reason:model", "end"]);
  });

  it("gives the model only this turn's audio", async () => {
    const t = setup();
    // Ten seconds of something else before the turn (the assistant's voice, say).
    t.forMs(0.28, 10_000);
    t.startTurn(800);
    t.forMs(SILENCE, 300);
    const heardMs = (t.checks[0].audio.length * 1000) / 16000;
    // 800 ms of speech + 300 ms pause + 300 ms kept from before the turn.
    expect(heardMs).toBeGreaterThan(1300);
    expect(heardMs).toBeLessThan(1700);
    const event = t.checks[0].audio;
    expect(event[event.length - 1]).toBeCloseTo(SILENCE);
  });

  it("gives the model at most the last 8 seconds of a long turn", async () => {
    const t = setup();
    t.startTurn(12_000);
    t.forMs(SILENCE, 300);
    expect(t.checks[0].audio.length).toBe(128000);
    await t.answer({ probability: 0.9, ms: 400 });
    expect(t.events[0]).toMatchObject({ type: "check", audioMs: 8000 });
  });

  it("reports nothing after a reset, even if a check was running", async () => {
    const t = setup();
    t.startTurn();
    t.forMs(SILENCE, 300);
    t.detector.reset();
    await t.answer({ probability: 0.99, ms: 400 });
    t.forMs(SILENCE, 2000);
    t.detector.segmentEnd();
    expect(t.log).toEqual(["start"]);
    expect(t.events).toEqual([]);

    // It still works for the next turn.
    t.startTurn();
    expect(t.log).toEqual(["start", "start"]);
  });

  it("ignores frames and segment ends when no turn is open", () => {
    const t = setup();
    t.forMs(SPEECH, 300);
    t.forMs(SILENCE, 2000);
    t.detector.segmentEnd();
    expect(t.log).toEqual([]);
    expect(t.checks.length).toBe(0);
  });

  it("does not start the same turn twice", () => {
    const t = setup();
    t.startTurn();
    t.detector.segmentRealStart();
    expect(t.log).toEqual(["start"]);
  });

  it("works without a recogniser to wait for", async () => {
    const log: string[] = [];
    let now = 0;
    let resolveCheck: (answer: Answer) => void = () => {};
    const detector = new TurnEndDetector(
      {
        check: () => new Promise<Answer>((resolve) => (resolveCheck = resolve)),
        now: () => now,
        onTurnStart: () => log.push("start"),
        onTurnEnd: () => log.push("end"),
      },
      {
        pauseMs: 300,
        fallbackSilenceMs: 1200,
        threshold: 0.5,
        minSpeechMs: 400,
        positiveSpeechThreshold: 0.3,
        negativeSpeechThreshold: 0.25,
        frameMs: FRAME_MS,
      },
    );
    const feed = (probability: number, count: number) => {
      for (let i = 0; i < count; i++) {
        now += FRAME_MS;
        detector.frame(probability, new Float32Array(FRAME_SAMPLES));
      }
    };
    feed(SPEECH, 13);
    detector.segmentRealStart();
    feed(SILENCE, 10);
    resolveCheck({ probability: 0.9, ms: 1 });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    feed(SILENCE, 3);
    expect(log).toEqual(["start", "end"]);
  });
});
