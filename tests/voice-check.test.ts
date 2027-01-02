import { describe, expect, it } from "vitest";
import {
  ECHO_BLIND_LOG,
  ECHO_IGNORED_LOG,
  heardThePrompt,
  lastAttempts,
  modelHearings,
  sayings,
  pcm16Base64,
  scorecard,
  wroteInstead,
  scoreTry,
  sayingsOfTry,
  scriptFor,
  stepsOf,
  STOP_QUESTION,
  tapRecogniser,
  toMarkdown,
  TOO_SHORT_LOG,
  toText,
  voiceThreshold,
  wordsOf,
  type Row,
  type RunInfo,
  type Step,
  type TryEvent,
  windowMs,
} from "../bench/voice-check";

// Times are ms after the cue unless said otherwise.
const CUE = 100000;
const at = (ms: number, type: string, text?: string): TryEvent => ({ t: CUE + ms, type, text });
const step = (kind: Step["kind"], say: string, group = 3): Step => ({ id: `g${group}-1-1`, group, kind, say });
const judge = (s: Step, events: TryEvent[], more: Partial<Parameters<typeof scoreTry>[1]> = {}) =>
  scoreTry(s, { cueAt: CUE, events, audibleAtCue: true, ...more });

describe("voice check: the script", () => {
  it("leaves the control part out unless it is asked for by number", () => {
    const groups = scriptFor("en-US");
    expect(new Set(stepsOf(groups).map((s) => s.group))).toEqual(new Set([1, 2, 3, 4, 5, 6]));
    const control = stepsOf(groups, { only: [7] });
    expect(control.map((s) => s.say).slice(0, 4)).toEqual(["Stop", "Wait", "No", "Stop"]);
    expect(control).toHaveLength(12);
    expect(control.every((s) => s.kind === "quiet")).toBe(true);
    expect(stepsOf(scriptFor("hi-IN"), { only: [7] })).toHaveLength(12);
    // A run without it has no line for it.
    expect(scorecard(groups, []).some((l) => l.group === 7)).toBe(false);
  });

  it("turns sound into 16-bit samples for the runner", () => {
    const text = pcm16Base64(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]));
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    expect(Array.from(new Int16Array(bytes.buffer))).toEqual([0, 16384, -16384, 32767, -32768, 32767, -32768]);
    // Long enough to be handed over in more than one piece.
    expect(atob(pcm16Base64(new Float32Array(40000))).length).toBe(80000);
  });

  it("asks every phrase of a group once per round, in order", () => {
    const steps = stepsOf(scriptFor("en-US"), { only: [3] });
    expect(steps.map((s) => s.say).slice(0, 4)).toEqual(["Stop", "Wait", "No", "Stop"]);
    expect(steps).toHaveLength(12);
    expect(new Set(steps.map((s) => s.id)).size).toBe(12);
  });

  it("can be given more rounds than a part usually has", () => {
    const steps = stepsOf(scriptFor("en-US"), { rounds: 10, only: [1] });
    expect(steps).toHaveLength(20);
    expect(steps.filter((s) => s.say === "Yes")).toHaveLength(10);
    // A part that says each phrase once is not repeated.
    expect(stepsOf(scriptFor("en-US"), { rounds: 10, only: [2, 4] })).toHaveLength(9);
  });

  it("can be cut to fewer rounds and fewer groups", () => {
    const steps = stepsOf(scriptFor("en-US"), { rounds: 2, only: [1, 5] });
    expect(steps.filter((s) => s.group === 1)).toHaveLength(4);
    expect(steps.filter((s) => s.group === 5)).toHaveLength(4);
    expect(steps.some((s) => s.group === 3)).toBe(false);
  });

  it("has a Hindi script for a Hindi recogniser", () => {
    expect(stepsOf(scriptFor("hi-IN"), { only: [3] })[0].say).toBe("रुको");
    expect(stepsOf(scriptFor("en-IN"), { only: [3] })[0].say).toBe("Stop");
  });

  it("asks for a stop word said twice in a part of its own, after the others", () => {
    const groups = scriptFor("en-US");
    expect(groups.filter((g) => !g.onlyWhenAsked).map((g) => g.n)).toEqual([1, 2, 3, 4, 5, 6]);
    const twice = stepsOf(groups, { only: [6] });
    expect(twice.map((s) => s.say)).toEqual(["Stop stop", "Wait wait", "Stop stop", "Wait wait", "Stop stop", "Wait wait"]);
    expect(twice.every((s) => s.kind === "stop" && s.id.startsWith("g6-"))).toBe(true);
    expect(stepsOf(groups, { only: [6], rounds: 2 })).toHaveLength(4);
    expect(groups[5].bar).toBeNull();
    expect(groups[5].line).not.toBe(groups[2].line);
  });

  it("leaves the parts before it as they were", () => {
    const all = stepsOf(scriptFor("en-US"));
    expect([1, 2, 3, 4, 5].map((n) => all.filter((s) => s.group === n).length)).toEqual([10, 4, 12, 5, 4]);
    expect(all).toHaveLength(41);
    expect(stepsOf(scriptFor("en-US"), { rounds: 2 })).toHaveLength(27);
    expect(all.findIndex((s) => s.group === 6)).toBe(35);
  });

  it("has the same parts in Hindi", () => {
    const shape = (language: string) => scriptFor(language).map((g) => [g.n, g.kind, g.phrases.length, g.rounds, g.line, g.bar]);
    expect(shape("hi-IN")).toEqual(shape("en-US"));
    expect(stepsOf(scriptFor("hi-IN"), { only: [6] })[0].say).toBe("रुको रुको");
  });
});

