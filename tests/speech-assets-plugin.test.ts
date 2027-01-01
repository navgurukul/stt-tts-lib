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
    statusCode: 200,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
  });
  const finished = new Promise<string>((resolve) =>
    body.on("end", () => resolve(Buffer.concat(chunks).toString("utf8"))),
  );
  return {
    res: res as unknown as ServerResponse,
    status: () => res.statusCode,
    headers,
    finished,
  };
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

  /** `etag` is what a browser that already holds a copy would send. */
  async function request(url: string, etag?: string) {
    const handler = createSpeechAssetsMiddleware(dir, ortDist, vadDist);
    const { res, status, headers, finished } = fakeResponse();
    let passedOn = false;
    const req = { url, headers: etag ? { "if-none-match": etag } : {} };
    handler(req as unknown as IncomingMessage, res, () => {
      passedOn = true;
    });
    if (passedOn) return { passedOn, status: 0, headers, body: "" };
    return { passedOn, status: status(), headers, body: await finished };
  }

  it("lets a cross-origin isolated page start threads from the runtime's file", async () => {
    const { headers } = await request("/ort/ort-wasm-simd-threaded.mjs");
    expect(headers["cross-origin-embedder-policy"]).toBe("require-corp");
  });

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

  it("answers 304 with no body while the browser's copy is current", async () => {
    const url = "/ort/ort-wasm-simd-threaded.mjs";
    const first = await request(url);
    expect(first.status).toBe(200);
    expect(first.headers.etag).toBeTruthy();

    const again = await request(url, first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.body).toBe("");
    expect(again.headers["cache-control"]).toBe("no-cache");
  });

  it("sends the new file once it has been replaced by an upgrade", async () => {
    const url = "/ort/ort-wasm-simd-threaded.mjs";
    const first = await request(url);
    // A different runtime version: other content, other size.
    fs.writeFileSync(path.join(ortDist, "ort-wasm-simd-threaded.mjs"), "glue-version-2");

    const after = await request(url, first.headers.etag);
    expect(after.status).toBe(200);
    expect(after.body).toBe("glue-version-2");
    expect(after.headers.etag).not.toBe(first.headers.etag);
  });

  it("does not serve a folder", async () => {
    fs.mkdirSync(path.join(ortDist, "sub"));
    expect((await request("/ort/sub")).passedOn).toBe(true);
  });

  it("passes on requests for files it does not have", async () => {
    expect((await request("/ort/missing.wasm")).passedOn).toBe(true);
    expect((await request("/index.html")).passedOn).toBe(true);
  });

});
