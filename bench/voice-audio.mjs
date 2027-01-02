// Voice check, --save-audio: where the pieces of sound go, and as what.
//
// A voice is personal data and this repository is public. So: nothing is
// written unless the tester typed the flag; everything goes into one
// folder under bench/results/, which git ignores; nothing is sent anywhere.
// See bench/README.md, "Keeping the sound of a run".
import fs from "node:fs";
import path from "node:path";

/** A name that is safe as a file name: the same rule as for a run's label. */
export const cleanName = (name) => String(name).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "") || "clip";

/** The one folder a run's sound may go to. */
export const audioFolder = (results, label) => path.join(results, `audio-${cleanName(label)}`);

/**
 * Moves the sound of an earlier run with the same label out of the way, so the
 * folder a tester sends holds one run only. It is kept beside it, not deleted:
 * it is the tester's own. Returns the name it now has, or null if there was none.
 */
export function setAsideEarlierRun(folder) {
  if (!folder || !fs.existsSync(folder) || !fs.readdirSync(folder).length) return null;
  const stamp = fs.statSync(folder).mtime.toISOString().replace(/\.\d+Z$/, "").replace(/[^0-9T]/g, "");
  let to = `${folder}-earlier-${stamp}`;
  for (let n = 2; fs.existsSync(to); n++) to = `${folder}-earlier-${stamp}-${n}`;
  fs.renameSync(folder, to);
  return path.basename(to);
}

/** 16-bit mono PCM as the bytes of a WAV file. */
export function wavBytes(pcm, sampleRate) {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/**
 * Writes the clips the page handed over: `{ name, sampleRate, pcm16 }`, the
 * sound as base64 of 16-bit samples. Returns the names of the files written.
 * With `folder` null (the flag was not typed) it writes nothing at all.
 */
export function saveClips(folder, clips) {
  if (!folder || !clips?.length) return [];
  fs.mkdirSync(folder, { recursive: true });
  const written = [];
  for (const clip of clips) {
    const bytes = Buffer.from(String(clip.pcm16 ?? ""), "base64");
    if (bytes.length < 2) continue;
    const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
    const file = `${cleanName(clip.name)}.wav`;
    fs.writeFileSync(path.join(folder, file), wavBytes(pcm, Number(clip.sampleRate) || 16000));
    written.push(file);
  }
  return written;
}
