import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error a plain script of the bench, without types
import { audioFolder, cleanName, saveClips, setAsideEarlierRun, wavBytes } from "../bench/voice-audio.mjs";

const pcm = (...samples: number[]) => Buffer.from(new Int16Array(samples).buffer).toString("base64");
const everything = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? everything(path.join(dir, e.name)).map((f) => `${e.name}/${f}`) : [e.name]));

describe("voice check: keeping the sound of a run", () => {
  let results = "";
  beforeEach(() => {
    results = fs.mkdtempSync(path.join(os.tmpdir(), "voice-audio-"));
  });
  afterEach(() => {
    fs.rmSync(results, { recursive: true, force: true });
  });

  it("writes nothing at all when the flag was not typed", () => {
    expect(saveClips(null, [{ name: "g3-1-1-try1-stop-whole", sampleRate: 16000, pcm16: pcm(1, 2, 3) }])).toEqual([]);
    expect(everything(results)).toEqual([]);
  });

  it("writes into the run's own folder and nowhere else", () => {
    const folder = audioFolder(results, "asha-mac");
    expect(path.relative(results, folder)).toBe("audio-asha-mac");
    const written = saveClips(folder, [
      { name: "g3-1-1-try1-stop-whole", sampleRate: 16000, pcm16: pcm(1, -2, 3) },
      { name: "g3-1-1-try1-stop-sound1", sampleRate: 16000, pcm16: pcm(4, 5) },
    ]);
    expect(written).toEqual(["g3-1-1-try1-stop-whole.wav", "g3-1-1-try1-stop-sound1.wav"]);
    expect(everything(results).sort()).toEqual(["audio-asha-mac/g3-1-1-try1-stop-sound1.wav", "audio-asha-mac/g3-1-1-try1-stop-whole.wav"]);
  });

  it("cannot be talked out of that folder by a name", () => {
    const folder = audioFolder(results, "../../elsewhere");
    expect(path.dirname(folder)).toBe(results);
    saveClips(folder, [{ name: "../../../up", sampleRate: 16000, pcm16: pcm(1, 2) }, { name: "a/b\\c", sampleRate: 16000, pcm16: pcm(1, 2) }]);
    for (const file of everything(results)) expect(file.startsWith("audio-elsewhere/")).toBe(true);
    expect(everything(results)).toHaveLength(2);
    expect(cleanName("..")).toBe("clip");
  });

  it("writes a WAV file a player can read: 16 kHz, mono, 16 bits", () => {
    const bytes: Buffer = wavBytes(new Int16Array([0, 1000, -1000, 32767]), 16000);
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(bytes.toString("ascii", 8, 16)).toBe("WAVEfmt ");
    expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8);
    expect(bytes.readUInt16LE(20)).toBe(1);
    expect(bytes.readUInt16LE(22)).toBe(1);
    expect(bytes.readUInt32LE(24)).toBe(16000);
    expect(bytes.readUInt16LE(34)).toBe(16);
    expect(bytes.readUInt32LE(40)).toBe(8);
    expect(bytes.readInt16LE(46)).toBe(1000);
    expect(bytes.readInt16LE(48)).toBe(-1000);
  });

  it("keeps an earlier run with the same label apart, and deletes nothing", () => {
    const folder = audioFolder(results, "k7");
    expect(setAsideEarlierRun(null)).toBeNull();
    expect(setAsideEarlierRun(folder)).toBeNull();
    const names: string[] = [];
    for (const name of ["first", "second", "third"]) {
      const aside = setAsideEarlierRun(folder);
      if (aside) names.push(aside);
      saveClips(folder, [{ name, sampleRate: 16000, pcm16: pcm(1, 2) }]);
      // The same time on each, so the names would collide.
      fs.utimesSync(folder, new Date(0), new Date(0));
    }
    expect(names).toEqual(["audio-k7-earlier-19700101T000000", "audio-k7-earlier-19700101T000000-2"]);
    expect(everything(results).sort()).toEqual([`${names[0]}/first.wav`, `${names[1]}/second.wav`, "audio-k7/third.wav"].sort());
  });

  it("leaves out a clip with no sound in it", () => {
    const folder = audioFolder(results, "x");
    expect(saveClips(folder, [{ name: "empty", sampleRate: 16000, pcm16: "" }])).toEqual([]);
    expect(saveClips(folder, [])).toEqual([]);
  });
});
