/**
 * Keeps a Piper voice (its model and its config) in the browser's private
 * file system, in the folder and under the file names the Piper package
 * reads them from.
 *
 * The package's own `download()` returns before the files are saved. A
 * session opened straight after it finds an empty model file and fails with
 * "No graph was found in the protobuf", which is what a first start in a
 * fresh browser did. Here a download is over only once both files are saved
 * and read back, and files left damaged by an earlier version, or by a tab
 * closed in the middle of a download, are replaced.
 */

import { logger } from "../internal/logger.js";

const FOLDER = "piper";

/**
 * Smaller than this is not a voice model: the smallest Piper models are tens
 * of megabytes, an error page or a pointer file is a few hundred bytes.
 */
const MIN_MODEL_BYTES = 1024 * 1024;

export interface VoiceFiles {
  modelUrl: string;
  configUrl: string;
}

export type VoiceProgress = (loaded: number, total: number) => void;

/**
 * - `"complete"`: both files are there and look right.
 * - `"missing"`: neither is there.
 * - `"damaged"`: one is missing, empty, too small to be a model, or the
 *   config is not JSON.
 * - `"no-storage"`: this browser has no private file system to keep them in.
 */
export type StoredVoiceState = "complete" | "missing" | "damaged" | "no-storage";

function fileName(url: string): string {
  const parts = url.split("/");
  return parts[parts.length - 1];
}

async function root(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
    return await navigator.storage.getDirectory();
  } catch {
    return null;
  }
}

async function read(dir: FileSystemDirectoryHandle, name: string): Promise<File | null> {
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch {
    return null;
  }
}

async function isJson(file: Blob): Promise<boolean> {
  try {
    JSON.parse(await file.text());
    return true;
  } catch {
    return false;
  }
}

export async function storedVoiceState(files: VoiceFiles): Promise<StoredVoiceState> {
  const top = await root();
  if (!top) return "no-storage";
  let dir: FileSystemDirectoryHandle;
  try {
    dir = await top.getDirectoryHandle(FOLDER);
  } catch {
    return "missing";
  }
  const model = await read(dir, fileName(files.modelUrl));
  const config = await read(dir, fileName(files.configUrl));
  if (!model && !config) return "missing";
  if (!model || model.size < MIN_MODEL_BYTES) return "damaged";
  if (!config || config.size === 0 || !(await isJson(config))) return "damaged";
  return "complete";
}

/** The stored voice's files, or `null` when they are not both there. */
export async function readStoredVoice(
  files: VoiceFiles,
): Promise<{ model: ArrayBuffer; config: string } | null> {
  const top = await root();
  if (!top) return null;
  try {
    const dir = await top.getDirectoryHandle(FOLDER);
    const model = await read(dir, fileName(files.modelUrl));
    const config = await read(dir, fileName(files.configUrl));
    return model && config ? { model: await model.arrayBuffer(), config: await config.text() } : null;
  } catch {
    return null;
  }
}

/** Removes both files. A file that is not there, or cannot be removed, is left. */
export async function removeStoredVoice(files: VoiceFiles): Promise<void> {
  const top = await root();
  if (!top) return;
  let dir: FileSystemDirectoryHandle;
  try {
    dir = await top.getDirectoryHandle(FOLDER);
  } catch {
    return;
  }
  for (const url of [files.modelUrl, files.configUrl]) {
    try {
      await dir.removeEntry(fileName(url));
    } catch {
      // not there, or held open by another tab
    }
  }
}

