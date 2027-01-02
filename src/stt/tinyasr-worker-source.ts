/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 */

/**
 * The worker that runs the stop-word model (see `stop-word-model.ts`), as
 * text: it is started from a blob, so that an app has no worker file to
 * serve or to bundle. Plain JavaScript, nothing from outside it.
 *
 * In:  { type: "load", modelUrl, engineUrl, vadModelUrl, language, hint }
 *      { type: "check", id, audio }          16 kHz samples from -1 to 1
 * Out: { type: "ready" } | { type: "failed", message }
 *      { type: "heard", id, text } | { type: "error", id, message }
 *
 * The engine is TinyASR's own WebAssembly build. Its functions are those of
 * `include/tinyasr.h` in github.com/dkaraush/tinyasr, with `tinyasr_alloc`
 * and `tinyasr_dealloc` for handing memory over.
 */
export const TINYASR_WORKER_SOURCE = String.raw`"use strict";
const STORE = "speech-to-speech-stop-word-model";
let engine = null, models = 0, language = 0, hint = 0, errorText = 0;
const ERROR_BYTES = 512;

// The engine and the model are kept in the browser's Cache Storage, under
// their addresses. Without it (a private window, a page without https) they
// are fetched each time.
const openStore = async () => { try { return await caches.open(STORE); } catch { return null; } };
const fromStore = async (store, url) => {
  try { const hit = await store?.match(url); return hit ? new Uint8Array(await hit.arrayBuffer()) : null; } catch { return null; }
};
const fromServer = async (url) => {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(url + " answered " + answer.status);
  return new Uint8Array(await answer.arrayBuffer());
};
const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;
// Some servers unpack a .gz file on the way, so look at the bytes, not the name.
const unpacked = async (bytes) => isGzip(bytes)
  ? new Uint8Array(await new Response(new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer())
  : bytes;

const memory = () => new Uint8Array(engine.memory.buffer);
const give = (bytes) => { const at = engine.tinyasr_alloc(bytes.length); memory().set(bytes, at); return at; };
const giveText = (text) => give(new TextEncoder().encode(text + "\0"));
const readText = (at) => {
  if (!at) return "";
  const all = memory();
  let end = at;
  while (all[end]) end++;
  return new TextDecoder().decode(all.slice(at, end));
};

async function load(message) {
  const store = await openStore();
  const kept = await Promise.all([fromStore(store, message.engineUrl), fromStore(store, message.modelUrl)]);
  const [engineBytes, modelBytes, vadBytes] = await Promise.all([
    kept[0] ?? fromServer(message.engineUrl),
    kept[1] ?? fromServer(message.modelUrl),
    fromServer(message.vadModelUrl),
  ]);
  try {
    const made = await WebAssembly.instantiate(engineBytes, { env: { now: () => performance.now() / 1000 } });
    engine = made.instance.exports;
    errorText = engine.tinyasr_alloc(ERROR_BYTES);
    const model = await unpacked(modelBytes);
    const modelAt = give(model), vadAt = give(vadBytes);
    models = engine.tinyasr_load(modelAt, model.length, vadAt, vadBytes.length, errorText, ERROR_BYTES);
    const why = models ? "" : readText(errorText);
    engine.tinyasr_dealloc(modelAt, model.length);
    engine.tinyasr_dealloc(vadAt, vadBytes.length);
    if (!models) throw new Error("The model file could not be used: " + why);
  } catch (error) {
    // A kept file that does not work is not kept: the next try fetches it.
    for (const url of [message.engineUrl, message.modelUrl]) { try { await store?.delete(url); } catch { /* Nothing to do. */ } }
    throw error;
  }
  // Kept only now that they are known to work.
  for (const [index, url, bytes] of [[0, message.engineUrl, engineBytes], [1, message.modelUrl, modelBytes]]) {
    if (kept[index]) continue;
    try { await store?.put(url, new Response(bytes)); } catch { /* No room: fetched again next time. */ }
  }
  language = giveText(message.language);
  hint = message.hint ? giveText(message.hint) : 0;
  // A first try: it says now, not at the first word, when the model does
  // not know the language.
  hear(new Float32Array(1600));
}

function hear(audio) {
  const file = engine.tinyasr_file_new(models, language, 0, errorText, ERROR_BYTES);
  if (!file) throw new Error(readText(errorText));
  try {
    if (hint) engine.tinyasr_file_set_context(file, hint, 0, 0, 0);
    const size = audio.length * 4, at = engine.tinyasr_alloc(size);
    new Float32Array(engine.memory.buffer, at, audio.length).set(audio);
    engine.tinyasr_file_push(file, at, audio.length);
    engine.tinyasr_dealloc(at, size);
    engine.tinyasr_file_finish(file);
    const words = [];
    for (let next; (next = engine.tinyasr_file_next(file)); ) {
      for (const word of JSON.parse(readText(next))) words.push(word.text);
    }
    return words.join(" ");
  } finally {
    engine.tinyasr_file_free(file);
  }
}

const say = (error) => error instanceof Error ? error.message : String(error);
self.onmessage = ({ data }) => {
  if (data.type === "load") {
    load(data).then(() => self.postMessage({ type: "ready" }), (error) => self.postMessage({ type: "failed", message: say(error) }));
  } else if (data.type === "check") {
    try { self.postMessage({ type: "heard", id: data.id, text: hear(data.audio) }); }
    catch (error) { self.postMessage({ type: "error", id: data.id, message: say(error) }); }
  }
};
`;
