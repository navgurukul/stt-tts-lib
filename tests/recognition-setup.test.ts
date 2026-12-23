import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeSpeechRecognition,
  enableFakeOnDeviceRecognition,
  FakeMicTrack,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";

vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));

import {
  STTLogic,
  type RecognitionSetup,
  type SpeechRecognitionFailure,
} from "../src/stt/stt-logic";
import {
  getOnDeviceRecognitionStatus,
  supportsOnDeviceRecognition,
  supportsRecognitionAudioTrack,
} from "../src/stt/recognition-capabilities";

const DESKTOP_CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const OLD_CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";

function setUserAgent(value: string) {
  Object.defineProperty(window.navigator, "userAgent", {
    value,
    configurable: true,
  });
}

class FakeTrack {
  kind = "audio";
  readyState: "live" | "ended" = "live";
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
}

/** Stand-in for navigator.mediaDevices that hands out fake tracks. */
function installFakeMicrophone(
  error?: { name: string } | null,
  gate?: Promise<void>,
) {
  const tracks: FakeTrack[] = [];
  const getUserMedia = vi.fn(async (_constraints: unknown) => {
    if (gate) await gate;
    if (error) throw Object.assign(new Error(error.name), error);
    const track = new FakeTrack();
    tracks.push(track);
    return {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    };
  });
  Object.defineProperty(window.navigator, "mediaDevices", {
    value: { getUserMedia },
    configurable: true,
  });
  return { getUserMedia, tracks };
}

function createStt(options: ConstructorParameters<typeof STTLogic>[2] = {}) {
  const finals: string[] = [];
  const errors: SpeechRecognitionFailure[] = [];
  const setups: RecognitionSetup[] = [];
  const stt = new STTLogic(
    () => {},
    (transcript) => finals.push(transcript),
    {
      onError: (error) => errors.push(error),
      onRecognitionSetup: (setup) => setups.push(setup),
      ...options,
    },
  );
  return { stt, finals, errors, setups, recognition: FakeSpeechRecognition.last };
}

/** Managed microphone on an on-device session, the only case it is used in. */
function createManaged() {
  enableFakeOnDeviceRecognition("available");
  return createStt({ microphone: "managed", onDeviceRecognition: "prefer" });
}

/** Let the asynchronous set-up in start() run to completion. */
async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeSpeechRecognition();
  setUserAgent(DESKTOP_CHROME);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("capability checks", () => {
  it("reports no on-device recognition when the browser lacks it", async () => {
    expect(supportsOnDeviceRecognition()).toBe(false);
    expect(await getOnDeviceRecognitionStatus("en-US")).toBe("unsupported");
  });

  it("reports the language pack state", async () => {
    enableFakeOnDeviceRecognition("downloadable");
    expect(supportsOnDeviceRecognition()).toBe(true);
    expect(await getOnDeviceRecognitionStatus("hi-IN")).toBe("downloadable");
  });

  it("accepts a microphone track only on desktop Chromium 135+", () => {
    expect(supportsRecognitionAudioTrack()).toBe(true);
    setUserAgent(OLD_CHROME);
    expect(supportsRecognitionAudioTrack()).toBe(false);
    setUserAgent(ANDROID_CHROME);
    expect(supportsRecognitionAudioTrack()).toBe(false);
  });
});

describe("default behaviour", () => {
  it("is unchanged: starts at once, browser microphone, not forced on-device", () => {
    enableFakeOnDeviceRecognition("available");
    const { microphone } = { microphone: installFakeMicrophone() };
    const { stt, recognition, setups } = createStt();
    stt.start();

    expect(recognition.starts).toEqual([{ track: null, processLocally: false }]);
    expect(microphone.getUserMedia).not.toHaveBeenCalled();
    expect(setups).toEqual([
      { onDevice: false, onDeviceStatus: "off", microphone: "browser" },
    ]);
  });
});