async function fetchAll(
  url: string,
  what: string,
  onProgress?: VoiceProgress,
  checkLength = false,
): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not download the ${what}: the server answered ${response.status}`);
  }
  const total = Number(response.headers.get("Content-Length") ?? 0) || 0;
  const reader = response.body?.getReader();
  if (!reader) {
    const blob = await response.blob();
    onProgress?.(blob.size, total);
    return blob;
  }
  const chunks: BlobPart[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.(loaded, total);
  }
  // Only where asked: a compressed answer reports its compressed length.
  if (checkLength && total > 0 && loaded < total) {
    throw new Error(`Could not download the ${what}: got ${loaded} of ${total} bytes`);
  }
  return new Blob(chunks);
}

async function save(dir: FileSystemDirectoryHandle, name: string, blob: Blob): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(blob);
    await writable.close();
  } catch (error) {
    try {
      await writable.abort();
    } catch {
      // already closed
    }
    throw error;
  }
  const saved = await handle.getFile();
  if (saved.size !== blob.size) {
    throw new Error(`Saved ${saved.size} of ${blob.size} bytes of ${name}`);
  }
}

/**
 * Whether this browser can write a file here at all. Some can open the
 * private file system but not write to it from a page; asking first saves
 * downloading the model twice (once here, once by the session).
 */
async function canWrite(dir: FileSystemDirectoryHandle): Promise<boolean> {
  const probe = ".write-check";
  try {
    const handle = await dir.getFileHandle(probe, { create: true });
    const able = typeof handle.createWritable === "function";
    await dir.removeEntry(probe);
    return able;
  } catch {
    return false;
  }
}

async function downloadAndStore(files: VoiceFiles, onProgress?: VoiceProgress): Promise<boolean> {
  const top = await root();
  if (!top) return false;
  let dir: FileSystemDirectoryHandle;
  try {
    dir = await top.getDirectoryHandle(FOLDER, { create: true });
  } catch {
    return false;
  }
  if (!(await canWrite(dir))) return false;

  const config = await fetchAll(files.configUrl, "voice config");
  if (!(await isJson(config))) {
    throw new Error("Could not download the voice config: what the server sent is not JSON");
  }
  const model = await fetchAll(files.modelUrl, "voice model", onProgress, true);
  if (model.size < MIN_MODEL_BYTES) {
    throw new Error(
      `Could not download the voice model: what the server sent is ${model.size} bytes, too small to be a model`,
    );
  }

  try {
    // The model first: the pair counts as stored only once the config is there too.
    await save(dir, fileName(files.modelUrl), model);
    await save(dir, fileName(files.configUrl), config);
    return true;
  } catch (error) {
    // Out of space, or storage refused. Leave nothing half-written behind:
    // the session then downloads the voice itself and uses it unsaved.
    logger.warn("[TTS] Could not keep the voice in this browser's storage:", error);
    await removeStoredVoice(files);
    return false;
  }
}

/**
 * One download per voice across the tabs of a site too. Without this a
 * second tab sees the first tab's half-written files as damaged, removes
 * them and starts its own download.
 */
function acrossTabs<T>(key: string, work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks?.request) return work();
  return locks.request(`speech-to-speech:voice:${key}`, work) as Promise<T>;
}

interface Download {
  promise: Promise<boolean>;
  listeners: Set<VoiceProgress>;
}
/** One download per voice at a time, however many callers ask for it. */
const downloads = new Map<string, Download>();

/**
 * Makes sure the voice is stored and complete, downloading it if it is not.
 *
 * @returns `true` once both files are stored; `false` when this browser
 * cannot keep them (the session then has to download the voice itself).
 * Rejects when the download itself fails.
 */
export async function ensureVoiceStored(
  files: VoiceFiles,
  onProgress?: VoiceProgress,
): Promise<boolean> {
  const running = downloads.get(files.modelUrl);
  if (running) {
    if (onProgress) running.listeners.add(onProgress);
    return running.promise;
  }

  const state = await storedVoiceState(files);
  if (state === "complete") return true;
  if (state === "no-storage") return false;

  // The check above gave way to other callers: one of them may have started.
  const started = downloads.get(files.modelUrl);
  if (started) {
    if (onProgress) started.listeners.add(onProgress);
    return started.promise;
  }

  const listeners = new Set<VoiceProgress>();
  if (onProgress) listeners.add(onProgress);
  const promise = acrossTabs(files.modelUrl, async () => {
    // Another tab may have finished the download while this one waited.
    const now = await storedVoiceState(files);
    if (now === "complete") return true;
    if (now === "no-storage") return false;
    if (now === "damaged") {
      logger.warn("[TTS] The stored voice is incomplete. Downloading it again.");
      await removeStoredVoice(files);
    }
    return downloadAndStore(files, (loaded, total) => {
      for (const listener of listeners) listener(loaded, total);
    });
  }).finally(() => downloads.delete(files.modelUrl));
  downloads.set(files.modelUrl, { promise, listeners });
  return promise;
}

/** Whether a failed session start points at the stored voice files. */
export function looksLikeDamagedVoice(error: unknown): boolean {
  return /protobuf|no graph|not valid JSON|JSON\.parse|unexpected (token|end)/i.test(String(error));
}