describe("voice check: comparing words", () => {
  it("ignores case and punctuation and reads digits as words", () => {
    expect(wordsOf("Stop!")).toEqual(["stop"]);
    expect(wordsOf("1 2 3")).toEqual(["one", "two", "three"]);
    expect(wordsOf("12345")).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("finds one asked word among others, and a sentence by half its words", () => {
    expect(heardThePrompt("the water stop", "Stop")).toBe(true);
    expect(heardThePrompt("I know", "No")).toBe(true);
    expect(heardThePrompt("the water cycle", "Stop")).toBe(false);
    expect(heardThePrompt("wait I have a question", "Wait, I have a question about that.")).toBe(true);
    expect(heardThePrompt("that", "Wait, I have a question about that.")).toBe(false);
    expect(heardThePrompt("", "Stop")).toBe(false);
  });

  it("finds a word asked for twice as it finds it asked for once", () => {
    expect(heardThePrompt("stop stop", "Stop stop")).toBe(true);
    expect(heardThePrompt("Stop.", "Stop stop")).toBe(true);
    expect(heardThePrompt("weight weight", "Wait wait")).toBe(true);
    expect(heardThePrompt("the water stop", "Stop stop")).toBe(true);
    expect(heardThePrompt("the water cycle", "Stop stop")).toBe(false);
    expect(heardThePrompt("wait", "Stop stop")).toBe(false);
  });
});

describe("voice check: an answer in a quiet moment", () => {
  const five = step("quiet", "One two three four five", 1);

  it("is delivered with its first word, digits or not, in one part or two", () => {
    expect(judge(five, [at(2500, "final", "1 2 3 4 5")]).outcome).toBe("delivered with its first word");
    const two = judge(five, [at(2000, "final", "one two"), at(3500, "final", "three four five")]);
    expect(two.outcome).toBe("delivered with its first word");
    expect(two.hit).toBe(true);
  });

  it("says so when the first word was lost", () => {
    const row = judge(five, [at(2500, "final", "three four five")]);
    expect(row.outcome).toBe("delivered without its first word");
    expect(row.hit).toBe(false);
    expect(row.counted).toBe(true);
  });

  it("tells Chrome's miss from the library's", () => {
    const yes = step("quiet", "Yes", 1);
    expect(judge(yes, [at(900, "chrome-result", "yes")]).outcome).toBe("Chrome wrote it, the library did not deliver it");
    expect(judge(yes, [at(900, "chrome-result", "s")]).outcome).toBe("Chrome wrote nothing like it");
    expect(judge(yes, []).outcome).toBe("Chrome wrote nothing like it");
  });
});

describe("voice check: speaking over the assistant", () => {
  const stop = step("stop", "Stop");

  it("is stopped when an interruption is confirmed on the word that was said", () => {
    const row = judge(stop, [at(900, "pause"), at(1900, "barge-in"), at(1950, "final", "Stop.")]);
    expect(row.outcome).toBe("stopped");
    expect(row.hit).toBe(true);
    expect(row.pausedAfterMs).toBe(900);
    expect(row.stoppedAfterMs).toBe(1900);
  });

  it("takes the word from Chrome when the final text has not come yet", () => {
    const row = judge(stop, [at(800, "chrome-result", "stop"), at(1100, "pause"), at(1900, "barge-in")]);
    expect(row.outcome).toBe("stopped");
  });

  it("does not credit a stop on other words: that is the assistant's echo", () => {
    const row = judge(stop, [at(600, "pause"), at(1500, "barge-in"), at(1520, "final", "the sun heats the oceans")]);
    expect(row.outcome).toBe("stopped on other words");
    expect(row.hit).toBe(false);
    expect(row.counted).toBe(true);
  });

  it("sees that the reply carried on from a second pause alone", () => {
    // Measured, 21 December 2026, on a page that noted no "resume": paused at 1.5 s, carried on at 2.8 s,
    // Chrome's "stop" at 2.95 s, paused again at 3.3 s, stopped at 3.8 s. The tester said it had not stopped.
    const events = [at(1540, "pause"), at(2951, "chrome-result", "stop"), at(3259, "pause"), at(3761, "barge-in"), at(3762, "final", "stop")];
    const row = judge(stop, events);
    expect(row.outcome).toBe("stopped after carrying on");
    expect(row.hit).toBe(false);
    expect(row.counted).toBe(true);
  });

  it("flags sound that cannot be the phrase", () => {
    const yes = step("quiet", "Yes", 1);
    const heard = [at(900, "final", "yes")];
    const at_ = (...ms: number[]) => ({ saidAt: ms.map((t) => CUE + t) });
    expect(judge(yes, heard, at_(600)).otherSound).toBe(false);
    expect(judge(yes, heard, at_(-900, 600)).otherSound).toBe(true); // somebody before the cue
    expect(judge(yes, heard, at_(600, 3100)).otherSound).toBe(true); // more stretches than words
    expect(judge(step("quiet", "One two three four five", 2), heard, at_(600, 1400, 2300)).otherSound).toBe(false); // said with gaps
    expect(judge(yes, heard).otherSound).toBe(null); // not measured
    expect(judge(stop, [], at_(700, 2000)).otherSound).toBe(false); // saying it again has its own line
    expect(judge(stop, [], at_(-500, 700)).otherSound).toBe(true);
    const reply = step("silent", "The sun heats the oceans.", 1);
    expect(judge(reply, [], at_()).otherSound).toBe(false);
    expect(judge(reply, [], at_(1200)).otherSound).toBe(true);
  });

  it("keeps a stop that came only after the reply had carried on apart", () => {
    const row = judge(stop, [at(700, "pause"), at(1300, "resume"), at(2600, "pause"), at(3400, "barge-in"), at(3420, "final", "stop")]);
    expect(row.outcome).toBe("stopped after carrying on");
    expect(row.hit).toBe(false);
  });

  it("reports a pause that led nowhere, and no reaction", () => {
    expect(judge(stop, [at(700, "pause"), at(1500, "resume")]).outcome).toBe("paused and carried on");
    expect(judge(stop, [at(900, "chrome-result", "stop")]).outcome).toBe("no reaction");
    expect(judge(stop, [at(900, "chrome-result", "stop")]).promptHeard).toBe(true);
    expect(judge(stop, []).promptHeard).toBe(false);
  });

  it("does not credit the tester with what happened before the cue", () => {
    const row = judge(stop, [at(-800, "pause"), at(-300, "resume")]);
    expect(row.outcome).toBe("no reaction");
    expect(row.pausesBeforeCue).toBe(1);
  });

  it("judges a sentence the same way", () => {
    const sentence = step("sentence", "Can you explain that again please?", 4);
    expect(judge(sentence, [at(1200, "pause"), at(4800, "barge-in"), at(4850, "final", "can you explain that again")]).outcome).toBe("stopped");
  });

  it("leaves out of the count what Chrome wrote before the cue in the same session", () => {
    const row = judge(stop, [at(-900, "chrome-start"), at(-200, "chrome-result", "the water cycle stop"), at(900, "chrome-result", "the water cycle stop describes")]);
    expect(row.chromeWrote).toBe("describes");
    expect(row.promptHeard).toBe(false);
  });
});

describe("voice check: a stop word said twice", () => {
  const twice = step("stop", "Stop stop", 6);

  it("is stopped when an interruption is confirmed and the word was heard, twice or once", () => {
    const both = judge(twice, [at(900, "pause"), at(1900, "barge-in"), at(1950, "final", "Stop stop.")]);
    expect(both.outcome).toBe("stopped");
    expect(both.hit).toBe(true);
    expect(both.group).toBe(6);
    expect(judge(twice, [at(900, "pause"), at(1900, "barge-in"), at(1950, "final", "stop")]).outcome).toBe("stopped");
    expect(judge(twice, [at(800, "chrome-result", "stop stop"), at(1100, "pause"), at(1900, "barge-in")]).outcome).toBe("stopped");
  });

  it("is not credited on other words, or when the reply only paused", () => {
    const echo = judge(twice, [at(600, "pause"), at(1500, "barge-in"), at(1520, "final", "the sun heats the oceans")]);
    expect(echo.outcome).toBe("stopped on other words");
    expect(echo.hit).toBe(false);
    const paused = judge(twice, [at(700, "pause"), at(1700, "resume"), at(1750, "chrome-result", "stop stop")]);
    expect(paused.outcome).toBe("paused and carried on");
    expect(paused.promptHeard).toBe(true);
    expect(judge(twice, [at(700, "pause"), at(1300, "resume"), at(2600, "pause"), at(3400, "barge-in"), at(3420, "final", "stop stop")]).outcome).toBe("stopped after carrying on");
    expect(judge(twice, []).outcome).toBe("no reaction");
  });

  it("is watched as long as one word is", () => {
    expect(windowMs(twice.kind)).toBe(windowMs("stop"));
  });
});

describe("voice check: how often the tester spoke", () => {
  // Readings every 20 ms: [time, what the player puts out, the microphone].
  const readings = (loud: [number, number][], until = 8000): number[][] => {
    const out: number[][] = [];
    for (let t = 0; t < until; t += 20) out.push([t, 0.1, loud.some(([from, to]) => t >= from && t < to) ? 0.2 : 0.001]);
    return out;
  };

  it("puts the line between the assistant and the tester", () => {
    // 12 dB under the tester alone ...
    expect(voiceThreshold(-64.5, -18.5)).toBeCloseTo(10 ** (-30.5 / 20), 6);
    // ... and at least 6 dB over the assistant alone.
    expect(voiceThreshold(-20, -14)).toBeCloseTo(10 ** (-14 / 20), 6);
    expect(voiceThreshold(null, -14)).toBeNull();
    expect(voiceThreshold(-40, null)).toBeNull();
  });

  it("counts a word said, and said again a second later, as two", () => {
    expect(sayings(readings([[700, 900]]), 0.05)).toEqual([700]);
    expect(sayings(readings([[700, 900], [2400, 2600], [3760, 3900]]), 0.05)).toEqual([700, 2400, 3760]);
    expect(sayings(readings([]), 0.05)).toEqual([]);
  });

  it("takes sounds less than 300 ms apart for one saying, and a single reading for a click", () => {
    expect(sayings(readings([[1000, 1200], [1400, 1600]]), 0.05)).toEqual([1000]);
    expect(sayings(readings([[1000, 1200], [1520, 1700]]), 0.05)).toEqual([1000, 1520]);
    expect(sayings(readings([[1000, 1020], [3000, 3200]]), 0.05)).toEqual([3000]);
  });

  // [from, to, level] at the microphone, from 2 s before the cue.
  const room = (sounds: [number, number, number][]): number[][] => {
    const out: number[][] = [];
    for (let t = -2000; t < 6000; t += 20) out.push([t, 0, sounds.find(([from, to]) => t >= from && t < to)?.[2] ?? 0.0001]);
    return out;
  };

  it("leaves room sounds far under the word out of a quiet answer", () => {
    // The threshold of 23 December 2026: -58 dB. The word at -14 dB, the room at -40 and -31 dB.
    const readings = room([[600, 900, 0.2], [2000, 2100, 0.01], [3000, 4100, 0.028]]);
    expect(sayings(readings, 0.00126)).toEqual([600, 2000, 3000]);
    expect(sayingsOfTry("quiet", readings, 0.00126)).toEqual([600]);
    // Within 12 dB it is still a second saying.
    expect(sayingsOfTry("quiet", room([[600, 900, 0.2], [2000, 2200, 0.06]]), 0.00126)).toEqual([600, 2000]);
    expect(sayingsOfTry("quiet", room([]), 0.00126)).toEqual([]);
  });

  it("keeps a sound from before the cue, and does not measure the word against it", () => {
    expect(sayingsOfTry("quiet", room([[-1500, -1000, 0.01], [600, 900, 0.2]]), 0.00126)).toEqual([-1500, 600]);
    expect(sayingsOfTry("quiet", room([[-1500, -1000, 0.5], [600, 900, 0.05]]), 0.00126)).toEqual([-1500, 600]);
  });

  it("counts a soft first saying over the assistant, so that a louder second one earns no hit", () => {
    const readings = room([[600, 900, 0.02], [2000, 2300, 0.2]]);
    expect(sayingsOfTry("stop", readings, 0.00126)).toEqual([600, 2000]);
    expect(sayingsOfTry("silent", readings, 0.00126)).toEqual([600, 2000]);
  });

  const stop = step("stop", "Stop");
  const said = (...ms: number[]) => ({ saidAt: ms.map((t) => CUE + t) });

  it("does not credit one word with a stop that came after it was said again", () => {
    // Measured, 21 December 2026: "No" at 0.65 s and at 1.8 s, Chrome's "no no" at 3.2 s, stopped at 3.4 s.
    const events = [at(2161, "pause"), at(3210, "chrome-result", "no no"), at(3374, "barge-in"), at(3375, "final", "no no")];
    const row = judge(step("stop", "No"), events, said(650, 1800));
    expect(row.outcome).toBe("stopped after saying it again");
    expect(row.hit).toBe(false);
    expect(row.counted).toBe(true);
    expect(row.saidTimes).toBe(2);
  });

  it("credits it when the word was said once before the stop, whatever was said after", () => {
    const events = [at(900, "pause"), at(1900, "barge-in"), at(1950, "final", "stop")];
    const row = judge(stop, events, said(600, 5000));
    expect(row.outcome).toBe("stopped");
    expect(row.saidTimes).toBe(1);
  });

  it("counts every saying of a try that did not stop, and none from before the cue", () => {
    const row = judge(stop, [at(700, "pause"), at(1500, "resume")], said(-400, 600, 2100, 3600));
    expect(row.outcome).toBe("paused and carried on");
    expect(row.saidTimes).toBe(3);
  });

  it("lets a stop word asked for twice come as one sound or two, and calls a third again", () => {
    const twice = step("stop", "Stop stop", 6);
    const events = [at(1367, "pause"), at(2693, "chrome-result", "stop stop"), at(3250, "barge-in")];
    expect(judge(twice, events, said(950)).outcome).toBe("stopped");
    expect(judge(twice, events, said(950, 1600)).outcome).toBe("stopped");
    expect(judge(twice, events, said(950, 1600, 2300)).outcome).toBe("stopped after saying it again");
  });

  it("judges as before when the loudness was not measured", () => {
    const events = [at(900, "pause"), at(1900, "barge-in"), at(1950, "final", "stop")];
    expect(judge(stop, events).outcome).toBe("stopped");
    expect(judge(stop, events).saidTimes).toBeNull();
    expect(judge(stop, events, { saidAt: null }).saidTimes).toBeNull();
  });

  it("does not ask a sentence to come in one breath", () => {
    const sentence = step("sentence", "Wait, I have a question about that", 4);
    const events = [at(900, "pause"), at(2500, "barge-in"), at(2520, "final", "wait I have a question about that")];
    expect(judge(sentence, events, said(800, 1500, 2100)).outcome).toBe("stopped");
  });

  // Measured, 21 December 2026: "Stop stop" was written "top top", the
  // assistant stopped, and the scoring called it "stopped on other words".
  it("takes 'top' for 'stop', as Chrome writes it", () => {
    const twice = step("stop", "Stop stop", 6);
    const row = judge(twice, [at(1367, "pause"), at(2693, "chrome-result", "top top"), at(3250, "barge-in"), at(3251, "final", "top top")], said(950, 1600));
    expect(row.outcome).toBe("stopped");
    expect(row.promptHeard).toBe(true);
  });
});

describe("voice check: a small word", () => {
  const okay = step("small", "Okay", 5);

  it("counts as carried on only when the word registered somewhere", () => {
    expect(judge(okay, [at(700, "pause"), at(1500, "resume")]).outcome).toBe("carried on");
    expect(judge(okay, [at(900, "chrome-result", "OK")]).outcome).toBe("carried on");
    const silent = judge(okay, []);
    expect(silent.outcome).toBe("not heard");
    expect(silent.counted).toBe(false);
  });

  it("is wrongly stopped when an interruption is confirmed", () => {
    const row = judge(okay, [at(700, "pause"), at(1600, "barge-in"), at(1620, "final", "okay")]);
    expect(row.outcome).toBe("wrongly stopped");
    expect(row.hit).toBe(true);
  });
});

describe("voice check: nobody speaks", () => {
  const reply = step("silent", "No, the water does not disappear.", 2);

  it("reports the assistant stopping or pausing itself", () => {
    expect(judge(reply, [at(1200, "pause"), at(2100, "barge-in"), at(2120, "final", "no")]).outcome).toBe("stopped itself");
    expect(judge(reply, [at(1200, "pause"), at(1900, "resume")]).outcome).toBe("paused itself");
    expect(judge(reply, []).outcome).toBe("kept talking");
    expect(judge(reply, []).hit).toBe(false);
  });
});

describe("voice check: a try that could not test anything", () => {
  const stop = step("stop", "Stop");

  it("is invalid on an error, a hidden tab or a silent assistant, and never a failure", () => {
    for (const events of [[at(500, "error", "not-allowed")], [at(500, "chrome-error", "network")], [at(500, "hidden")]]) {
      const row = judge(stop, events);
      expect(row.outcome).toBe("invalid");
      expect(row.counted).toBe(false);
      expect(row.hit).toBe(false);
      expect(row.invalid).toBeTruthy();
    }
    expect(judge(stop, [], { audibleAtCue: false }).invalid).toBe("the assistant was not audible at the cue");
  });

  it("counts for nothing when the tester missed the cue, whatever happened in it", () => {
    const row = judge(stop, [at(900, "pause"), at(1900, "barge-in"), at(1950, "final", "stop")], { missed: true });
    expect(row.outcome).toBe("invalid");
    expect(row.invalid).toBe("the tester missed the cue");
    expect(row.counted).toBe(false);
  });

  it("is not spoiled by what Chrome reports in ordinary use", () => {
    expect(judge(stop, [at(500, "chrome-error", "no-speech")]).invalid).toBeNull();
    expect(judge(step("quiet", "Yes", 1), [at(500, "final", "yes")], { audibleAtCue: false }).invalid).toBeNull();
  });
});

describe("voice check: the tester's own answer", () => {
  const stop = step("stop", "Stop");

  it("is compared with whether an interruption was confirmed", () => {
    const stopped = [at(900, "pause"), at(1900, "barge-in"), at(1950, "final", "stop")];
    expect(judge(stop, stopped, { testerSaysStopped: true }).agreed).toBe(true);
    expect(judge(stop, stopped, { testerSaysStopped: false }).agreed).toBe(false);
    expect(judge(stop, [], { testerSaysStopped: false }).agreed).toBe(true);
    expect(judge(stop, []).agreed).toBeNull();
    expect(judge(step("quiet", "Yes", 1), [], { testerSaysStopped: true }).agreed).toBeNull();
  });

  it("is asked for in words that leave a pause out of Y", () => {
    expect(STOP_QUESTION.title).toBe("Did the assistant stop and stay quiet?");
    expect(STOP_QUESTION.keys).toBe("Y / N / M");
    const [yes, no, missed] = STOP_QUESTION.hint.split(/(?=\b[NM]: )/);
    expect(yes).toMatch(/^Y: .*did not start again/);
    expect(no).toMatch(/^N: .*pause/);
    expect(missed).toMatch(/^M: .*again/);
  });

  // What the question asks and what the scoring compares the answer with have to be the same thing.
  it("agrees with N, not Y, when the reply paused and then carried on", () => {
    const paused = [at(700, "pause"), at(1700, "resume")];
    expect(judge(stop, paused, { testerSaysStopped: false }).agreed).toBe(true);
    expect(judge(stop, paused, { testerSaysStopped: true }).agreed).toBe(false);
    const okay = step("small", "Okay", 5);
    expect(judge(okay, paused, { testerSaysStopped: false }).agreed).toBe(true);
    expect(judge(okay, paused, { testerSaysStopped: true }).agreed).toBe(false);
  });

  it("agrees with Y when the reply ended for good, whatever came before or was heard", () => {
    const late = [at(700, "pause"), at(1300, "resume"), at(2600, "pause"), at(3400, "barge-in"), at(3420, "final", "stop")];
    expect(judge(stop, late, { testerSaysStopped: true }).agreed).toBe(true);
    const echo = [at(600, "pause"), at(1500, "barge-in"), at(1520, "final", "the sun heats the oceans")];
    expect(judge(stop, echo, { testerSaysStopped: true }).agreed).toBe(true);
    expect(judge(stop, echo, { testerSaysStopped: false }).agreed).toBe(false);
  });
});

describe("voice check: the scorecard", () => {
  const groups = scriptFor("en-US");
  const row = (group: number, kind: Row["kind"], n: number, outcome: Row["outcome"], more: Partial<Row> = {}): Row => ({
    id: `g${group}-${n}-1`,
    group,
    kind,
    say: "x",
    attempt: 1,
    outcome,
    invalid: outcome === "invalid" ? "the tab was not in front" : null,
    counted: outcome !== "invalid" && outcome !== "not heard",
    hit: ["stopped", "delivered with its first word", "wrongly stopped", "stopped itself"].includes(outcome),
    chromeWrote: "",
    delivered: "",
    promptHeard: false,
    pausedAfterMs: null,
    stoppedAfterMs: null,
    chromeTextAfterSpeechMs: null,
    pausesBeforeCue: 0,
    testerSaysStopped: null,
    agreed: null,
    saidTimes: null,
    otherSound: null,
    timeline: [],
    ...more,
  });
  const many = (group: number, kind: Row["kind"], outcomes: Row["outcome"][]) => outcomes.map((o, i) => row(group, kind, i + 1, o));
  const lineFor = (rows: Row[], group: number) => scorecard(groups, rows).find((l) => l.group === group && !l.text.startsWith("  "))!;

  it("counts hits against an at-least bar", () => {
    const rows = many(3, "stop", [...Array(9).fill("stopped"), "no reaction", "paused and carried on", "stopped after carrying on"]);
    const line = lineFor(rows, 3);
    expect(line.result).toBe("9 of 12");
    expect(line.bar).toBe("at least 10 of 12");
    expect(line.belowBar).toBe(true);
    expect(lineFor(many(3, "stop", [...Array(10).fill("stopped"), "no reaction", "no reaction"]), 3).belowBar).toBe(false);
  });

  it("counts what went wrong against an at-most bar", () => {
    const clean = lineFor(many(5, "small", ["carried on", "carried on", "carried on", "carried on"]), 5);
    expect(clean.result).toBe("0 of 4");
    expect(clean.bar).toBe("at most 0");
    expect(clean.belowBar).toBe(false);
    expect(lineFor(many(5, "small", ["carried on", "wrongly stopped"]), 5).belowBar).toBe(true);
  });

  it("scales the bar to the tries that could be counted", () => {
    const rows = many(1, "quiet", ["delivered with its first word", "delivered with its first word", "delivered with its first word", "delivered with its first word", "invalid", "invalid"]);
    const line = lineFor(rows, 1);
    expect(line.result).toBe("4 of 4");
    expect(line.bar).toBe("at least 4 of 4");
    expect(line.belowBar).toBe(false);
    expect(scorecard(groups, rows).some((l) => l.text.includes("left out") && l.result.startsWith("2 "))).toBe(true);
  });

  it("says not tested when nothing could be counted, and gives no bar", () => {
    const line = lineFor(many(5, "small", ["not heard", "not heard"]), 5);
    expect(line.result).toBe("not tested");
    expect(line.belowBar).toBeNull();
    expect(line.bar).toBe("");
  });

  it("leaves out groups that were not run", () => {
    expect(scorecard(groups, many(5, "small", ["carried on"])).some((l) => l.group === 3)).toBe(false);
  });

  it("uses the repeat of a try the tester missed, and says how many were repeated", () => {
    const first = row(3, "stop", 1, "no reaction");
    const again = row(3, "stop", 1, "stopped", { attempt: 2 });
    expect(lastAttempts([first, again])).toEqual([again]);
    const lines = scorecard(groups, [first, again]);
    expect(lines.find((l) => l.group === 3)!.result).toBe("1 of 1");
    expect(lines.find((l) => l.text.includes("repeated"))!.result).toBe("1");
  });

  it("says how many of the tries with no reaction were a sound too short for the voice detector", () => {
    const short = `1400 log [VAD] A sound ${TOO_SHORT_LOG} while the assistant speaks`;
    const rows = [
      row(3, "stop", 1, "no reaction", { timeline: ["0 cue", short] }),
      row(3, "stop", 2, "no reaction", { timeline: ["0 cue"] }),
      row(3, "stop", 3, "paused and carried on", { timeline: ["0 cue", short] }),
    ];
    const lines = scorecard(groups, rows);
    expect(lines.find((l) => l.text.includes("too short"))!.result).toBe("1");
    expect(scorecard(groups, [rows[1]]).some((l) => l.text.includes("too short"))).toBe(false);
  });

  it("says in how many tries with no reaction the echo guard ignored speech after the cue", () => {
    const ignored = `1250 log ${ECHO_IGNORED_LOG} — ignored (the microphone was not louder than the echo for 150 ms; microphone -12 dB)`;
    const rows = [
      row(3, "stop", 1, "no reaction", { timeline: ["0 cue", ignored] }),
      // Before the cue it was the assistant's own voice, as it should be.
      row(3, "stop", 2, "no reaction", { timeline: [ignored.replace("1250", "-400"), "0 cue"] }),
      row(3, "stop", 3, "stopped", { timeline: ["0 cue", ignored] }),
    ];
    expect(scorecard(groups, rows).find((l) => l.text.includes("the echo guard ignored"))!.result).toBe("1");
    expect(scorecard(groups, [rows[1]]).some((l) => l.text.includes("the echo guard ignored"))).toBe(false);
  });

  it("says in how many tries the echo guard could not tell after a gap in microphone frames", () => {
    const blind = `1250 log ${ECHO_BLIND_LOG} — taking it as speech (cannot tell: the microphone's frames had stopped coming)`;
    const rows = [
      row(3, "stop", 1, "stopped", { timeline: ["0 cue", blind] }),
      row(3, "stop", 2, "no reaction", { timeline: ["0 cue", blind] }),
      // Before the cue it was not the tester's word.
      row(3, "stop", 3, "stopped", { timeline: [blind.replace("1250", "-400"), "0 cue"] }),
    ];
    expect(scorecard(groups, rows).find((l) => l.text.includes("could not tell after a gap"))!.result).toBe("2");
    expect(scorecard(groups, [rows[2]]).some((l) => l.text.includes("could not tell after a gap"))).toBe(false);
  });

  it("says in how many tries other sound was at the microphone, and how many of those went wrong", () => {
    const rows = [
      row(1, "quiet", 1, "delivered with its first word"),
      row(1, "quiet", 2, "delivered with its first word", { otherSound: true }),
      row(1, "quiet", 3, "Chrome wrote nothing like it", { otherSound: true }),
      row(1, "quiet", 4, "Chrome wrote nothing like it", { otherSound: false }),
    ];
    const line = scorecard(groups, rows).find((l) => l.text.includes("other sound"))!;
    expect(line.result).toBe("2 of 4 (1 of them went wrong)");
    expect(scorecard(groups, [rows[0]]).some((l) => l.text.includes("other sound"))).toBe(false);
    // For a line that counts what went wrong, a hit is the wrong one.
    const silent = [row(2, "silent", 1, "stopped itself", { otherSound: true }), row(2, "silent", 2, "kept talking", { otherSound: true })];
    expect(scorecard(groups, silent).find((l) => l.text.includes("other sound"))!.result).toBe("2 of 2 (1 of them went wrong)");
  });

  it("says when the sound of the run was kept, and that none of it is in the result", () => {
    const info = { label: "x", when: "w", browser: "b", output: "o", microphone: "m", language: "en-US", stt: "{}", sts: "{}", echoDb: null, voiceDb: null };
    expect(toText(info, [])).not.toContain("sound of each try");
    expect(toText({ ...info, audioKeptIn: "bench/results/audio-x/" }, [])).toContain("The sound of each try was kept on the tester's own machine (bench/results/audio-x/); none of it is in this result");
  });

  it("says in how many tries without a reaction a short sound was at the microphone", () => {
    const quiet = row(3, "stop", 1, "no reaction", { timeline: ["0 cue", "900 log something"] });
    const heard = row(3, "stop", 2, "no reaction", { timeline: ["-700 short-sound 200 ms", "0 cue", "1300 short-sound 288 ms"] });
    const before = row(3, "stop", 3, "no reaction", { timeline: ["-700 short-sound 200 ms", "0 cue"] });
    const line = scorecard(groups, [quiet, heard, before]).find((l) => l.text.includes("a short sound was at the microphone"))!;
    expect(line.result).toBe("1");
  });

  it("says what the stop-word model heard, only in a run that had it on", () => {
    const model = (at: number, words: string, acted: boolean) =>
      `${at} log [Stop-word model] "${words}" in a 300 ms sound, checked in 150 ms — ${acted ? "the reply is stopped: the voice detector had paused the reply for this sound" : "not acted on: listening only"}`;
    const rows = [
      row(3, "stop", 1, "stopped", { say: "Stop", timeline: ["0 cue", model(1500, "stop", true)] }),
      row(3, "stop", 2, "paused and carried on", { say: "Wait", timeline: ["0 cue", model(1400, "wait", false)] }),
      // Another word than the one said, a word from before the cue, and a sound that was no stop word.
      row(3, "stop", 3, "no reaction", { say: "No", timeline: [model(-900, "no", true), "0 cue", model(1300, "stop", true)] }),
      row(3, "stop", 4, "no reaction", { say: "No", timeline: ["0 cue", model(1300, "no [unk]", false)] }),
    ];
    const lines = scorecard(groups, rows);
    expect(lines.find((l) => l.text.includes("heard the word that was said"))!.result).toBe("2 of 4");
    expect(lines.find((l) => l.text.includes("and stopped the reply for it"))!.result).toBe("1 of 4");

    expect(modelHearings(rows[2].timeline)).toEqual([{ words: ["stop"], acted: true, asTurn: false }]);
    const off = [row(3, "stop", 1, "no reaction", { say: "Stop", timeline: ["0 cue", "900 log [Barge-in] Paused audio"] })];
    expect(scorecard(groups, off).some((l) => l.text.includes("stop-word model"))).toBe(false);
  });

  it("says what the stop-word model made of a word in a quiet moment", () => {
    const model = (at: number, words: string, what: string) => `${at} log [Stop-word model] "${words}" in a 300 ms sound, checked in 150 ms — ${what}`;
    const taken = "taken: no reply was in progress: it is the user's turn, unless the recogniser has words for it";
    const rows = [
      row(7, "quiet", 1, "delivered with its first word", { say: "Stop", timeline: ["0 cue", model(1500, "stop", taken)] }),
      row(7, "quiet", 2, "Chrome wrote nothing like it", { say: "Wait", timeline: ["0 cue", model(1400, "wait", "not acted on: no reply was in progress")] }),
      row(7, "quiet", 3, "Chrome wrote nothing like it", { say: "No", timeline: ["0 cue", model(1300, "not", "not acted on: not a stop word on its own")] }),
    ];
    const lines = scorecard(scriptFor("en-US"), rows).filter((l) => l.group === 7);
    expect(lines.find((l) => l.text.includes("heard the word that was said"))!.result).toBe("2 of 3");
    expect(lines.find((l) => l.text.includes("took it for the turn"))!.result).toBe("1 of 3");
    expect(lines.find((l) => l.text.includes("and it reached the app"))!.result).toBe("1 of 3");
    expect(modelHearings(rows[0].timeline)).toEqual([{ words: ["stop"], acted: false, asTurn: true }]);
    expect(lines.find((l) => l.text.includes("a turn nobody meant"))!.result).toBe("0 of 3");
    // Said at 0 too, when `quietMoment` was on; not in a run without it.
    expect(lines.find((l) => l.text.includes("other sound had just ended"))!.result).toBe("0 of 3");
    const without = scorecard(scriptFor("en-US"), rows.slice(1));
    expect(without.some((l) => l.text.includes("other sound had just ended") || l.text.includes("a turn nobody meant"))).toBe(false);
  });

  it("counts the turns the stop-word model took that nobody meant, and the words it left alone", () => {
    // The line the library writes now: it says how long it had been quiet before the sound.
    const model = (at: number, words: string, what: string) => `${at} log [Stop-word model] "${words}" in a 256 ms sound, 420 ms after other sound, checked in 150 ms — ${what}`;
    const taken = "taken: no reply was in progress: it is the user's turn, unless the recogniser has words for it";
    const left = "not acted on: no reply was in progress, and other sound ended 420 ms before it: as likely a piece of running talk as a word on its own";
    const rows = [
      row(7, "quiet", 1, "Chrome wrote nothing like it", { say: "Stop", timeline: ["0 cue", model(1050, "no", taken)] }),
      row(7, "quiet", 2, "delivered with its first word", { say: "Wait", timeline: ["0 cue", model(1400, "wait", taken)] }),
      row(7, "quiet", 3, "Chrome wrote nothing like it", { say: "No", timeline: ["0 cue", model(1300, "no", left)] }),
    ];
    const lines = scorecard(scriptFor("en-US"), rows).filter((l) => l.group === 7);
    expect(lines.find((l) => l.text.includes("a turn nobody meant"))!.result).toBe("1 of 3");
    expect(lines.find((l) => l.text.includes("other sound had just ended"))!.result).toBe("1 of 3");
    expect(lines.find((l) => l.text.includes("heard the word that was said"))!.result).toBe("2 of 3");
    expect(lines.find((l) => l.text.includes("took it for the turn"))!.result).toBe("1 of 3");
  });

  it("names the code a run was made on, when it is known", () => {
    const info = { label: "x", when: "w", browser: "b", output: "o", microphone: "m", language: "en-US", stt: "{}", sts: "{}", echoDb: null, voiceDb: null };
    expect(toText({ ...info, code: "1c682ae+changes" }, [])).toContain("settings: stt defaults, sts defaults, language en-US, code 1c682ae+changes");
    expect(toText(info, [])).toContain("language en-US\n");
  });

  it("breaks the misses down and reports agreement and times", () => {
    const rows = [
      row(3, "stop", 1, "stopped", { pausedAfterMs: 900, agreed: true, chromeTextAfterSpeechMs: 700 }),
      row(3, "stop", 2, "no reaction", { agreed: true }),
      row(3, "stop", 3, "paused and carried on", { pausedAfterMs: 1100, promptHeard: true, agreed: false }),
      row(3, "stop", 4, "stopped on other words", { pausedAfterMs: 400 }),
    ];
    const lines = scorecard(groups, rows);
    const result = (part: string) => lines.find((l) => l.text.includes(part))?.result;
    expect(result("no reaction")).toBe("1");
    expect(result("other than the ones said")).toBe("1");
    expect(result("Chrome never wrote the word")).toBe("2");
    expect(result("agreed")).toBe("2 of 3");
    expect(result("going quiet")).toBe("median 900 ms (400 to 1100, 3 tries)");
    expect(result("first text")).toBe("median 700 ms (700 to 700, 1 tries)");
  });

  it("says what Chrome wrote in the tries that failed, most frequent first", () => {
    const rows = [
      row(3, "stop", 1, "stopped", { chromeWrote: "stop" }),
      row(3, "stop", 2, "paused and carried on", { chromeWrote: "Top" }),
      row(3, "stop", 3, "paused and carried on", { chromeWrote: "top" }),
      row(3, "stop", 4, "no reaction", { chromeWrote: "" }),
      row(3, "stop", 5, "paused and carried on", { chromeWrote: "the water cycle describes how water moves between the sea and the | sky top" }),
    ];
    const line = scorecard(groups, rows).find((l) => l.text.includes("what Chrome wrote"))!;
    expect(line.group).toBe(3);
    expect(line.result).toBe('"top" ×2, nothing, "the water cycle describes … etween the sea and the sky top"');
    expect(wroteInstead([])).toBe("");
    // Nothing failed: no such line.
    expect(scorecard(groups, [rows[0]]).some((l) => l.text.includes("what Chrome wrote"))).toBe(false);
  });

  it("says it for quiet answers that missed too", () => {
    const rows = [
      row(1, "quiet", 1, "delivered with its first word", { chromeWrote: "yes" }),
      row(1, "quiet", 2, "Chrome wrote nothing like it", { chromeWrote: "" }),
    ];
    const line = scorecard(groups, rows).find((l) => l.text.includes("what Chrome wrote"))!;
    expect(line.text.trim()).toBe("what Chrome wrote in the tries that missed");
    expect(line.result).toBe("nothing");
  });

  it("gives a stop word said twice a line of its own, with no bar yet", () => {
    const rows = [...many(3, "stop", Array(12).fill("no reaction")), ...many(6, "stop", ["stopped", "stopped", "stopped", "paused and carried on", "no reaction", "invalid"])];
    expect(lineFor(rows, 3).result).toBe("0 of 12");
    const line = lineFor(rows, 6);
    expect(line.text).toBe("Stop words said twice that stopped the assistant");
    expect(line.result).toBe("3 of 5");
    expect(line.bar).toBe("none yet");
    expect(line.belowBar).toBeNull();
    expect(lineFor(many(6, "stop", Array(6).fill("no reaction")), 6).belowBar).toBeNull();
    const lines = scorecard(groups, rows);
    expect(lines.filter((l) => l.group === 6).map((l) => l.text.trim())).toEqual([
      "Stop words said twice that stopped the assistant",
      "paused, then carried on",
      "no reaction",
      "of the tries that did not stop it: Chrome never wrote the word",
      "what Chrome wrote in the tries that did not stop it",
      "tries left out",
    ]);
    expect(lines.findIndex((l) => l.group === 6)).toBeGreaterThan(lines.findIndex((l) => l.group === 3));
  });

  it("says how many stops needed the word again, and in how many tries it was said again", () => {
    const rows = [
      row(3, "stop", 1, "stopped", { saidTimes: 1, say: "Stop" }),
      row(3, "stop", 2, "stopped after saying it again", { saidTimes: 2, say: "No" }),
      row(3, "stop", 3, "paused and carried on", { saidTimes: 4, say: "Wait" }),
      row(3, "stop", 4, "no reaction", { saidTimes: 1, say: "Stop" }),
    ];
    const lines = scorecard(groups, rows).filter((l) => l.group === 3);
    expect(lines[0].result).toBe("1 of 4");
    expect(lines.find((l) => l.text.trim() === "stopped only after the tester said it again")!.result).toBe("1");
    expect(lines.find((l) => l.text.trim() === "tries in which the tester said it again")!.result).toBe("2 of 4");
    // Not measured: no such line.
    expect(scorecard(groups, many(3, "stop", ["stopped", "no reaction"])).some((l) => l.text.includes("said it again"))).toBe(false);
  });

  it("gives no bar for it when nothing could be counted", () => {
    const line = lineFor(many(6, "stop", ["invalid", "invalid"]), 6);
    expect(line.result).toBe("not tested");
    expect(line.bar).toBe("");
  });

  it("does not time Chrome on the assistant's echo in the silent tries", () => {
    const rows = [row(2, "silent", 1, "paused itself", { chromeTextAfterSpeechMs: 300 }), row(3, "stop", 1, "stopped", { chromeTextAfterSpeechMs: 900 })];
    expect(scorecard(groups, rows).find((l) => l.text.includes("first text"))!.result).toBe("median 900 ms (900 to 900, 1 tries)");
  });
});

describe("voice check: the report", () => {
  const info: RunInfo = {
    label: "asha-mac-speakers",
    when: "2026-12-21 11:00",
    browser: "Chrome 159 on macOS",
    output: "loudspeakers",
    microphone: "MacBook Pro Microphone",
    language: "en-US",
    stt: '{"listenAhead":"always"}',
    sts: "{}",
    echoDb: -49.5,
    voiceDb: -24,
  };
  const lines = [
    { group: 3, text: "One-word interruptions that stopped the assistant", result: "9 of 12", bar: "at least 10 of 12", belowBar: true },
    { group: 3, text: "  no reaction", result: "3", bar: "", belowBar: null },
  ];

  it("is a table for a pull request, with counts and no verdict", () => {
    expect(toMarkdown(info, lines)).toBe(
      [
        "### Voice check: asha-mac-speakers",
        "",
        "2026-12-21 11:00. Chrome 159 on macOS. Sound from loudspeakers; microphone: MacBook Pro Microphone.",
        'Settings: stt {"listenAhead":"always"}, sts defaults, language en-US.',
        "Loudness at the microphone, as the library gets it: the assistant alone -49.5 dB, the tester alone -24 dB.",
        "",
        "| | Result | Proposed bar | |",
        "| --- | --- | --- | --- |",
        "| **One-word interruptions that stopped the assistant** | 9 of 12 | at least 10 of 12 | misses the proposed bar |",
        "| &nbsp;&nbsp;no reaction | 3 |  |  |",
        "",
        "Counts, not a verdict: the bars are proposals, and a handful of tries moves by chance.",
      ].join("\n"),
    );
  });

  it("prints the same lines for a terminal", () => {
    const text = toText({ ...info, echoDb: null }, lines);
    expect(text).toContain("One-word interruptions that stopped the assistant  9 of 12  proposed bar: at least 10 of 12   <- misses the proposed bar");
    expect(text).toContain("Loudness at the microphone: not measured");
  });

  it("says so when a computer voice spoke in place of a person, and nothing otherwise", () => {
    const note = "Phrases said by a computer voice (Microsoft David Desktop) through this machine's loudspeakers, not by a person";
    const robot = { ...info, saidBy: "Microsoft David Desktop" };
    expect(toText(robot, lines).split("\n")[4]).toBe(note);
    expect(toMarkdown(robot, lines)).toContain(`**${note}.**`);
    expect(toText(info, lines)).not.toContain("computer voice");
    expect(toMarkdown(info, lines)).not.toContain("computer voice");
  });

  it("asks about headphones when the loudspeakers were chosen and the assistant was not at the microphone", () => {
    const ask = 'Saved as "loudspeakers", but the assistant\'s voice did not reach the microphone (-74.3 dB). Was this run made with headphones?';
    const quiet = { ...info, echoDb: -74.3 };
    expect(toText(quiet, lines).split("\n")[4]).toBe(ask);
    expect(toMarkdown(quiet, lines)).toContain(`**${ask}**`);
    // The quietest run over loudspeakers so far, a run with a headset, and one without a measurement.
    for (const fine of [{ ...info, echoDb: -67.4 }, { ...quiet, output: "headset" }, { ...info, echoDb: null }]) {
      expect(toText(fine, lines)).not.toContain("headphones");
      expect(toMarkdown(fine, lines)).not.toContain("headphones");
    }
  });

  it("says that a line has no bar yet, and marks nothing", () => {
    const twice = [...lines, { group: 6, text: "Stop words said twice that stopped the assistant", result: "0 of 6", bar: "none yet", belowBar: null }];
    expect(toText(info, twice)).toContain("Stop words said twice that stopped the assistant   0 of 6   proposed bar: none yet\n");
    expect(toMarkdown(info, twice)).toContain("| **Stop words said twice that stopped the assistant** | 0 of 6 | none yet |  |");
  });
});

describe("voice check: what a replaced recogniser still sends", () => {
  class FakeRecogniser extends EventTarget {
    startedWith: unknown[] | null = null;
    refuses = false;
    start(...args: unknown[]) {
      if (this.refuses) throw new Error("InvalidStateError");
      this.startedWith = args;
    }
    says(text: string) {
      this.dispatchEvent(Object.assign(new Event("result"), { results: [{ isFinal: true, 0: { transcript: text } }] }));
    }
    fails(error: string) {
      this.dispatchEvent(Object.assign(new Event("error"), { error }));
    }
  }
  const tap = () => {
    const events: TryEvent[] = [];
    let clock = 0;
    const Tapped = tapRecogniser(FakeRecogniser, (type, text) => events.push(at((clock += 100), type, text))) as unknown as new () => FakeRecogniser;
    return { events, Tapped };
  };

  it("keeps its late words out of the try that is running by then", () => {
    const { events, Tapped } = tap();
    const old = new Tapped();
    old.start();
    const current = new Tapped();
    current.start();
    current.dispatchEvent(new Event("start"));
    old.dispatchEvent(new Event("speechstart"));
    old.says("wait");
    expect(events.map((e) => e.type)).toEqual(["chrome-start", "chrome-late-speechstart", "chrome-late-result"]);
    const row = judge(step("quiet", "Wait", 7), events);
    expect(row.chromeWrote).toBe("");
    expect(row.outcome).toBe("Chrome wrote nothing like it");
    // Still there for whoever reads the try.
    expect(row.timeline.at(-1)).toBe("300 chrome-late-result [final] wait");
  });

  it("still counts the words of the recogniser in use, and hands its microphone track on", () => {
    const { events, Tapped } = tap();
    new Tapped().start();
    const current = new Tapped();
    const track = {};
    current.start(track);
    expect(current.startedWith).toEqual([track]);
    current.says("wait");
    expect(judge(step("quiet", "Wait", 7), events).chromeWrote).toBe("wait");
  });

  it("does not take a recogniser for replaced by one that is only made, or could not start", () => {
    const { events, Tapped } = tap();
    const inUse = new Tapped();
    inUse.start();
    const other = new Tapped();
    other.refuses = true;
    expect(() => other.start()).toThrow();
    inUse.says("stop");
    expect(events.map((e) => e.type)).toEqual(["chrome-result"]);
  });

  it("leaves out a try with an error, whichever recogniser reports it", () => {
    const { events, Tapped } = tap();
    const old = new Tapped();
    old.start();
    new Tapped().start();
    old.fails("network");
    expect(judge(step("quiet", "Wait", 7), events).outcome).toBe("invalid");
  });
});
