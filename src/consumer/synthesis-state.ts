/**
 * Tracks in-flight Piper synthesis (agent TTS, fillers, standalone speak).
 */

export type SynthesisChangeListener = (isSynthesizing: boolean) => void;

let synthesisInFlight = 0;
const listeners = new Set<SynthesisChangeListener>();

function notify(): void {
  const active = synthesisInFlight > 0;
  for (const listener of listeners) {
    try {
      listener(active);
    } catch {
      /* ignore */
    }
  }
}

export function isSynthesizingActive(): boolean {
  return synthesisInFlight > 0;
}

export function addSynthesisChangeListener(
  listener: SynthesisChangeListener,
): () => void {
  listeners.add(listener);
  listener(isSynthesizingActive());
  return () => {
    listeners.delete(listener);
  };
}

export function resetSynthesisState(): void {
  synthesisInFlight = 0;
  notify();
}

/** Wrap an async synthesize call so {@link isSynthesizingActive} stays accurate. */
export async function trackSynthesis<T>(work: () => Promise<T>): Promise<T> {
  synthesisInFlight++;
  notify();
  try {
    return await work();
  } finally {
    synthesisInFlight = Math.max(0, synthesisInFlight - 1);
    notify();
  }
}