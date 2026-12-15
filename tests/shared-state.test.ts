import { afterEach, describe, expect, it, vi } from "vitest";
import { globalSingleton } from "../src/internal/global-singleton";
import {
  getSpeechLogLevel,
  logger,
  setSpeechLogLevel,
} from "../src/internal/logger";

describe("globalSingleton", () => {
  it("creates a value once and returns the same one afterwards", () => {
    const create = vi.fn(() => ({ count: 0 }));
    const first = globalSingleton("test-singleton", create);
    const second = globalSingleton("test-singleton", create);
    expect(second).toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("is shared between separately loaded copies of the library", async () => {
    // Two entry points bundled separately each get their own module scope.
    // Loading the module twice reproduces that.
    const copyA = await import("../src/internal/speech-state");
    vi.resetModules();
    const copyB = await import("../src/internal/speech-state");

    expect(copyB).not.toBe(copyA);
    expect(copyB.internalSpeechState).toBe(copyA.internalSpeechState);

    const heard: boolean[] = [];
    const unsubscribe = copyA.internalSpeechState.onSpeakingChange((speaking) =>
      heard.push(speaking),
    );
    copyB.internalSpeechState.setSpeaking(true);
    copyB.internalSpeechState.setSpeaking(false);
    unsubscribe();

    expect(heard).toEqual([true, false]);
  });
});

describe("log level", () => {
  afterEach(() => setSpeechLogLevel("warn"));

  it("defaults to warnings and errors only", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(getSpeechLogLevel()).toBe("warn");
    logger.debug("transcript text");
    logger.info("progress");
    logger.warn("problem");

    expect(debug).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("problem");
  });

  it("prints everything at debug and nothing at silent", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    setSpeechLogLevel("debug");
    logger.debug("details");
    expect(debug).toHaveBeenCalledWith("details");

    setSpeechLogLevel("silent");
    logger.error("failure");
    expect(error).not.toHaveBeenCalled();
  });
});
