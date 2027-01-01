import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "./helpers/render-hook";

vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));

import { useSharedAudioPlayer } from "../src/consumer/react/use-shared-audio-player";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useSharedAudioPlayer in more than one component", () => {
  it("does not clear the page's audio when one of them goes away", () => {
    // A component that speaks, and one that only shows whether audio plays.
    const speaker = renderHook(() => useSharedAudioPlayer());
    const indicator = renderHook(() => useSharedAudioPlayer());
    const clear = vi.spyOn(speaker.current.player, "stopAndClear");

    indicator.unmount();
    expect(clear).not.toHaveBeenCalled();

    speaker.unmount();
  });

  it("clears it when the last of them goes away", () => {
    const speaker = renderHook(() => useSharedAudioPlayer());
    const indicator = renderHook(() => useSharedAudioPlayer());
    const clear = vi.spyOn(speaker.current.player, "stopAndClear");

    indicator.unmount();
    speaker.unmount();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("gives every component the same player", () => {
    const one = renderHook(() => useSharedAudioPlayer());
    const two = renderHook(() => useSharedAudioPlayer());

    expect(two.current.player).toBe(one.current.player);
    one.unmount();
    two.unmount();
  });
});
