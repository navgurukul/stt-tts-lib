// Generates the bench's voice clips with macOS' built-in voices (macOS only).
// Run from the repository root:  node bench/make-clips-mac.mjs
// Output: bench/clips/*.wav (16 kHz mono) and bench/clips/meta.json.
//
// The Windows script (make-clips.ps1) also writes when each word starts, as its
// voice engine reports it. `say` reports no such thing, so these clips carry no
// word timings and the bench spreads the words across the speech by their
// length (bench/README.md says how far off that is). The voices differ too, so
// numbers from these clips are not the numbers quoted in pull requests: compare
// a change before and after on the same clips.
//
// Options: --m=<voice> --f=<voice> (default Daniel and Samantha; `say -v '?'`
// lists what is installed), --out=<folder>. A short name is enough when only
// one voice has it: "Daniel" finds "Daniel (English (UK))".
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The same clips as make-clips.ps1, in the same order. A unit test keeps the
// two lists equal (tests/make-clips-mac.test.ts).
// kind: turn (a full user turn), pre/post (two halves of a turn with a thinking
// pause between), stop (one-word interruptions the library knows), interrupt
// (sentences that interrupt), backchannel (should not interrupt), agent (the
// assistant's reply).
export const ITEMS = [
  { id: "t1", kind: "turn", text: "My name is Ravi and I live in a small town near Pune." },
  { id: "t2", kind: "turn", text: "I finished my homework and then I went out to play cricket." },
  { id: "t3", kind: "turn", text: "Can you tell me what time the class starts tomorrow morning?" },
  { id: "t4", kind: "turn", text: "I think the answer is forty two." },
  { id: "t5", kind: "turn", text: "Yes." },
  { id: "t6", kind: "turn", text: "Five." },
  { id: "t7", kind: "turn", text: "Tell me more." },
  { id: "p1a", kind: "pre", text: "I like eating cheese on," },
  { id: "p1b", kind: "post", text: "toast with a little butter." },
  { id: "p2a", kind: "pre", text: "The capital of India is," },
  { id: "p2b", kind: "post", text: "New Delhi, I think." },
  { id: "p3a", kind: "pre", text: "So what I want to say is that" },
  { id: "p3b", kind: "post", text: "the plan needs more time." },
  { id: "s1", kind: "stop", text: "Stop." },
  { id: "s2", kind: "stop", text: "Wait." },
  { id: "s3", kind: "stop", text: "No." },
  { id: "s4", kind: "stop", text: "Hold on." },
  { id: "s5", kind: "stop", text: "Pause." },
  { id: "i1", kind: "interrupt", text: "Wait, I have a question about that." },
  { id: "i2", kind: "interrupt", text: "Can you explain that again please?" },
  { id: "i3", kind: "interrupt", text: "No, that is not what I asked." },
  { id: "b1", kind: "backchannel", text: "Okay." },
  { id: "b2", kind: "backchannel", text: "Right." },
  { id: "a1", kind: "agent", text: "The water cycle describes how water moves around our planet." },
  { id: "a2", kind: "agent", text: "First, the sun heats the oceans and the water turns into vapour." },
  { id: "a3", kind: "agent", text: "Then the vapour rises, cools down and forms clouds in the sky." },
  { id: "a4", kind: "agent", text: "Finally, the water falls back to the ground as rain or snow." },
];

/** The bench's voice tags and the macOS voice that speaks each by default. */
export const DEFAULT_VOICES = { m: "Daniel", f: "Samantha" };

/**
 * What a WAV file holds, read from its header: sample rate, channels, bits
 * per sample and seconds of sound. Throws when it is not a PCM WAV file.
 * `say` puts other chunks before the sound, so the chunks are walked.
 */
export function wavInfo(bytes) {
  const text = (at, length) => bytes.toString("latin1", at, at + length);
  if (bytes.length < 12 || text(0, 4) !== "RIFF" || text(8, 4) !== "WAVE") {
    throw new Error("not a WAV file");
  }
  let format = null;
  let dataBytes = null;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = text(at, 4);
    const size = bytes.readUInt32LE(at + 4);
    if (id === "fmt " && at + 24 <= bytes.length) {
      format = {
        encoding: bytes.readUInt16LE(at + 8),
        channels: bytes.readUInt16LE(at + 10),
        sampleRate: bytes.readUInt32LE(at + 12),
        bits: bytes.readUInt16LE(at + 22),
      };
    } else if (id === "data") {
      // A file still being written can claim more sound than it holds.
      dataBytes = Math.min(size, bytes.length - (at + 8));
      break;
    }
    at += 8 + size + (size % 2);
  }
  if (!format) throw new Error("no format in the WAV file");
  if (dataBytes === null) throw new Error("no sound in the WAV file");
  const frame = (format.bits / 8) * format.channels;
  return { ...format, seconds: frame > 0 ? dataBytes / frame / format.sampleRate : 0 };
}

