import { describe, expect, it } from "vitest";
import { decodePcmWav } from "../src/tts/wav";

function wavFile(options: {
  format: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  data: ArrayBuffer;
  extraChunk?: boolean;
}): ArrayBuffer {
  const { format, channels, sampleRate, bitsPerSample, data } = options;
  const extra = options.extraChunk ? 12 : 0; // "LIST" + size + 4 bytes
  const buffer = new ArrayBuffer(44 + extra + data.byteLength);
  const view = new DataView(buffer);
  const tag = (offset: number, text: string) => {
    for (let i = 0; i < 4; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  tag(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, format, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, (sampleRate * channels * bitsPerSample) / 8, true);
  view.setUint16(32, (channels * bitsPerSample) / 8, true);
  view.setUint16(34, bitsPerSample, true);

  let offset = 36;
  if (options.extraChunk) {
    tag(offset, "LIST");
    view.setUint32(offset + 4, 4, true);
    offset += 12;
  }
  tag(offset, "data");
  view.setUint32(offset + 4, data.byteLength, true);
  new Uint8Array(buffer, offset + 8).set(new Uint8Array(data));
  return buffer;
}

describe("decodePcmWav", () => {
  it("reads 16-bit mono PCM at its own sample rate", () => {
    const samples = new Int16Array([0, 16384, -16384, 32767, -32768]);
    const decoded = decodePcmWav(
      wavFile({
        format: 1,
        channels: 1,
        sampleRate: 22050,
        bitsPerSample: 16,
        data: samples.buffer,
      }),
    );

    expect(decoded).not.toBeNull();
    expect(decoded!.sampleRate).toBe(22050);
    expect(decoded!.audio.length).toBe(5);
    expect(decoded!.duration).toBeCloseTo(5 / 22050);
    expect(decoded!.audio[0]).toBe(0);
    expect(decoded!.audio[1]).toBeCloseTo(0.5);
    expect(decoded!.audio[2]).toBeCloseTo(-0.5);
    expect(decoded!.audio[3]).toBeCloseTo(1, 3);
    expect(decoded!.audio[4]).toBe(-1);
  });

  it("takes the first channel of stereo audio", () => {
    const samples = new Int16Array([16384, 0, -16384, 0]);
    const decoded = decodePcmWav(
      wavFile({
        format: 1,
        channels: 2,
        sampleRate: 16000,
        bitsPerSample: 16,
        data: samples.buffer,
      }),
    );
    expect(Array.from(decoded!.audio)).toEqual([0.5, -0.5]);
  });

  it("reads 32-bit float audio", () => {
    const samples = new Float32Array([0.25, -0.75]);
    const decoded = decodePcmWav(
      wavFile({
        format: 3,
        channels: 1,
        sampleRate: 48000,
        bitsPerSample: 32,
        data: samples.buffer,
      }),
    );
    expect(Array.from(decoded!.audio)).toEqual([0.25, -0.75]);
  });

  it("skips chunks it does not need", () => {
    const samples = new Int16Array([16384]);
    const decoded = decodePcmWav(
      wavFile({
        format: 1,
        channels: 1,
        sampleRate: 22050,
        bitsPerSample: 16,
        data: samples.buffer,
        extraChunk: true,
      }),
    );
    expect(Array.from(decoded!.audio)).toEqual([0.5]);
  });

  it("returns null for data it cannot read", () => {
    expect(decodePcmWav(new ArrayBuffer(10))).toBeNull();
    expect(decodePcmWav(new Uint8Array(64).buffer)).toBeNull();
    // Compressed format (2 = ADPCM) is left to the browser decoder.
    expect(
      decodePcmWav(
        wavFile({
          format: 2,
          channels: 1,
          sampleRate: 22050,
          bitsPerSample: 4,
          data: new ArrayBuffer(8),
        }),
      ),
    ).toBeNull();
  });
});
