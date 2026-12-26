/**
 * Stand-in for `TTSLogic`: no Piper, no download. A test can make the next
 * `initialize()` fail, or hold an `initialize()` or a `synthesize()` back
 * until it says so.
 */
export class FakeTTSLogic {
  static failNextInitialize = false;
  static spoken: string[] = [];
  static hold: Promise<void> | null = null;
  static holdInitialize: Promise<void> | null = null;

  static reset(): void {
    FakeTTSLogic.failNextInitialize = false;
    FakeTTSLogic.spoken = [];
    FakeTTSLogic.hold = null;
    FakeTTSLogic.holdInitialize = null;
  }

  async initialize(): Promise<void> {
    await FakeTTSLogic.holdInitialize;
    if (FakeTTSLogic.failNextInitialize) {
      FakeTTSLogic.failNextInitialize = false;
      throw new Error("voice could not be loaded");
    }
  }

  async synthesize(text: string) {
    FakeTTSLogic.spoken.push(text);
    await FakeTTSLogic.hold;
    return { audio: new Float32Array(1), sampleRate: 22050, duration: 0 };
  }
}
