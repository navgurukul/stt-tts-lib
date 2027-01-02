import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeSpeechRecognition,
  installFakeSpeechRecognition,
} from "./helpers/fake-speech-recognition";

vi.mock("@realtimex/piper-tts-web", () => ({
  TtsSession: class {},
  download: vi.fn(),
  stored: vi.fn(async () => []),
  WASM_BASE: "https://example.invalid/piper_phonemize",
}));
vi.mock("@ricky0123/vad-web", () => ({
  getDefaultRealTimeVADOptions: () => ({}),
  MicVAD: { new: vi.fn() },
}));
vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} } }));

import { createSpeechToSpeechControls } from "../src/consumer/speech-to-speech";
import { speechRuntime } from "../src/consumer/runtime";
import { internalSpeechState } from "../src/internal/speech-state";
import type { VADController } from "../src/stt/vad-controller";
import type { SpeechToSpeechInitConfig } from "../src/consumer/types";
import { EchoGuard } from "../src/consumer/echo-guard";

/** What the assistant plays at sample `i`: speech is never steady. */
const speech = (i: number) => 0.1 + 0.07 * Math.sin(i * 0.9) + 0.02 * Math.sin(i * 2.3);

/**
 * A room. The assistant speaks; the microphone hears `coupling` of it
 * `lag` samples later, plus whatever the user says.
 */
function room(guard: EchoGuard, coupling: number, lag = 3) {
  let i = 0;
  return {
    /** The assistant speaks for `samples`, the user at level `user`. */
    speaks(samples: number, user = 0) {
      for (let n = 0; n < samples; n++, i++) {
        const echo = i >= lag ? speech(i - lag) * coupling : 0;
        guard.sample(echo + user, speech(i));
      }
    },
    /** The assistant stops, and starts again later. */
    pause() {
      guard.clearLevels();
      i = 0;
    },
  };
}

