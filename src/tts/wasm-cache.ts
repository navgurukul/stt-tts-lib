/**
 * stt-tts-lib - Speech-to-Text and Text-to-Speech Library
 * Copyright (C) 2026 Navgurukul
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * WASM Cache Module
 *
 * Caches piper_phonemize.data and piper_phonemize.wasm in the browser's
 * Cache API to avoid re-downloading ~9MB on every TTS synthesis call.
 *
 * The Emscripten runtime used by piper-tts-web calls `locateFile()` on every
 * `predict()` invocation, generating fresh XHR requests for the WASM assets
 * even when the CDN returns immutable cache headers.  By pre-fetching the
 * blobs and handing back Blob URLs, the Emscripten loader reads from memory
 * without touching the network.
 */

const CACHE_NAME = "stt-tts-lib-piper-wasm-v1";

const DEFAULT_CDN_BASE =
  "https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize";

// The published contents of the two default files (SHA-256, as in the npm
// package @diffusionstudio/piper-wasm@1.0.0). A new version needs new values.
// Files from any other address are the app's own and are not checked.
const DEFAULT_FILE_INTEGRITY = new Map([
  [`${DEFAULT_CDN_BASE}.data`, "sha256-KfECXrI6W1wZLNFKbvvORQlAL/JlQFBy7m99Ggm3j4w="],
  [`${DEFAULT_CDN_BASE}.wasm`, "sha256-t3fNEHqR0rzGoepG8sJqZip0BzlP6EWJGYrqqD3XqdY="],
]);

export interface WasmPaths {
  piperData: string;
  piperWasm: string;
  onnxWasm?: string;
}

export interface WasmCacheResult {
  /** URL (blob: or original) for piper_phonemize.data */
  piperData: string;
  /** URL (blob: or original) for piper_phonemize.wasm */
  piperWasm: string;
}

import { globalSingleton } from "../internal/global-singleton.js";
import { logger } from "../internal/logger.js";

// Blob URLs stay alive for the page lifetime so they don't get revoked.
// Keyed by base URL, so asking for a second location never returns the first
// one's files. Only successful results are stored: a failed fetch is retried
// on the next call instead of pinning the page to the CDN fallback.
const blobUrlsByBase = globalSingleton(
  "wasm-cache",
  () => new Map<string, Promise<WasmCacheResult>>(),
);

/**
 * Returns true if the Cache API is available in the current environment.
 */
function isCacheAvailable(): boolean {
  return typeof caches !== "undefined";
}

/** fetch(), which fails when a default file is not the published one. */
function fetchChecked(url: string): Promise<Response> {
  const integrity = DEFAULT_FILE_INTEGRITY.get(url);
  return integrity ? fetch(url, { integrity }) : fetch(url);
}

/** Whether a stored copy is the published file. True for files we do not pin. */
async function isPublishedFile(url: string, stored: Response): Promise<boolean> {
  const integrity = DEFAULT_FILE_INTEGRITY.get(url);
  if (!integrity) return true;
  const digest = await crypto.subtle.digest("SHA-256", await stored.arrayBuffer());
  return `sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}` === integrity;
}

/**
 * Fetch a single asset, cache it, and return a Blob URL.
 */