/** The voices `say` has, by name, from the output of `say -v '?'`. */
export function installedVoices(listing) {
  return listing
    .split(/\r?\n/)
    // A line is: name (may hold spaces and brackets), locale ("en_US"), "# sample".
    .map((line) => /^(.+?)\s+[a-z]{2,3}[_-][A-Za-z0-9]+\s+#/.exec(line)?.[1].trim())
    .filter(Boolean);
}

/**
 * The listed voices a name can mean. Some Macs list "Daniel", others "Daniel
 * (English (UK))". The exact name wins; otherwise every voice with that name
 * before its bracket. More than one is for the caller to refuse: another voice
 * makes other clips, and other numbers.
 */
export function matchingVoices(installed, wanted) {
  if (installed.includes(wanted)) return [wanted];
  // A voice can be listed twice under one name.
  return [...new Set(installed.filter((name) => name.startsWith(`${wanted} (`)))];
}

/**
 * Makes the clips. `say` is the command to run as [program, ...first
 * arguments]: ["say"] on a Mac, a stand-in in the unit tests.
 * Returns how many clips were written and which voices were missing (or could
 * be more than one).
 */
export function makeClips({ out, say = ["say"], voices = DEFAULT_VOICES, log = console.log }) {
  const run = (args) => execFileSync(say[0], [...say.slice(1), ...args], { encoding: "utf8" });
  fs.mkdirSync(out, { recursive: true });
  const installed = installedVoices(run(["-v", "?"]));

  const made = [];
  const missing = [];
  for (const [tag, wanted] of Object.entries(voices)) {
    const matches = matchingVoices(installed, wanted);
    if (matches.length !== 1) {
      missing.push(wanted);
      log(
        matches.length === 0
          ? `Voice not installed: ${wanted}. \`say -v '?'\` lists the voices; pass another with --${tag}=<voice>.`
          : `More than one voice is called ${wanted}: ${matches.join(", ")}. Pass the whole name: --${tag}='${matches[0]}'.`,
      );
      continue;
    }
    const voice = matches[0];
    if (voice !== wanted) log(`Voice for ${wanted}: ${voice}`);
    for (const item of ITEMS) {
      // The assistant has one voice.
      if (item.kind === "agent" && tag !== "f") continue;
      const file = `${item.id}_${tag}.wav`;
      const target = path.join(out, file);
      run(["-v", voice, "-o", target, "--file-format=WAVE", "--data-format=LEI16@16000", item.text]);
      const info = wavInfo(fs.readFileSync(target));
      // 1 is plain PCM; 0xfffe is the same samples under the longer header.
      const pcm = info.encoding === 1 || info.encoding === 0xfffe;
      if (!pcm || info.sampleRate !== 16000 || info.channels !== 1 || info.bits !== 16) {
        throw new Error(
          `${file} is not 16 kHz, 16-bit, mono (got ${info.sampleRate} Hz, ${info.bits}-bit, ${info.channels} channel(s))`,
        );
      }
      if (info.seconds < 0.1) throw new Error(`${file} holds no sound: is the voice ${voice} downloaded?`);
      made.push({ id: `${item.id}_${tag}`, file, kind: item.kind, voice: tag, text: item.text });
    }
  }

  // Clips of other voices (recordings of people) stay listed.
  const metaPath = path.join(out, "meta.json");
  let kept = [];
  if (fs.existsSync(metaPath)) {
    const before = JSON.parse(fs.readFileSync(metaPath, "utf8").replace(/^﻿/, ""));
    const remade = new Set(made.map((entry) => entry.voice));
    kept = before.filter((entry) => !remade.has(entry.voice));
  }
  if (made.length > 0) fs.writeFileSync(metaPath, JSON.stringify([...kept, ...made], null, 1));
  log(`${made.length} clips written to ${out}`);
  return { made: made.length, missing };
}

function main() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((arg) => {
      const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
      return match ? [match[1], match[2] ?? "true"] : [arg, "true"];
    }),
  );
  if (process.platform !== "darwin") {
    console.error("This script needs macOS (`say`). On Windows: powershell -File bench/make-clips.ps1");
    process.exit(1);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const { made, missing } = makeClips({
    out: args.out ? path.resolve(args.out) : path.join(here, "clips"),
    voices: { m: args.m ?? DEFAULT_VOICES.m, f: args.f ?? DEFAULT_VOICES.f },
  });
  // The bench cannot run without the assistant's clips, which the "f" voice speaks.
  if (made === 0 || missing.length > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
