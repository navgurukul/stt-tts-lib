import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeTTSLogic } from "./helpers/fake-tts-logic";
import { act, renderHook } from "./helpers/render-hook";

vi.mock("../src/tts/piper-synthesizer", async () => ({
  TTSLogic: (await import("./helpers/fake-tts-logic")).FakeTTSLogic,
}));

import { useTextToSpeech } from "../src/consumer/react/use-text-to-speech";
import { resetSpeechRuntime } from "../src/consumer/runtime";
import { useSharedAudioPlayer } from "../src/consumer/shared-audio-player";

const config = { voiceId: "a-voice", enableWasmCache: false } as const;

beforeEach(() => {
  FakeTTSLogic.reset();
  resetSpeechRuntime();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSpeechRuntime();
});

describe("useTextToSpeech", () => {
  it("refuses to speak before initialize()", async () => {
    const hook = renderHook(() => useTextToSpeech());

    expect(hook.current.ready).toBe(false);
    await expect(hook.current.speak("hello")).rejects.toThrow("not ready");
    await expect(hook.current.speakSentences("hello")).rejects.toThrow(
      "not ready",
    );
    hook.unmount();
  });

  it("says when it is initializing and when it is ready", async () => {
    const hook = renderHook(() => useTextToSpeech());

    let done!: Promise<void>;
    act(() => {
      done = hook.current.initialize(config);
    });
    expect(hook.current.initializing).toBe(true);
    expect(hook.current.ready).toBe(false);

    await act(() => done);
    expect(hook.current.initializing).toBe(false);
    expect(hook.current.ready).toBe(true);
    expect(hook.current.isReady()).toBe(true);
    hook.unmount();
  });

  it("is not ready when the voice cannot be loaded, and passes the error on", async () => {
    FakeTTSLogic.failNextInitialize = true;
    const hook = renderHook(() => useTextToSpeech());

    await act(async () => {
      await expect(hook.current.initialize(config)).rejects.toThrow(
        "voice could not be loaded",
      );
    });

    expect(hook.current.initializing).toBe(false);
    expect(hook.current.ready).toBe(false);
    hook.unmount();
  });

  it("queues one clip per sentence, in order", async () => {
    const hook = renderHook(() => useTextToSpeech());
    const enqueue = vi
      .spyOn(useSharedAudioPlayer(), "enqueue")
      .mockImplementation(() => {});
    await act(() => hook.current.initialize(config));

    await act(() => hook.current.speakSentences("One. Two! Three?"));

    expect(FakeTTSLogic.spoken).toEqual(["One.", "Two!", "Three?"]);
    expect(enqueue).toHaveBeenCalledTimes(3);
    hook.unmount();
  });

  it.each([
    ["stopSpeaking()", (hook: { stop: () => void }) => hook.stop()],
    ["unmounting", (hook: { unmount: () => void }) => hook.unmount()],
  ])("%s keeps the sentence being made out of the queue", async (_n, end) => {
    const hook = renderHook(() => useTextToSpeech());
    const enqueue = vi
      .spyOn(useSharedAudioPlayer(), "enqueue")
      .mockImplementation(() => {});
    await act(() => hook.current.initialize(config));
    let release!: () => void;
    FakeTTSLogic.hold = new Promise((resolve) => (release = resolve));

    let speaking!: Promise<void>;
    act(() => {
      speaking = hook.current.speakSentences("One. Two.");
    });
    let unmounted = false;
    end({
      stop: () => act(() => hook.current.stopSpeaking()),
      unmount: () => {
        unmounted = true;
        hook.unmount();
      },
    });
    release();
    await act(() => speaking);

    expect(FakeTTSLogic.spoken).toEqual(["One."]);
    expect(enqueue).not.toHaveBeenCalled();
    if (!unmounted) hook.unmount();
  });
});