describe("on-device recognition", () => {
  it("prefer: uses the device when the pack is installed", async () => {
    enableFakeOnDeviceRecognition("available");
    const { stt, recognition, setups } = createStt({ onDeviceRecognition: "prefer" });
    stt.start();
    await settle();

    expect(recognition.starts).toEqual([{ track: null, processLocally: true }]);
    expect(setups.at(-1)).toEqual({
      onDevice: true,
      onDeviceStatus: "available",
      microphone: "browser",
    });
  });

  it("prefer: asks for a pack the browser reports as downloadable", async () => {
    enableFakeOnDeviceRecognition("downloadable");
    const { stt, recognition } = createStt({ onDeviceRecognition: "prefer" });
    stt.start();
    await settle();

    expect(FakeSpeechRecognition.installCalls).toBe(1);
    expect(recognition.starts).toEqual([{ track: null, processLocally: true }]);
  });

  it("prefer: does not wait for a slow download, and uses it next time", async () => {
    let finishDownload: (ok: boolean) => void = () => {};
    enableFakeOnDeviceRecognition(
      "downloadable",
      new Promise<boolean>((resolve) => (finishDownload = resolve)),
    );
    const { stt, recognition, setups } = createStt({ onDeviceRecognition: "prefer" });
    stt.start();
    await settle(1000);
    expect(recognition.starts).toEqual([]);
    await settle(600);

    expect(recognition.starts).toEqual([{ track: null, processLocally: false }]);
    expect(setups.at(-1)?.onDevice).toBe(false);

    finishDownload(true);
    stt.stop();
    recognition.emitEnd();
    stt.start();
    await settle();
    expect(recognition.starts.at(-1)).toEqual({ track: null, processLocally: true });
  });

  it("prefer: falls back to the default where on-device does not exist", async () => {
    const { stt, recognition, errors, setups } = createStt({
      onDeviceRecognition: "prefer",
    });
    stt.start();
    await settle();

    expect(recognition.starts).toEqual([{ track: null, processLocally: false }]);
    expect(setups.at(-1)?.onDeviceStatus).toBe("unsupported");
    expect(errors).toEqual([]);
  });

  it("prefer: an on-device failure mid-session continues with the default", async () => {
    enableFakeOnDeviceRecognition("available");
    const { stt, recognition, errors, setups } = createStt({
      onDeviceRecognition: "prefer",
    });
    stt.start();
    await settle();
    recognition.emitStart();

    recognition.emitError("service-not-allowed");
    recognition.emitEnd();
    await settle(200);

    expect(errors).toEqual([]);
    expect(stt.isListeningActive()).toBe(true);
    expect(recognition.starts.at(-1)).toEqual({ track: null, processLocally: false });
    expect(setups.at(-1)?.onDevice).toBe(false);
  });

  it("require: fails instead of sending audio to a web service", async () => {
    enableFakeOnDeviceRecognition("unavailable");
    const { stt, recognition, errors } = createStt({ onDeviceRecognition: "require" });
    stt.start();
    await settle();

    expect(recognition.starts).toEqual([]);
    expect(errors.map((e) => e.code)).toEqual(["on-device-unavailable"]);
    expect(stt.isListeningActive()).toBe(false);
  });

  it("require: fails where the browser has no on-device recognition", async () => {
    const { stt, recognition, errors } = createStt({ onDeviceRecognition: "require" });
    stt.start();
    await settle();

    expect(recognition.starts).toEqual([]);
    expect(errors.map((e) => e.code)).toEqual(["on-device-unavailable"]);
  });

  it("require: waits for the download, then listens on-device", async () => {
    let finishDownload: (ok: boolean) => void = () => {};
    enableFakeOnDeviceRecognition(
      "downloadable",
      new Promise<boolean>((resolve) => (finishDownload = resolve)),
    );
    const { stt, recognition } = createStt({ onDeviceRecognition: "require" });
    stt.start();
    await settle(5000);
    expect(recognition.starts).toEqual([]);

    finishDownload(true);
    await settle();
    expect(recognition.starts).toEqual([{ track: null, processLocally: true }]);
  });

  it("require: an on-device failure mid-session stops listening", async () => {
    enableFakeOnDeviceRecognition("available");
    const { stt, recognition, errors } = createStt({ onDeviceRecognition: "require" });
    stt.start();
    await settle();
    recognition.emitStart();
    recognition.emitError("service-not-allowed");

    expect(errors.map((e) => e.code)).toEqual(["service-not-allowed"]);
    expect(recognition.starts.every((s) => s.processLocally)).toBe(true);
  });

  it("an older start that was replaced cannot undo the newer one", async () => {
    // The first start is left waiting on a download that never reports
    // back. The pack then shows as installed, so the second start goes
    // on-device at once.
    enableFakeOnDeviceRecognition("downloadable", new Promise<boolean>(() => {}));
    const { stt, recognition, setups } = createStt({ onDeviceRecognition: "prefer" });
    stt.start();
    await settle(100);
    stt.stop();
    FakeSpeechRecognition.packStatus = "available";
    stt.start();
    await settle(100);
    expect(recognition.starts).toEqual([{ track: null, processLocally: true }]);

    // The first start's 1.5s wait runs out now. It must not switch the
    // running on-device session's settings back.
    await settle(1500);
    expect(recognition.processLocally).toBe(true);
    expect(setups.at(-1)?.onDevice).toBe(true);
    expect(stt.getRecognitionSetup().onDevice).toBe(true);
  });

  it("reports the set-up once, not on every start", async () => {
    enableFakeOnDeviceRecognition("available");
    const { stt, recognition, setups } = createStt({ onDeviceRecognition: "prefer" });
    stt.start();
    await settle();
    stt.stop();
    recognition.emitEnd();
    stt.start();
    await settle();

    expect(setups).toHaveLength(1);
  });

  it("does not open a session if stopped while still setting up", async () => {
    let finishDownload: (ok: boolean) => void = () => {};
    enableFakeOnDeviceRecognition(
      "downloadable",
      new Promise<boolean>((resolve) => (finishDownload = resolve)),
    );
    const { stt, recognition, finals } = createStt({ onDeviceRecognition: "require" });
    stt.start();
    await settle(100);
    stt.stop();
    finishDownload(true);
    await settle();

    expect(recognition.starts).toEqual([]);
    expect(finals).toEqual([""]);
  });
});

