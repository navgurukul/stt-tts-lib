import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error a plain script, no types
import { ITEMS, installedVoices, makeClips, matchingVoices, wavInfo } from "../bench/make-clips-mac.mjs";

type Entry = { id: string; file: string; kind: string; voice: string; text: string; words?: unknown };

/**
 * A stand-in for macOS' `say`: lists two voices, and writes a WAV file the
 * way `say` does, with another chunk before the sound. STUB_RATE and
 * STUB_SECONDS change what it writes; every call is noted in STUB_LOG.
 */
const STUB = `
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "-v" && args[1] === "?") {
  console.log("Daniel              en_GB    # Hello! My name is Daniel.");
  console.log("Samantha            en_US    # Hello! My name is Samantha.");
  console.log("Eddy (English (UK)) en_GB    # Hello! My name is Eddy.");
  console.log("Flo (English (UK))  en_GB    # Hello! My name is Flo.");
  console.log("Flo (English (US))  en_US    # Hello! My name is Flo.");
  process.exit(0);
}
const rate = Number(process.env.STUB_RATE || 16000);
const frames = Math.round(rate * Number(process.env.STUB_SECONDS || 0.5));
const head = Buffer.alloc(12 + 24 + 8 + 6 + 8);
head.write("RIFF", 0); head.writeUInt32LE(head.length - 8 + frames * 2, 4); head.write("WAVE", 8);
head.write("fmt ", 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
head.write("FLLR", 36); head.writeUInt32LE(6, 40);
head.write("data", 50); head.writeUInt32LE(frames * 2, 54);
fs.writeFileSync(args[args.indexOf("-o") + 1], Buffer.concat([head, Buffer.alloc(frames * 2, 1)]));
`;

let dir: string;
let say: string[];
const quiet = () => {};
const meta = (): Entry[] => JSON.parse(fs.readFileSync(path.join(dir, "clips", "meta.json"), "utf8"));
const calls = (): string[][] =>
  fs.readFileSync(process.env.STUB_LOG!, "utf8").trim().split("\n").map((line) => JSON.parse(line));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "make-clips-"));
  const stub = path.join(dir, "say-stub.mjs");
  fs.writeFileSync(stub, STUB);
  say = [process.execPath, stub];
  process.env.STUB_LOG = path.join(dir, "calls.log");
  delete process.env.STUB_RATE;
  delete process.env.STUB_SECONDS;
});

afterEach(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  // makeClips blocks while it runs. Without a pause between tests the worker
  // cannot read vitest's answers, and after a minute vitest gives up on it
  // (Timeout calling "onTaskUpdate") although every test passed.
  await new Promise((resolve) => setImmediate(resolve));
});

describe("bench clips on macOS: the list", () => {
  it("is the list of the Windows script, in the same order", () => {
    const ps1 = fs.readFileSync(path.resolve("bench", "make-clips.ps1"), "utf8");
    const windows = [...ps1.matchAll(/@\{ id="([^"]+)"; kind="([^"]+)"; text="([^"]+)" \}/g)].map(
      ([, id, kind, text]) => ({ id, kind, text }),
    );
    expect(windows.length).toBe(27);
    expect(ITEMS).toEqual(windows);
  });
});

// Each of these starts the stand-in for `say` up to fifty times, which
// takes longer than the usual five seconds on a slow or busy machine.
const SLOW = 60_000;

