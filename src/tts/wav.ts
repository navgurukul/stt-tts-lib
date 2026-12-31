/**
 * Minimal WAV reader for Piper output.
 *
 * Piper returns plain PCM WAV, which can be read directly. Doing so avoids
 * creating (and closing) a Web Audio `AudioContext` for every sentence just to
 * decode it, and keeps the audio at the voice's own sample rate instead of
 * resampling it to the output device rate.
 */

export interface DecodedWav {
  /** Samples of the first channel, in the range -1..1. */
  audio: Float32Array;
  sampleRate: number;
  /** Length in seconds. */
  duration: number;
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

function readTag(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

/**
 * Decode an uncompressed WAV file (8/16/24/32-bit PCM or 32-bit float).
 * Returns `null` when the data is not a WAV file this reader understands, so
 * the caller can fall back to the browser's decoder.
 */
export function decodePcmWav(buffer: ArrayBuffer): DecodedWav | null {
  if (buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  if (readTag(view, 0) !== "RIFF" || readTag(view, 8) !== "WAVE") return null;

  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= view.byteLength) {
    const tag = readTag(view, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;

    if (tag === "fmt " && body + 16 <= view.byteLength) {
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
      // WAVE_FORMAT_EXTENSIBLE keeps the real format in the sub-format GUID.
      if (format === WAVE_FORMAT_EXTENSIBLE && size >= 26 && body + 26 <= view.byteLength) {
        format = view.getUint16(body + 24, true);
      }
    } else if (tag === "data") {
      dataOffset = body;
      // Streaming encoders may leave the size as 0 or 0xFFFFFFFF.
      dataLength = Math.min(size, view.byteLength - body);
      if (size === 0 || size === 0xffffffff) dataLength = view.byteLength - body;
      break;
    }

    // Chunks are padded to an even number of bytes.
    offset = body + size + (size % 2);
  }

  if (dataOffset < 0 || channels < 1 || sampleRate < 1) return null;

  const bytesPerSample = bitsPerSample / 8;
  const isFloat = format === WAVE_FORMAT_IEEE_FLOAT && bitsPerSample === 32;
  const isPcm =
    format === WAVE_FORMAT_PCM && [8, 16, 24, 32].includes(bitsPerSample);
  if (!isFloat && !isPcm) return null;

  const frameSize = bytesPerSample * channels;
  const frames = Math.floor(dataLength / frameSize);
  const audio = new Float32Array(frames);

  for (let i = 0; i < frames; i++) {
    const at = dataOffset + i * frameSize; // first channel only
    if (isFloat) {
      audio[i] = view.getFloat32(at, true);
    } else if (bitsPerSample === 16) {
      audio[i] = view.getInt16(at, true) / 32768;
    } else if (bitsPerSample === 8) {
      audio[i] = (view.getUint8(at) - 128) / 128;
    } else if (bitsPerSample === 24) {
      const value =
        view.getUint8(at) |
        (view.getUint8(at + 1) << 8) |
        (view.getInt8(at + 2) << 16);
      audio[i] = value / 8388608;
    } else {
      audio[i] = view.getInt32(at, true) / 2147483648;
    }
  }

  return { audio, sampleRate, duration: frames / sampleRate };
}

/** One 16-bit mono WAV file from pieces of sound in the range -1..1. */
export function encodePcmWav(parts: Float32Array[], sampleRate: number): Blob {
  const samples = parts.reduce((sum, part) => sum + part.length, 0);
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const tag = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, WAVE_FORMAT_PCM, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, samples * 2, true);
  let offset = 44;
  for (const part of parts) {
    for (const sample of part) {
      view.setInt16(offset, Math.max(-1, Math.min(1, sample)) * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([view.buffer as ArrayBuffer], { type: "audio/x-wav" });
}
