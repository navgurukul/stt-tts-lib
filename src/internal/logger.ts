/**
 * Console logging for the library, behind one page-wide level.
 *
 * The default is `"warn"`: problems are reported, routine progress is not, and
 * nothing a user said is written to the console. Apps that want the old
 * verbose output call `setSpeechLogLevel("debug")`.
 *
 * This only controls what the library itself prints. The `onLog` handlers on
 * the STT / STS APIs still receive every message.
 */

import { globalSingleton } from "./global-singleton.js";

export type SpeechConsoleLogLevel =
  | "silent"
  | "error"
  | "warn"
  | "info"
  | "debug";

const RANK: Record<SpeechConsoleLogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

const state = globalSingleton("log-level", () => ({
  level: "warn" as SpeechConsoleLogLevel,
}));

/** Choose how much the library prints to the browser console. */
export function setSpeechLogLevel(level: SpeechConsoleLogLevel): void {
  if (level in RANK) state.level = level;
}

export function getSpeechLogLevel(): SpeechConsoleLogLevel {
  return state.level;
}

function enabled(level: SpeechConsoleLogLevel): boolean {
  return RANK[state.level] >= RANK[level];
}

export const logger = {
  error: (...args: unknown[]): void => {
    if (enabled("error")) console.error(...args);
  },
  warn: (...args: unknown[]): void => {
    if (enabled("warn")) console.warn(...args);
  },
  info: (...args: unknown[]): void => {
    if (enabled("info")) console.info(...args);
  },
  /** Verbose tracing. May include transcript text, so it is off by default. */
  debug: (...args: unknown[]): void => {
    if (enabled("debug")) console.debug(...args);
  },
};