describe("EchoGuard", () => {
  it("has no opinion before it has heard the assistant for a while", () => {
    const guard = new EchoGuard();
    expect(guard.louderThanEcho()).toBeNull();
    room(guard, 0.3).speaks(4);
    expect(guard.louderThanEcho()).toBeNull();
  });

  it("has an opinion after half a second, in time for the first echo the VAD reports", () => {
    const guard = new EchoGuard();
    room(guard, 0.3).speaks(10);
    expect(guard.louderThanEcho()).toBe(false);
  });

  it("takes the assistant's own echo for echo, loud or faint", () => {
    for (const coupling of [0.5, 0.1, 0.03]) {
      const guard = new EchoGuard();
      const r = room(guard, coupling);
      for (let n = 0; n < 40; n++) {
        r.speaks(1);
        if (n >= 10) expect(guard.louderThanEcho()).not.toBe(true);
      }
    }
  });

  it("is not fooled by the echo arriving late", () => {
    // Without lining the two up, the start of every stretch looks like
    // "assistant loud, microphone silent", and the echo then looks loud.
    for (const lag of [0, 2, 5, 7, 12, 16]) {
      const guard = new EchoGuard();
      const r = room(guard, 0.25, lag);
      r.speaks(40);
      expect(guard.lagSamples()).toBe(lag);
      for (let stretch = 0; stretch < 5; stretch++) {
        r.pause();
        for (let n = 0; n < 12; n++) {
          r.speaks(1);
          expect(guard.louderThanEcho()).not.toBe(true);
        }
      }
      expect(guard.coupling()!).toBeGreaterThan(0.15);
    }
  });

  it("hears the user over the echo", () => {
    const guard = new EchoGuard();
    const r = room(guard, 0.25);
    r.speaks(20);
    r.speaks(5, 0.2);
    expect(guard.louderThanEcho()).toBe(true);
    expect(guard.userOverEcho()).toBe(true);
  });

  it("hears a loud word when no echo reaches the microphone and the assistant speaks in phrases", () => {
    // Earphones: only a little room noise at the microphone, about -69 dB.
    const noise = (i: number) => 0.00035 * (1 + 0.3 * Math.sin(i * 1.7) + 0.2 * Math.sin(i * 0.37));
    // Half a second of speech, half a second nearly silent, and so on.
    const phrases = (i: number) => speech(i) * (i % 20 < 10 ? 1 : 0.05);
    const guard = new EchoGuard();
    for (let i = 0; i < 20; i++) guard.sample(noise(i), phrases(i));
    // One word at about -18 dB, for 350 ms. It makes the delay look new, and
    // the guard must not learn "the echo" from the word itself (issue 30).
    for (let i = 20; i < 27; i++) guard.sample(noise(i) + 0.13, phrases(i));
    expect(guard.lagSamples()).not.toBe(3);
    expect(guard.userOverEcho()).toBe(true);
  });

  it("starts afresh when the delay turns out wrong before much has been learnt with it", () => {
    // Loudspeakers whose sound comes back late. What was taken with the
    // assumed delay says "hardly any echo"; keeping that would call the
    // assistant's own voice the user.
    const guard = new EchoGuard();
    const r = room(guard, 0.25, 7);
    let fed = 0;
    while (guard.lagSamples() !== 7 && fed < 40) {
      r.speaks(1);
      fed++;
    }
    expect(guard.lagSamples()).toBe(7);
    for (let n = 0; n < 10; n++) {
      r.speaks(1);
      expect(guard.userOverEcho()).not.toBe(true);
    }
    expect(guard.coupling()!).toBeGreaterThan(0.15);
  });

  it("does not take one loud moment for the user", () => {
    const guard = new EchoGuard();
    const r = room(guard, 0.25);
    r.speaks(20);
    r.speaks(1, 0.5);
    expect(guard.userOverEcho()).toBe(false);
  });

  it("does not take a user as loud as the echo for the user", () => {
    // Nothing can: the two cannot be told apart by loudness.
    const guard = new EchoGuard();
    const r = room(guard, 0.5);
    r.speaks(20);
    r.speaks(5, 0.01);
    expect(guard.louderThanEcho()).toBe(false);
  });

  it("hears the user where echo cancellation leaves almost nothing", () => {
    const guard = new EchoGuard();
    const r = room(guard, 0.005);
    r.speaks(20);
    r.speaks(5, 0.05);
    expect(guard.louderThanEcho()).toBe(true);
  });

  it("is not thrown by the user having spoken over part of the reply", () => {
    const guard = new EchoGuard();
    const r = room(guard, 0.2);
    r.speaks(40);
    r.speaks(10, 0.3); // the user, for half a second
    r.speaks(20);
    expect(guard.louderThanEcho()).toBe(false);
    expect(guard.coupling()!).toBeLessThan(0.3);
  });

  it("has no opinion while the assistant is silent", () => {
    const guard = new EchoGuard();
    room(guard, 0.2).speaks(20);
    for (let i = 0; i < 15; i++) guard.sample(0.1, 0);
    expect(guard.louderThanEcho()).toBeNull();
  });

  it("keeps what it learnt between replies, and forgets it on reset", () => {
    const guard = new EchoGuard();
    room(guard, 0.2, 5).speaks(30);
    guard.clearLevels();
    expect(guard.coupling()).not.toBeNull();
    expect(guard.lagSamples()).toBe(5);
    guard.reset();
    expect(guard.coupling()).toBeNull();
    expect(guard.lagSamples()).toBe(3);
  });

  it("forgets what it measured with the wrong delay", () => {
    // 250 ms round trip against the 150 assumed: the first ratios compare
    // the microphone with the wrong moment.
    const guard = new EchoGuard();
    const r = room(guard, 0.25, 5);
    r.speaks(40);
    expect(guard.lagSamples()).toBe(5);
    expect(guard.coupling()!).toBeGreaterThan(0.15);
    expect(guard.userOverEcho()).toBe(false);
  });

  it("says when it has too few levels to reach back by its delay", () => {
    const guard = new EchoGuard();
    expect(guard.tooFewLevels()).toBe(true);
    // The delay is 150 ms (three samples) until measured: the fourth sample is the first with one to compare.
    for (let i = 0; i < 3; i++) guard.sample(0.03, 0.1);
    expect(guard.tooFewLevels()).toBe(true);
    expect(guard.louderThanEcho()).toBeNull();
    guard.sample(0.03, 0.1);
    expect(guard.tooFewLevels()).toBe(false);
    guard.sample(0.03, 0.1);
    expect(guard.louderThanEcho()).toBe(false);
    guard.clearLevels();
    expect(guard.tooFewLevels()).toBe(true);
    expect(guard.coupling()).not.toBeNull();
  });

  it("gives the numbers behind its opinion", () => {
    const guard = new EchoGuard();
    expect(guard.numbers()).toEqual({
      micDb: null,
      echoDb: null,
      louderForMs: 0,
      lagMs: 150,
      learntFrom: 0,
      samples: 0,
    });
    // The assistant at -18 dB, an eighth of it (18 dB less) at the microphone.
    for (let i = 0; i < 30; i++) guard.sample(1 / 64, 1 / 8);
    const echo = guard.numbers();
    expect(echo.micDb).toBe(-36);
    expect(echo.echoDb).toBe(-36);
    expect(echo.louderForMs).toBe(0);
    expect(echo.samples).toBe(30);
    expect(echo.learntFrom).toBeGreaterThan(20);
    // The user speaks over it for 200 ms.
    for (let i = 0; i < 4; i++) guard.sample(1 / 4, 1 / 8);
    const user = guard.numbers();
    expect(user.micDb).toBeGreaterThan(-20);
    expect(user.echoDb).toBe(-36);
    expect(user.louderForMs).toBe(200);
    // Asking changes nothing.
    expect(guard.numbers()).toEqual(user);
    expect(guard.userOverEcho()).toBe(true);
  });

  it("has no echo to name while the assistant is silent", () => {
    const guard = new EchoGuard();
    for (let i = 0; i < 30; i++) guard.sample(0.01, 0.1);
    for (let i = 0; i < 12; i++) guard.sample(0.2, 0);
    expect(guard.numbers().echoDb).toBeNull();
    expect(guard.numbers().micDb).not.toBeNull();
  });

  it("falls back to 6 dB for a margin that is not a number", () => {
    for (const bad of [Number.NaN, -3, "6" as unknown as number]) {
      const guard = new EchoGuard(bad);
      const r = room(guard, 0.25);
      r.speaks(20);
      expect(guard.userOverEcho()).toBe(false);
      r.speaks(5, 0.2);
      expect(guard.userOverEcho()).toBe(true);
    }
  });

  it("uses the margin it is given", () => {
    const strict = new EchoGuard(12);
    const loose = new EchoGuard(3);
    for (const guard of [strict, loose]) {
      const r = room(guard, 0.2);
      r.speaks(20);
      r.speaks(8, 0.02); // about 6 dB over the echo
    }
    expect(strict.louderThanEcho()).toBe(false);
    expect(loose.louderThanEcho()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The guard in a conversation
// ---------------------------------------------------------------------------

/** A room: the assistant plays at `out`, `coupling` of it reaches the microphone. */
async function conversation(
  config: Partial<SpeechToSpeechInitConfig> = {},
  levels = true,
  transcribe = true,
) {
  const state = {
    playing: false,
    out: 0.1,
    coupling: 0.3,
    user: 0,
    speechMs: 0,
    /** When the speech the VAD hears began; null: use `speechMs` as it is. */
    speechFrom: null as number | null,
    /** Are frames arriving from the microphone? */
    micOpen: true,
    /** The words of the clips that sounded lately. */
    said: [] as string[],
  };
  const listeners = new Set<(playing: boolean) => void>();
  const paused: number[] = [];
  const player: Record<string, unknown> = {
    isPlaying: () => state.playing,
    getQueueSize: () => 0,
    getAgentQueueSize: () => 0,
    setPlayingChangeCallback: () => {},
    addPlayingChangeListener: (cb: (playing: boolean) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    enqueue: () => {},
    getRecentlySpokenText: () => state.said,
    pauseKeepingPosition: () => {
      paused.push(Date.now());
      state.playing = false;
      listeners.forEach((fn) => fn(false));
    },
    discardAgentAudio: () => {},
    discardFillers: () => {},
    discardQueuedBefore: () => {},
    stopAndClear: () => {
      state.playing = false;
    },
    stop: () => {},
    resume: () => {},
  };
  if (levels) player.getOutputLevel = () => (state.playing ? state.out : 0);
  const on = {
    start: new Set<() => void>(),
    stop: new Set<() => void>(),
    misfire: new Set<() => void>(),
    sound: new Set<() => void>(),
  };
  const vad = {
    prepare: async () => {},
    start: async () => {},
    stop: () => {},
    destroy: () => {},
    isActive: () => true,
    onVoiceStart: (fn: () => void) => (on.start.add(fn), () => {}),
    onVoiceStop: (fn: () => void) => (on.stop.add(fn), () => {}),
    onVoiceMisfire: (fn: () => void) => (on.misfire.add(fn), () => {}),
    onSoundStart: (fn: () => void) => (on.sound.add(fn), () => {}),
    onError: () => () => {},
    getInputLevel: () =>
      state.micOpen
        ? (state.playing ? state.out * state.coupling : 0) + state.user
        : null,
    getSpeechMsSince: (since: number) =>
      state.speechFrom === null
        ? state.speechMs
        : Math.max(0, Date.now() - Math.max(since, state.speechFrom)),
  };
  speechRuntime.stsInit = {
    stt: { mode: "vad", listenAhead: false },
    tts: {},
    ...config,
  } as SpeechToSpeechInitConfig;
  speechRuntime.stt = null;
  speechRuntime.vad = vad as unknown as VADController;
  const finals: string[] = [];
  const logs: string[] = [];
  const controls = createSpeechToSpeechControls(
    { onFinalTranscript: (text) => finals.push(text), onLog: (message) => logs.push(message) },
    { player: player as any },
  );
  await controls.startConversation();
  if (transcribe) await controls.startTranscription();
  return {
    state,
    paused,
    finals,
    logs,
    controls,
    /** The assistant speaks for `ms`. */
    assistantSpeaks: (ms = 1000) => {
      state.playing = true;
      listeners.forEach((fn) => fn(true));
      vi.advanceTimersByTime(ms);
    },
    assistantStops: () => {
      state.playing = false;
      listeners.forEach((fn) => fn(false));
    },
    voiceStart: () => on.start.forEach((fn) => fn()),
    voiceStop: () => on.stop.forEach((fn) => fn()),
    /** The VAD's first frame of speech. */
    soundStart: () => on.sound.forEach((fn) => fn()),
    /** The VAD calls the sound too short to be speech. */
    misfire: () => {
      on.misfire.forEach((fn) => fn());
      FakeSpeechRecognition.settle();
    },
    /** The recogniser, open while waiting, reports this text. */
    hears: (text: string) => {
      const rec = FakeSpeechRecognition.last;
      expect(rec.open && !rec.stopping).toBe(true);
      rec.emitStart();
      rec.emitResults([{ text, final: false }]);
    },
  };
}

describe("the echo guard in a conversation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installFakeSpeechRecognition();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    speechRuntime.stt?.destroy();
    speechRuntime.stt = null;
    speechRuntime.vad = null;
    speechRuntime.stsInit = null;
    internalSpeechState.setSpeaking(false);
  });

  it("does not pause the assistant for its own voice", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.voiceStart(); // the VAD hears the loudspeaker
    vi.advanceTimersByTime(2000);
    t.voiceStop();
    expect(t.paused).toEqual([]);
    expect(t.finals).toEqual([]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
  });

  it("pauses the assistant when the user speaks over it", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.state.user = 0.2;
    vi.advanceTimersByTime(300);
    t.voiceStart();
    expect(t.paused.length).toBe(1);
  });

  it("says what it went by when it ignores a sound", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.voiceStart(); // echo: ignored
    const line = t.logs.find((l) => l.includes("no louder than the assistant's echo"));
    // The assistant at 0.1 (-20 dB), 0.3 of it at the microphone (-30 dB).
    expect(line).toContain("the microphone was not louder than the echo for 150 ms");
    expect(line).toContain("microphone -30 dB, echo expected -30 dB, louder for 0 ms, delay 150 ms");
    expect(line).toContain("20 in this stretch");
    expect(line).toContain("microphone frames never missing");
  });

  // Issue 30: on a Bluetooth headset, where there is no echo at all, the
  // guard ignored a tester's loud word in 13 of 24 tries. A microphone that
  // delivers its sound in bursts leaves the guard without levels, and it
  // then said "the assistant's own voice" where it could not tell.
  it("cannot tell whose voice it is when the microphone's frames had just been missing, and lets it through", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.state.micOpen = false; // frames stop coming for 200 ms
    vi.advanceTimersByTime(200);
    t.state.micOpen = true;
    vi.advanceTimersByTime(100);
    t.voiceStart();
    expect(t.logs.some((l) => l.includes("no louder than the assistant's echo"))).toBe(false);
    const line = t.logs.find((l) => l.includes("Cannot tell after a gap in microphone frames"));
    // Frames came back one sample (50 ms) before the VAD spoke up, and the
    // guard, with two samples to go by, has no echo to compare with.
    expect(line).toContain("taking it as speech (cannot tell: the microphone's frames had stopped coming");
    expect(line).toContain("echo expected not known");
    expect(line).toContain("microphone frames last missing for 200 ms, 50 ms ago");
    expect(line).toContain("2 in this stretch");
    expect(t.paused.length).toBe(1);
  });

  it("cannot tell either while the frames are still missing", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.state.micOpen = false;
    vi.advanceTimersByTime(200);
    // A burst of frames reaches the VAD before the guard has looked again.
    t.voiceStart();
    const line = t.logs.find((l) => l.includes("Cannot tell after a gap in microphone frames"));
    // The guard looks every 50 ms: it missed them first 50 ms in.
    expect(line).toContain("no microphone frames for 150 ms");
    expect(line).toContain("0 in this stretch");
    expect(t.paused.length).toBe(1);
  });

  it("tells again once enough frames have come since the gap", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.state.micOpen = false;
    vi.advanceTimersByTime(200);
    t.state.micOpen = true;
    vi.advanceTimersByTime(300);
    t.voiceStart(); // the VAD hears the loudspeaker
    const line = t.logs.find((l) => l.includes("no louder than the assistant's echo"));
    expect(line).toContain("(the microphone was not louder than the echo for 150 ms;");
    expect(line).toContain("microphone frames last missing for 200 ms, 250 ms ago");
    expect(t.logs.some((l) => l.includes("Cannot tell"))).toBe(false);
    expect(t.paused).toEqual([]);
  });

  it("says what it went by when it takes a sound back as the user's", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.voiceStart(); // echo: ignored
    t.state.user = 0.2;
    vi.advanceTimersByTime(500);
    const line = t.logs.find((l) => l.includes("The user is speaking"));
    expect(line).toContain("(the microphone was louder than the echo for 150 ms;");
    expect(line).toContain("echo expected -30 dB");
    expect(line).toMatch(/louder for [1-9]\d* ms/);
    expect(t.paused.length).toBe(1);
  });

  it("notices the user who starts while the VAD is still on the echo", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.voiceStart(); // echo: ignored
    expect(t.paused).toEqual([]);
    // No second start comes from the VAD; the guard has to see it.
    t.state.user = 0.2;
    vi.advanceTimersByTime(500);
    expect(t.paused.length).toBe(1);
  });

  it("starts a turn for an answer given before the VAD let go of the echo", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.voiceStart(); // echo: ignored
    t.assistantStops();
    vi.advanceTimersByTime(250);
    expect(FakeSpeechRecognition.instances.at(-1)?.startCalls ?? 0).toBe(0);
    // The user answers; the VAD is still in the same stretch of speech.
    t.state.user = 0.2;
    t.state.speechMs = 300;
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.last.emitStart();
    FakeSpeechRecognition.last.emitResults([{ text: "forty two", final: false }]);
    t.voiceStop();
    expect(t.finals).toEqual(["forty two"]);
  });

  it("does not start a turn for the room ringing after the reply", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.voiceStart();
    t.assistantStops();
    vi.advanceTimersByTime(1500);
    t.voiceStop();
    expect(t.finals).toEqual([]);
    expect(FakeSpeechRecognition.instances.at(-1)?.startCalls ?? 0).toBe(0);
  });

  it("stops watching when the reply and the echo are over", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.assistantStops();
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(1); // it may only be pausing
    vi.advanceTimersByTime(1500);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is off when asked, and the echo then pauses the assistant as before", async () => {
    const t = await conversation({ echoGuard: false });
    t.assistantSpeaks();
    t.voiceStart();
    expect(t.paused.length).toBe(1);
  });

  it("is off with a player that cannot report its level", async () => {
    const t = await conversation({}, false);
    t.assistantSpeaks();
    t.voiceStart();
    expect(t.paused.length).toBe(1);
  });

  it("lets everything through until it has heard the assistant for a while", async () => {
    const t = await conversation();
    t.assistantSpeaks(100);
    t.voiceStart();
    expect(t.paused.length).toBe(1);
  });

  it("accepts a wider margin", async () => {
    const t = await conversation({ echoGuard: { marginDb: 20 } });
    t.assistantSpeaks();
    t.state.user = 0.1; // 12 dB over the echo: not enough for 20
    vi.advanceTimersByTime(500);
    t.voiceStart();
    expect(t.paused).toEqual([]);
  });

  it("learns nothing from the introduction, played before the microphone is open", async () => {
    const t = await conversation({}, true, false);
    t.state.micOpen = false;
    t.assistantSpeaks(3000); // the introduction
    t.state.micOpen = true;
    await t.controls.startTranscription();
    vi.advanceTimersByTime(600);
    t.voiceStart(); // the VAD hears the loudspeaker
    vi.advanceTimersByTime(1000);
    expect(t.paused).toEqual([]);
  });

  it("learns nothing while no frames come from the microphone", async () => {
    const t = await conversation();
    t.state.micOpen = false; // stalled, or being reopened
    t.assistantSpeaks(3000);
    t.state.micOpen = true;
    vi.advanceTimersByTime(600);
    t.voiceStart();
    vi.advanceTimersByTime(1000);
    expect(t.paused).toEqual([]);
  });

  it("opens no turn while the microphone is paused, whatever it hears", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.voiceStart(); // echo: ignored, and remembered as suspect
    t.controls.pauseMicrophone();
    t.state.user = 0.5; // a cough
    vi.advanceTimersByTime(600);
    t.voiceStop();
    t.state.user = 0;
    vi.advanceTimersByTime(600);
    expect(t.paused).toEqual([]);
    expect(internalSpeechState.isSpeaking()).toBe(false);
    // Nor later, once the pause is over.
    t.controls.resumeMicrophone();
    t.state.user = 0.5;
    vi.advanceTimersByTime(600);
    expect(t.paused).toEqual([]);
  });

  it("forgets the suspicion when the VAD's stretch of speech ends", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.voiceStart(); // echo
    t.voiceStop();
    t.state.user = 0.5; // a clap: the VAD reports nothing
    vi.advanceTimersByTime(600);
    expect(t.paused).toEqual([]);
  });

  it("takes an answer given a moment after the reply, the VAD being a frame short", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.assistantStops();
    vi.advanceTimersByTime(400); // the room is quiet
    t.state.speechFrom = Date.now();
    vi.advanceTimersByTime(224); // seven frames: when the VAD reports speech
    t.voiceStart();
    expect(internalSpeechState.isSpeaking()).toBe(true);
  });

  it("does not take the last of the echo for an answer", async () => {
    const t = await conversation();
    t.assistantSpeaks();
    t.state.speechFrom = Date.now() - 500; // the VAD has been on the echo
    t.assistantStops();
    vi.advanceTimersByTime(100);
    t.voiceStart();
    expect(internalSpeechState.isSpeaking()).toBe(false);
    // The echo dies away: nothing more is heard.
    t.state.speechFrom = null;
    vi.advanceTimersByTime(3000);
    expect(internalSpeechState.isSpeaking()).toBe(false);
    // Even if the VAD never says its stretch of speech ended.
    vi.advanceTimersByTime(4000);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("a short sound, with the recogniser listening ahead", () => {
    const listeningAhead = { stt: { mode: "vad", listenAhead: true } } as Partial<SpeechToSpeechInitConfig>;

    it("is not a quick answer when it began as the assistant's voice ended", async () => {
      const t = await conversation(listeningAhead);
      FakeSpeechRecognition.settle();
      t.assistantSpeaks();
      FakeSpeechRecognition.settle(); // the recogniser is closed for the reply
      t.assistantStops();
      FakeSpeechRecognition.settle();
      vi.advanceTimersByTime(150);
      t.soundStart(); // began 50 ms after the last of the reply: its tail in the room
      vi.advanceTimersByTime(600);
      t.hears("goodbye"); // the assistant's last word
      t.misfire();
      vi.advanceTimersByTime(2000);
      expect(t.finals).toEqual([]);
    });

    it("is a quick answer when it began after that", async () => {
      const t = await conversation(listeningAhead);
      FakeSpeechRecognition.settle();
      t.assistantSpeaks();
      FakeSpeechRecognition.settle(); // the recogniser is closed for the reply
      t.assistantStops();
      FakeSpeechRecognition.settle();
      vi.advanceTimersByTime(1000);
      t.soundStart();
      vi.advanceTimersByTime(300);
      t.hears("yes");
      t.misfire();
      vi.advanceTimersByTime(2000);
      FakeSpeechRecognition.settle();
      expect(t.finals).toEqual(["yes"]);
    });
  });

  it("accepts a setting that is not there, or not a number", async () => {
    for (const echoGuard of [null, undefined, { marginDb: Number.NaN }]) {
      const t = await conversation({ echoGuard } as never);
      t.assistantSpeaks();
      t.voiceStart(); // echo
      expect(t.paused).toEqual([]);
      t.state.user = 0.3;
      vi.advanceTimersByTime(500);
      expect(t.paused.length).toBe(1);
      t.controls.stopConversation();
    }
  });
});