describe("bench clips on macOS: making them", { timeout: SLOW }, () => {
  it("writes every clip for both voices and the assistant's for one, with the right call to say and no word timings", () => {
    const result = makeClips({ out: path.join(dir, "clips"), say, log: quiet });
    expect(result).toEqual({ made: 50, missing: [] });
    const entries = meta();
    expect(entries.filter((e) => e.voice === "m").length).toBe(23);
    expect(entries.filter((e) => e.voice === "f").length).toBe(27);
    expect(entries.filter((e) => e.kind === "agent").map((e) => e.voice)).toEqual(["f", "f", "f", "f"]);
    for (const entry of entries) {
      expect(fs.existsSync(path.join(dir, "clips", entry.file))).toBe(true);
      expect(entry.id).toBe(entry.file.replace(".wav", ""));
    }

    // Leaves word timings out, so the bench spreads the words itself.
    expect(entries.every((entry) => !("words" in entry))).toBe(true);

    // Asks say for a 16 kHz, 16-bit WAV in the chosen voice, the text as one argument.
    const call = calls().find((args) => args.includes("Wait, I have a question about that."))!;
    expect(call.slice(0, 2)).toEqual(["-v", "Daniel"]);
    expect(call).toContain("--file-format=WAVE");
    expect(call).toContain("--data-format=LEI16@16000");
    expect(call[call.indexOf("-o") + 1]).toBe(path.join(dir, "clips", "i1_m.wav"));
    expect(call.at(-1)).toBe("Wait, I have a question about that.");
  });

  it("keeps the clips of other voices listed, and lists its own once however often it runs", () => {
    const out = path.join(dir, "clips");
    fs.mkdirSync(out);
    const person = { id: "t1_asha", file: "t1_asha.wav", kind: "turn", voice: "asha", text: "My name is Asha." };
    const stale = { id: "t1_m", file: "t1_m.wav", kind: "turn", voice: "m", text: "old", words: [{ t: 100, w: "old" }] };
    // The Windows script writes the list with a byte-order mark.
    fs.writeFileSync(path.join(out, "meta.json"), "﻿" + JSON.stringify([person, stale]));
    makeClips({ out, say, log: quiet });
    makeClips({ out, say, log: quiet });
    const entries = meta();
    expect(entries.length).toBe(51);
    expect(entries[0]).toEqual(person);
    expect(entries.filter((e) => e.id === "t1_m")).toEqual([
      { id: "t1_m", file: "t1_m.wav", kind: "turn", voice: "m", text: ITEMS[0].text },
    ]);
  });

  it("skips a voice that is not installed and says which", () => {
    const said: string[] = [];
    const result = makeClips({
      out: path.join(dir, "clips"),
      say,
      voices: { m: "Nobody", f: "Samantha" },
      log: (line: string) => said.push(line),
    });
    expect(result).toEqual({ made: 27, missing: ["Nobody"] });
    expect(said[0]).toContain("Voice not installed: Nobody");
    expect(said[0]).toContain("--m=<voice>");
    expect(meta().every((entry) => entry.voice === "f")).toBe(true);
  });

  it("writes no list when no voice is installed", () => {
    const result = makeClips({ out: path.join(dir, "clips"), say, voices: { m: "A", f: "B" }, log: quiet });
    expect(result).toEqual({ made: 0, missing: ["A", "B"] });
    expect(fs.existsSync(path.join(dir, "clips", "meta.json"))).toBe(false);
  });

  it("takes a voice whose name has spaces and brackets", () => {
    const result = makeClips({
      out: path.join(dir, "clips"),
      say,
      voices: { f: "Eddy (English (UK))" },
      log: quiet,
    });
    expect(result).toEqual({ made: 27, missing: [] });
  });

  it("finds a voice by its short name and speaks with the listed one", () => {
    const said: string[] = [];
    const result = makeClips({
      out: path.join(dir, "clips"),
      say,
      voices: { f: "Eddy" },
      log: (line: string) => said.push(line),
    });
    expect(result).toEqual({ made: 27, missing: [] });
    expect(said[0]).toBe("Voice for Eddy: Eddy (English (UK))");
    expect(calls()[1].slice(0, 2)).toEqual(["-v", "Eddy (English (UK))"]);
  });

  it("does not choose between two voices of one short name, and names them", () => {
    const said: string[] = [];
    const result = makeClips({
      out: path.join(dir, "clips"),
      say,
      voices: { f: "Flo" },
      log: (line: string) => said.push(line),
    });
    expect(result).toEqual({ made: 0, missing: ["Flo"] });
    expect(said[0]).toBe(
      "More than one voice is called Flo: Flo (English (UK)), Flo (English (US)). Pass the whole name: --f='Flo (English (UK))'.",
    );
  });

  it("stops when say writes another sample rate", () => {
    process.env.STUB_RATE = "22050";
    expect(() => makeClips({ out: path.join(dir, "clips"), say, log: quiet })).toThrow(
      "t1_m.wav is not 16 kHz, 16-bit, mono (got 22050 Hz, 16-bit, 1 channel(s))",
    );
  });

  it("stops when say writes a file with no sound in it", () => {
    process.env.STUB_SECONDS = "0";
    expect(() => makeClips({ out: path.join(dir, "clips"), say, log: quiet })).toThrow(
      "t1_m.wav holds no sound: is the voice Daniel downloaded?",
    );
  });
});

describe("bench clips on macOS: reading what say gives back", { timeout: SLOW }, () => {
  it("reads a WAV header past the chunk say puts before the sound", () => {
    makeClips({ out: path.join(dir, "clips"), say, voices: { f: "Samantha" }, log: quiet });
    const info = wavInfo(fs.readFileSync(path.join(dir, "clips", "t5_f.wav")));
    expect(info).toEqual({ encoding: 1, channels: 1, sampleRate: 16000, bits: 16, seconds: 0.5 });
  });

  it("does not take another kind of file for a WAV file", () => {
    expect(() => wavInfo(Buffer.from("FORM....AIFF and more bytes"))).toThrow("not a WAV file");
    expect(() => wavInfo(Buffer.from("RIFF\0\0\0\0WAVE"))).toThrow("no format in the WAV file");
  });

  it("does not count more sound than the file holds", () => {
    const out = path.join(dir, "clips");
    makeClips({ out, say, voices: { f: "Samantha" }, log: quiet });
    const whole = fs.readFileSync(path.join(out, "t5_f.wav"));
    // Cut in half: the header still claims half a second.
    const half = whole.subarray(0, 58 + 8000);
    expect(wavInfo(half).seconds).toBe(0.25);
  });

  it("matches the exact name first, a voice listed twice once, and no part of another name", () => {
    expect(matchingVoices(["Daniel (Enhanced)", "Daniel"], "Daniel")).toEqual(["Daniel"]);
    expect(matchingVoices(["Daniel (English (UK))", "Daniel (English (UK))"], "Daniel")).toEqual([
      "Daniel (English (UK))",
    ]);
    expect(matchingVoices(["Daniela (Spanish (Spain))", "Bad News"], "Daniel")).toEqual([]);
    expect(matchingVoices(["Bad News"], "Bad")).toEqual([]);
  });

  it("lists the installed voices by name", () => {
    const listing = [
      "Daniel              en_GB    # Hello! My name is Daniel.",
      "Eddy (English (UK)) en_GB    # Hello! My name is Eddy.",
      "Bad News            en_US    # The light you see at the end of the tunnel.",
      "Majed               ar_001   # مرحبًا اسمي ماجد.",
      "",
    ].join("\n");
    expect(installedVoices(listing)).toEqual(["Daniel", "Eddy (English (UK))", "Bad News", "Majed"]);
  });
});
