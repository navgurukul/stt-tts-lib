// @vitest-environment node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSpeechAssetsMiddleware } from "../src/vite/speech-assets-plugin";

/** Just enough of a ServerResponse for the middleware: headers plus a body sink. */
function fakeResponse() {
  const headers: Record<string, string> = {};
  const body = new PassThrough();
  const chunks: Buffer[] = [];
  body.on("data", (chunk: Buffer) => chunks.push(chunk));
  const res = Object.assign(body, {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
  });
  const finished = new Promise<string>((resolve) =>
    body.on("end", () => resolve(Buffer.concat(chunks).toString("utf8"))),
  );
  return { res: res as unknown as ServerResponse, headers, finished };
}

describe("speech assets middleware", () => {
  let dir: string;
  let ortDist: string;
  let vadDist: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "speech-assets-"));
    ortDist = path.join(dir, "ort-dist");
    vadDist = path.join(dir, "vad-dist");
    fs.mkdirSync(ortDist);
    fs.mkdirSync(vadDist);
    fs.mkdirSync(path.join(dir, "public"));
    fs.writeFileSync(path.join(ortDist, "ort-wasm-simd-threaded.mjs"), "glue-v1");
    fs.writeFileSync(path.join(vadDist, "silero_vad_v5.onnx"), "model-v1");
    fs.writeFileSync(path.join(dir, "public", "voice.onnx"), "voice-v1");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function request(url: string) {
    const handler = createSpeechAssetsMiddleware(dir, ortDist, vadDist);
    const { res, headers, finished } = fakeResponse();
    let passedOn = false;
    handler({ url } as IncomingMessage, res, () => {
      passedOn = true;
    });
    if (passedOn) return { passedOn, headers, body: "" };
    return { passedOn, headers, body: await finished };
  }

  it.each([
    ["/ort/ort-wasm-simd-threaded.mjs", "glue-v1"],
    // Vite asks for the runtime's JavaScript with "?import" appended.
    ["/ort/ort-wasm-simd-threaded.mjs?import", "glue-v1"],
    ["/vad/silero_vad_v5.onnx", "model-v1"],
    ["/voice.onnx", "voice-v1"],
  ])("serves %s and tells the browser to revalidate it", async (url, content) => {
    const result = await request(url);
    expect(result.passedOn).toBe(false);
    expect(result.body).toBe(content);
    // The URL has no version in it, so a long-lived cache would keep serving
    // the old runtime after onnxruntime-web is upgraded.
    expect(result.headers["cache-control"]).toBe("no-cache");
    expect(result.headers["cross-origin-resource-policy"]).toBe("same-origin");
  });

  it("serves the upgraded file on the next request", async () => {
    await request("/ort/ort-wasm-simd-threaded.mjs");
    fs.writeFileSync(path.join(ortDist, "ort-wasm-simd-threaded.mjs"), "glue-v2");
    expect((await request("/ort/ort-wasm-simd-threaded.mjs")).body).toBe("glue-v2");
  });

  it("passes on requests for files it does not have", async () => {
    expect((await request("/ort/missing.wasm")).passedOn).toBe(true);
    expect((await request("/index.html")).passedOn).toBe(true);
  });

  it("does not serve files outside the VAD folder", async () => {
    fs.writeFileSync(path.join(dir, "secret.txt"), "secret");
    expect((await request("/vad/../secret.txt")).passedOn).toBe(true);
  });
});