describe("the echo guard and a lone stop word heard by the recogniser", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installFakeSpeechRecognition();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    speechRuntime.stt?.destroy();
    speechRuntime.stt = null;
    speechRuntime.vad = null;
    speechRuntime.stsInit = null;
    internalSpeechState.setSpeaking(false);
  });

  /** The recogniser listens through the assistant's replies. */
  const always = () =>
    conversation({ stt: { mode: "vad", listenAhead: "always" } } as never);

  it("does not believe a word when nothing at the microphone was louder than the echo", async () => {
    const t = await always();
    t.assistantSpeaks();
    t.hears("no"); // the assistant's own "No.", through the loudspeaker
    vi.advanceTimersByTime(2000);
    expect(t.paused).toEqual([]);
    expect(t.finals).toEqual([]);
  });

  it("believes it when a voice was louder than the echo a moment before", async () => {
    const t = await always();
    t.assistantSpeaks();
    t.state.user = 0.3; // the user says "stop"; the VAD reports nothing
    vi.advanceTimersByTime(300);
    t.state.user = 0;
    vi.advanceTimersByTime(400); // the recogniser is a moment behind
    t.hears("stop");
    vi.advanceTimersByTime(300);
    expect(t.paused.length).toBe(1);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual(["stop"]);
  });

  // The recogniser cannot report a word before it is said.
  it("does not count a sound that comes after the recogniser's report", async () => {
    const t = await always();
    t.assistantSpeaks();
    t.hears("no"); // the assistant's own "No.", through the loudspeaker
    t.state.user = 0.3; // then a cough, while the word settles
    vi.advanceTimersByTime(300);
    t.state.user = 0;
    vi.advanceTimersByTime(2000);
    expect(t.paused).toEqual([]);
    expect(t.finals).toEqual([]);
  });

  // The guard heard a voice, so the word is the user's, whatever the
  // assistant was saying. Its own words decide only where the guard
  // cannot tell.
  it("believes a voice louder than the echo even when the assistant was saying the same word", async () => {
    const t = await always();
    t.state.said = ["No, that is not right."];
    t.assistantSpeaks();
    t.state.user = 0.3;
    vi.advanceTimersByTime(300);
    t.state.user = 0;
    vi.advanceTimersByTime(400);
    t.hears("no");
    vi.advanceTimersByTime(300);
    expect(t.paused.length).toBe(1);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual(["no"]);
  });

  // A pause that turned out to be the assistant's own voice is no
  // evidence of a voice at the microphone, unlike any other false pause.
  it("does not believe a stop word after a pause for the assistant's own echo", async () => {
    const t = await always();
    t.state.said = ["First, the sun heats the oceans.", "No."];
    t.assistantSpeaks();
    t.state.user = 0.3; // something louder than the echo
    vi.advanceTimersByTime(300);
    t.voiceStart();
    expect(t.paused.length).toBe(1);
    t.hears("first the sun"); // and the recogniser wrote the assistant's words
    t.state.user = 0;
    vi.advanceTimersByTime(600);
    t.voiceStop(); // its own echo: the reply carries on
    t.assistantSpeaks(1000);
    t.hears("first the sun no"); // the assistant's own "No."
    vi.advanceTimersByTime(2000);
    expect(t.paused.length).toBe(1);
    expect(t.finals).toEqual([]);
  });

  it("does not believe it when that voice was more than 2.2 s before the report", async () => {
    const t = await always();
    t.assistantSpeaks();
    t.state.user = 0.3;
    vi.advanceTimersByTime(300);
    t.state.user = 0;
    vi.advanceTimersByTime(3000);
    t.hears("stop");
    vi.advanceTimersByTime(2000);
    expect(t.paused).toEqual([]);
  });

  // While the reply is paused there is no echo to compare with, so the
  // guard says nothing. The VAD having taken the sound for speech is the
  // evidence then. The price: after a cough that pauses the reply, a lone
  // stop word in the assistant's own echo is believed for 2.2 s.
  it("believes a word that arrives after the VAD paused the reply for it and found no words", async () => {
    const t = await always();
    t.assistantSpeaks();
    t.state.user = 0.3;
    vi.advanceTimersByTime(300);
    t.voiceStart();
    expect(t.paused.length).toBe(1);
    t.state.user = 0;
    vi.advanceTimersByTime(600);
    t.voiceStop(); // no words yet: the reply carries on
    t.assistantSpeaks(1800);
    t.hears("stop"); // 2.7 s after the voice was last louder than the echo
    vi.advanceTimersByTime(300);
    expect(t.paused.length).toBe(2);
    vi.advanceTimersByTime(500);
    FakeSpeechRecognition.settle();
    expect(t.finals).toEqual(["stop"]);
  });
});
