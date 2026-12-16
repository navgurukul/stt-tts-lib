/**
 * Tracks in-flight Piper synthesis (agent TTS, fillers, standalone speak).
 */

import { globalSingleton } from "../internal/global-singleton.js";

export type SynthesisChangeListener = (isSynthesizing: boolean) => void;

const state = globalSingleton("synthesis-state", () => ({
  inFlight: 0,
  listeners: new Set<SynthesisChangeListener>(),
}));

function notify(): void {
  const active = state.inFlight > 0;
  for (const listener of state.listeners) {
    try {
      listener(active);
    } catch {
      /* ignore */
    }
  }
}

export function isSynthesizingActive(): boolean {
  return state.inFlight > 0;
}

export function addSynthesisChangeListener(
  listener: SynthesisChangeListener,
): () => void {
  state.listeners.add(listener);
  listener(isSynthesizingActive());
  return () => {
    state.listeners.delete(listener);
  };
}

export function resetSynthesisState(): void {
  state.inFlight = 0;
  notify();
}

/** Wrap an async synthesize call so {@link isSynthesizingActive} stays accurate. */
export async function trackSynthesis<T>(work: () => Promise<T>): Promise<T> {
  state.inFlight++;
  notify();
  try {
    return await work();
  } finally {
    state.inFlight = Math.max(0, state.inFlight - 1);
    notify();
  }
}