async function fetchAndCache(
  cache: Cache,
  url: string,
): Promise<string> {
  // Check if already in the cache
  const existing = await cache.match(url);
  if (existing) {
    // Copies stored by earlier versions were never checked.
    if (await isPublishedFile(url, existing.clone())) {
      const blob = await existing.blob();
      return URL.createObjectURL(blob);
    }
    logger.warn(`[wasm-cache] The stored copy of ${url} is damaged. Downloading it again.`);
    await cache.delete(url);
  }

  // Fetch from network
  const response = await fetchChecked(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status}`);
  }

  // Clone the response so we can cache the original and read the blob from the clone
  const responseForCache = response.clone();
  await cache.put(url, responseForCache);

  const blob = await response.blob();
  return URL.createObjectURL(blob);
}

/**
 * Pre-fetch and cache the piper WASM assets, returning Blob URLs.
 *
 * On first call the files are fetched from the CDN (or the provided
 * `cdnBase`) and stored in the Cache API.  Subsequent calls return Blob
 * URLs created from the cached responses instantly.
 *
 * If the Cache API is not available the original CDN URLs are returned
 * (falling back to default behaviour).
 *
 * @param cdnBase  Base URL without the file extension,
 *                 e.g. `"https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize"`
 */
export function ensureWasmCached(
  cdnBase: string = DEFAULT_CDN_BASE,
): Promise<WasmCacheResult> {
  const pending = blobUrlsByBase.get(cdnBase);
  if (pending) return pending;

  const dataUrl = `${cdnBase}.data`;
  const wasmUrl = `${cdnBase}.wasm`;
  const direct: WasmCacheResult = { piperData: dataUrl, piperWasm: wasmUrl };

  if (!isCacheAvailable()) {
    logger.debug("[wasm-cache] Cache API unavailable — using CDN URLs directly");
    return Promise.resolve(direct);
  }

  // The stored promise never rejects: every caller waiting on it (including
  // ones that arrive while the download is in flight) gets the direct URLs
  // when caching fails. The entry is removed on failure so the next call
  // tries again.
  const task: Promise<WasmCacheResult> = (async () => {
    const cache = await caches.open(CACHE_NAME);
    const [piperData, piperWasm] = await Promise.all([
      fetchAndCache(cache, dataUrl),
      fetchAndCache(cache, wasmUrl),
    ]);
    logger.debug("[wasm-cache] WASM assets served from Cache API (blob URLs)");
    return { piperData, piperWasm };
  })().catch((err) => {
    if (blobUrlsByBase.get(cdnBase) === task) blobUrlsByBase.delete(cdnBase);
    logger.warn("[wasm-cache] Caching failed, falling back to CDN URLs:", err);
    return direct;
  });

  blobUrlsByBase.set(cdnBase, task);
  return task;
}

async function assertLoadable(url: string): Promise<void> {
  // Already in memory.
  if (url.startsWith("blob:") || url.startsWith("data:")) return;

  const fail = (reason: string) =>
    new Error(`Could not load the phonemizer file ${url}: ${reason}`);

  let response: Response;
  try {
    // For a default file this waits for the whole download, to check it. The
    // browser gives the same error for a wrong file and for no network.
    response = await fetchChecked(url);
  } catch (error) {
    throw fail(
      DEFAULT_FILE_INTEGRITY.has(url)
        ? `${error} (no connection, or the contents are not the published file)`
        : String(error),
    );
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw fail(`the server answered ${response.status}`);
  }
  // Many apps answer an unknown address with their own start page and a 200.
  // Some servers label real files as pages, so look at the content too.
  if (response.headers.get("Content-Type")?.includes("text/html")) {
    const text = await response.text().catch((error) => {
      throw fail(String(error));
    });
    if (text.trimStart().startsWith("<")) {
      throw fail("the server answered with a web page, not the file");
    }
    return;
  }
  // The answer is enough. The Piper package downloads the file itself.
  void response.body?.cancel().catch(() => {});
}

/**
 * Throw when one of the phonemizer files cannot be loaded.
 *
 * The Piper package does not report this: its `predict()` then never settles,
 * and whoever waits for it waits for ever. Asking first turns that into an
 * error the app can show. There is no time limit here: a server that accepts
 * the request and never answers still keeps the caller waiting.
 */
export async function assertPhonemizerLoadable(paths: WasmCacheResult): Promise<void> {
  await Promise.all([assertLoadable(paths.piperData), assertLoadable(paths.piperWasm)]);
}

/**
 * Check whether the piper WASM files are already present in the Cache API.
 */
export async function isWasmCached(
  cdnBase: string = DEFAULT_CDN_BASE,
): Promise<boolean> {
  if (!isCacheAvailable()) return false;
  try {
    const cache = await caches.open(CACHE_NAME);
    const [data, wasm] = await Promise.all([
      cache.match(`${cdnBase}.data`),
      cache.match(`${cdnBase}.wasm`),
    ]);
    return !!data && !!wasm;
  } catch {
    return false;
  }
}

/**
 * Remove all piper WASM assets from the Cache API.
 */
export async function clearWasmCache(): Promise<void> {
  // Revoke any outstanding blob URLs
  const pending = [...blobUrlsByBase.values()];
  blobUrlsByBase.clear();
  for (const task of pending) {
    const urls = await task;
    for (const url of [urls.piperData, urls.piperWasm]) {
      if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    }
  }

  if (!isCacheAvailable()) return;
  try {
    await caches.delete(CACHE_NAME);
    logger.debug("[wasm-cache] Cache cleared");
  } catch (err) {
    logger.warn("[wasm-cache] Failed to clear cache:", err);
  }
}
