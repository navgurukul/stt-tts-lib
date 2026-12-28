/**
 * Downloads a voice file, and gives up when the server goes quiet.
 *
 * `fetch` has no time limit of its own: with a server that takes the request
 * and never answers, it waits for as long as the server does. The limit here
 * is on the time without any new data, not on the whole download: a voice is
 * tens of megabytes, which can rightly take minutes on a slow connection.
 */

/** Longest wait for an answer, or for the next piece of a file, in ms. */
export const QUIET_LIMIT_MS = 30_000;

export async function downloadFile(
  url: string,
  what: string,
  options: {
    onProgress?: (loaded: number, total: number) => void;
    /** Fail when fewer bytes arrive than the server announced. */
    checkLength?: boolean;
  } = {},
): Promise<Blob> {
  const { onProgress, checkLength = false } = options;
  // Cancels the request itself. A request only left behind would keep its
  // caller's lock and its connection, and the next try would wait on it too.
  const cancel = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut: Error | undefined;
  const heard = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = new Error(
        `Could not download the ${what}: the server sent nothing for ${QUIET_LIMIT_MS / 1000} seconds`,
      );
      cancel.abort(timedOut);
    }, QUIET_LIMIT_MS);
  };

  heard();
  try {
    const response = await fetch(url, { signal: cancel.signal });
    if (!response.ok) {
      cancel.abort(); // the answer's body is not wanted
      throw new Error(`Could not download the ${what}: the server answered ${response.status}`);
    }
    const total = Number(response.headers.get("Content-Length") ?? 0) || 0;
    const reader = response.body?.getReader();
    if (!reader) {
      // The pieces cannot be seen here, so a slow download looks like a stuck one: no limit.
      clearTimeout(timer);
      const blob = await response.blob();
      onProgress?.(blob.size, total);
      return blob;
    }
    heard();
    const chunks: BlobPart[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      heard();
      chunks.push(value);
      loaded += value.length;
      onProgress?.(loaded, total);
    }
    // Only where asked: a compressed answer reports its compressed length.
    if (checkLength && total > 0 && loaded < total) {
      throw new Error(`Could not download the ${what}: got ${loaded} of ${total} bytes`);
    }
    return new Blob(chunks);
  } catch (error) {
    // A browser may answer a cancelled read with an error of its own, which does not say why.
    throw timedOut ?? error;
  } finally {
    clearTimeout(timer);
  }
}