describe("managed microphone", () => {
  it("opens an echo-cancelled feed and recognises from it", async () => {
    const mic = installFakeMicrophone();
    const { stt, recognition, setups } = createManaged();
    stt.start();
    await settle();

    expect(mic.getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    expect(recognition.starts).toEqual([{ track: mic.tracks[0], processLocally: true }]);
    expect(setups.at(-1)?.microphone).toBe("managed");
  });

  it("reuses the feed across silent restarts and closes it on stop", async () => {
    const mic = installFakeMicrophone();
    const { stt, recognition } = createManaged();
    stt.start();
    await settle();
    recognition.emitStart();

    recognition.emitEnd();
    await settle(200);
    expect(recognition.starts.map((s) => s.track)).toEqual([mic.tracks[0], mic.tracks[0]]);
    expect(mic.getUserMedia).toHaveBeenCalledTimes(1);

    stt.stop();
    expect(mic.tracks[0].stop).toHaveBeenCalled();
  });

  it("keeps the feed while paused", async () => {
    const mic = installFakeMicrophone();
    const { stt, recognition } = createManaged();
    stt.start();
    await settle();
    recognition.emitStart();

    stt.pauseMicrophone();
    recognition.emitEnd();
    expect(mic.tracks[0].stop).not.toHaveBeenCalled();

    stt.resumeMicrophone();
    await settle();
    expect(mic.getUserMedia).toHaveBeenCalledTimes(1);
    expect(recognition.starts.at(-1)?.track).toBe(mic.tracks[0]);
  });

  it("falls back to the browser microphone where tracks are not supported", async () => {
    setUserAgent(ANDROID_CHROME);
    const mic = installFakeMicrophone();
    const { stt, recognition, setups } = createManaged();
    stt.start();
    await settle();

    expect(mic.getUserMedia).not.toHaveBeenCalled();
    expect(recognition.starts).toEqual([{ track: null, processLocally: true }]);
    expect(setups.at(-1)?.microphone).toBe("browser");
  });

  it("is not used when the session is not on-device", async () => {
    const mic = installFakeMicrophone();
    const { stt, recognition, setups } = createStt({ microphone: "managed" });
    stt.start();
    await settle();

    expect(mic.getUserMedia).not.toHaveBeenCalled();
    expect(recognition.starts).toEqual([{ track: null, processLocally: false }]);
    expect(setups.at(-1)?.microphone).toBe("browser");
  });

  it("is dropped when on-device recognition falls back mid-session", async () => {
    const mic = installFakeMicrophone();
    const { stt, recognition, setups, errors } = createManaged();
    stt.start();
    await settle();
    recognition.emitStart();

    recognition.emitError("service-not-allowed");
    recognition.emitEnd();
    await settle(200);

    expect(errors).toEqual([]);
    expect(mic.tracks[0].readyState).toBe("ended");
    expect(recognition.starts.at(-1)).toEqual({ track: null, processLocally: false });
    expect(setups.at(-1)).toEqual({
      onDevice: false,
      onDeviceStatus: "available",
      microphone: "browser",
    });
  });

  it("reports a denied microphone instead of listening", async () => {
    installFakeMicrophone({ name: "NotAllowedError" });
    const { stt, recognition, errors } = createManaged();
    stt.start();
    await settle();

    expect(recognition.starts).toEqual([]);
    expect(errors.map((e) => e.code)).toEqual(["not-allowed"]);
  });

  it("carries on with the browser microphone if the feed dies", async () => {
    const mic = installFakeMicrophone();
    const { stt, recognition, setups } = createManaged();
    stt.start();
    await settle();
    recognition.emitStart();

    mic.tracks[0].readyState = "ended";
    recognition.emitEnd();
    await settle(200);

    expect(recognition.starts.at(-1)?.track).toBeNull();
    expect(setups.at(-1)?.microphone).toBe("browser");
    expect(stt.isListeningActive()).toBe(true);
  });

  it("closes a feed that arrives after stop", async () => {
    let openMicrophone: () => void = () => {};
    const mic = installFakeMicrophone(
      null,
      new Promise<void>((resolve) => (openMicrophone = resolve)),
    );
    const { stt, recognition } = createManaged();
    stt.start();
    await settle();
    expect(mic.getUserMedia).toHaveBeenCalledTimes(1);

    stt.stop();
    openMicrophone();
    await settle();

    expect(recognition.starts).toEqual([]);
    expect(mic.tracks).toHaveLength(1);
    expect(mic.tracks[0].readyState).toBe("ended");
  });

  it("a quick stop then start ends up with one live feed", async () => {
    let openMicrophone: () => void = () => {};
    const mic = installFakeMicrophone(
      null,
      new Promise<void>((resolve) => (openMicrophone = resolve)),
    );
    const { stt, recognition } = createManaged();
    stt.start();
    await settle();
    stt.stop();
    stt.start();
    openMicrophone();
    await settle();

    const live = mic.tracks.filter((t) => t.readyState === "live");
    expect(live).toHaveLength(1);
    expect(recognition.starts).toEqual([{ track: live[0], processLocally: true }]);
  });
});

describe("on-device recognition when a hung recogniser is replaced", () => {
  it("keeps the new recogniser on the device", async () => {
    enableFakeOnDeviceRecognition("available");
    const { stt, recognition, errors } = createStt({ onDeviceRecognition: "require" });
    stt.start();
    await settle();
    recognition.emitStart();
    expect(recognition.starts).toEqual([{ track: null, processLocally: true }]);

    // The browser never ends this session: not after stop(), not after abort().
    stt.stop({ lastResultWaitMs: 600 });
    await settle(600);
    stt.start();
    await settle(1);
    expect(recognition.abortCalls).toBe(1);
    await settle(1100);

    const fresh = FakeSpeechRecognition.last;
    expect(fresh).not.toBe(recognition);
    expect(fresh.starts).toEqual([{ track: null, processLocally: true }]);
    expect(stt.getRecognitionSetup().onDevice).toBe(true);
    expect(errors).toEqual([]);
  });
});

describe("managed microphone when a shared microphone stream is given", () => {
  it("opens no second microphone: the session listens on a copy of the shared stream", async () => {
    const mic = installFakeMicrophone();
    enableFakeOnDeviceRecognition("available");
    const shared = new FakeMicTrack();
    const { stt, recognition, setups } = createStt({
      microphone: "managed",
      onDeviceRecognition: "prefer",
      audioTrack: () => shared as unknown as MediaStreamTrack,
    });
    stt.start();
    await settle();

    expect(mic.getUserMedia).not.toHaveBeenCalled();
    expect(shared.copies).toHaveLength(1);
    expect(recognition.starts).toEqual([
      { track: shared.copies[0], processLocally: true },
    ]);
    expect(setups.at(-1)?.microphone).toBe("browser");
  });

  it("opens its own feed again when no shared stream is given", async () => {
    const mic = installFakeMicrophone();
    const { stt, recognition } = createManaged();
    stt.start();
    await settle();

    expect(mic.getUserMedia).toHaveBeenCalledTimes(1);
    expect(recognition.starts[0].track).toBe(mic.tracks[0]);
  });
});

describe("managed microphone that returns no text", () => {
  it("switches back to the browser microphone and keeps listening", async () => {
    const mic = installFakeMicrophone();
    const { stt, recognition, setups, errors, finals } = createManaged();
    stt.start();
    await settle();
    recognition.emitStart();

    recognition.emitResults([{ text: "", final: true }]);
    expect(setups.at(-1)?.microphone).toBe("managed");
    recognition.emitResults([
      { text: "", final: true },
      { text: "", final: true },
    ]);

    expect(setups.at(-1)?.microphone).toBe("browser");
    expect(mic.tracks[0].readyState).toBe("ended");

    recognition.emitEnd();
    await settle(200);
    expect(recognition.starts.at(-1)?.track).toBeNull();
    expect(errors).toEqual([]);

    recognition.emitStart();
    recognition.emitResults([{ text: "now it works", final: true }]);
    stt.stop();
    expect(finals).toEqual(["now it works"]);
  });

  it("does not ask for the feed again after it proved unusable", async () => {
    const mic = installFakeMicrophone();
    const { stt, recognition } = createManaged();
    stt.start();
    await settle();
    recognition.emitStart();
    recognition.emitResults([
      { text: "", final: true },
      { text: "", final: true },
    ]);
    recognition.emitEnd();
    await settle(200);
    stt.stop();
    recognition.emitEnd();

    stt.start();
    await settle();
    expect(mic.getUserMedia).toHaveBeenCalledTimes(1);
    expect(recognition.starts.at(-1)?.track).toBeNull();
  });

  it("keeps the feed once it has produced text", async () => {
    installFakeMicrophone();
    const { stt, recognition, setups } = createManaged();
    stt.start();
    await settle();
    recognition.emitStart();
    recognition.emitResults([
      { text: "hello", final: true },
      { text: "", final: true },
      { text: "", final: true },
    ]);

    expect(setups.at(-1)?.microphone).toBe("managed");
    expect(stt.isListeningActive()).toBe(true);
  });

  it("works together with on-device recognition", async () => {
    enableFakeOnDeviceRecognition("available");
    const mic = installFakeMicrophone();
    const { stt, recognition } = createStt({
      microphone: "managed",
      onDeviceRecognition: "require",
    });
    stt.start();
    await settle();

    expect(recognition.starts).toEqual([
      { track: mic.tracks[0], processLocally: true },
    ]);
  });
});
