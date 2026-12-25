/**
 * Stand-in for the browser's audio output, modelled on Chrome: a context can
 * begin "suspended" and open later, time passes only when the test says so,
 * and `onended` comes after `stop()` has returned, not during it.
 */
export class FakeAudioOutput {
  static last: FakeAudioOutput;
  /** New contexts begin suspended and wait for `opens()`. */
  static startSuspended = false;

  state: "suspended" | "running" = FakeAudioOutput.startSuspended
    ? "suspended"
    : "running";
  currentTime = 0;
  destination = {};
  /** Every clip that was started, and whether it is still sounding. */
  clips: { samples: Float32Array; sounding: boolean; end: () => void }[] = [];
  /**
   * The user has clicked or pressed a key. As in Chrome, a `resume()` asked
   * for before that stays waiting until the page asks once more.
   */
  userActive = false;
  private waiting: Array<() => void> = [];

  constructor() {
    FakeAudioOutput.last = this;
  }

  resume(): Promise<void> {
    if (this.userActive) this.opens();
    if (this.state === "running") return Promise.resolve();
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  /** The browser lets the page make sound. */
  opens(): void {
    this.state = "running";
    for (const resolve of this.waiting.splice(0)) resolve();
  }

  async close(): Promise<void> {}

  /** The first sample of each clip that is sounding now: the tests' name for it. */
  sounding(): number[] {
    return this.clips.filter((c) => c.sounding).map((c) => c.samples[0]);
  }

  createBuffer(_channels: number, length: number) {
    const samples = new Float32Array(length);
    return { getChannelData: () => samples };
  }

  createGain() {
    return { gain: { value: 1 }, connect() {} };
  }

  createBufferSource() {
    const clips = this.clips;
    let clip: (typeof clips)[number] | null = null;
    const source = {
      buffer: null as null | { getChannelData(channel: number): Float32Array },
      onended: null as null | (() => void),
      connect() {},
      start() {
        clip = {
          samples: source.buffer!.getChannelData(0),
          sounding: true,
          end: () => source.stop(),
        };
        clips.push(clip);
      },
      stop() {
        if (!clip?.sounding) return;
        clip.sounding = false;
        queueMicrotask(() => source.onended?.());
      },
    };
    return source;
  }
}

export function installFakeAudioOutput(startSuspended = false): void {
  FakeAudioOutput.startSuspended = startSuspended;
  (window as unknown as Record<string, unknown>).AudioContext = FakeAudioOutput;
}

/** Let promises and `onended` run. */
export async function settleAudio(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
