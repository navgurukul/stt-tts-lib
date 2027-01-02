/**
 * Tells the user's voice from the assistant's own voice coming back
 * through the loudspeaker, by loudness.
 *
 * A voice detector cannot do this: the assistant's voice is speech, and
 * the detector reports it as speech however faint it is. What differs is
 * how loud the microphone is compared with what the assistant is playing.
 * While the assistant speaks alone, that ratio stays near one value (how
 * much of the loudspeaker reaches the microphone). When the user speaks as
 * well, the microphone is louder than that.
 */

/** Levels are smoothed over this many samples (400 ms at 50 ms a sample). */
const WINDOW = 8;
/** Levels kept for one stretch of the assistant speaking (10 s). */
const STRETCH = 200;
/** Ratios remembered: about six seconds of the assistant speaking. */
const HISTORY = 120;
/** No opinion before this many ratios have been seen (100 ms). */
const MIN_HISTORY = 2;
/**
 * After a new delay has been measured, what was learnt with the old one is
 * used until this many ratios (500 ms) have been learnt with the new one.
 * A loud word can make the delay look new by chance, and the first ratios
 * after that are the user's own voice, not the echo (issue 30).
 */
const RELEARN = 10;
/**
 * Only what was learnt from at least this many ratios (one second) is used
 * that way. At the start of a conversation the delay is still a guess, and
 * the few ratios taken with it can say "no echo" where there is one.
 */
const WELL_LEARNT = 20;
/**
 * The microphone must stay louder than the echo for this many samples in
 * a row (150 ms) to count as the user: where a sentence starts, one or
 * two samples can look loud only because the delay is not exact.
 */
const SUSTAINED = 3;
/** Below this level (RMS, full scale 1) the assistant counts as silent. */
export const OUTPUT_SILENT = 0.002;
/**
 * The microphone hears the loudspeaker late: the sound has to cross the
 * room and the audio buffers on both sides. Until the delay has been
 * measured, this many samples (150 ms) is assumed.
 */
const DEFAULT_LAG = 3;
/** The longest delay looked for (800 ms: wireless loudspeakers are slow). */
const MAX_LAG = 16;

/** Power of the `WINDOW` samples ending at `end`; samples before the stretch count as silence. */
function power(levels: number[], end: number): number {
  let sum = 0;
  for (let i = Math.max(0, end - WINDOW + 1); i <= end; i++) {
    sum += levels[i] * levels[i];
  }
  return Math.sqrt(sum / WINDOW);
}

export class EchoGuard {
  /** Levels of the stretch in progress, one pair per sample. */
  private mic: number[] = [];
  private out: number[] = [];
  private ratios: number[] = [];
  /** What was last well learnt with a delay used before this one; see `RELEARN` and `WELL_LEARNT`. */
  private heldCoupling: number | null = null;
  private lag = DEFAULT_LAG;
  private louderFor = 0;
  private readonly margin: number;

  /** @param marginDb how much louder than the echo the microphone must be. */
  constructor(marginDb = 6) {
    const db = Number.isFinite(marginDb) && marginDb >= 0 ? marginDb : 6;
    this.margin = 10 ** (db / 20);
  }

  /**
   * Feed the two levels (RMS) every 50 ms from when the assistant starts
   * to play, and on through short pauses, so that the two stay lined up
   * in time. Call {@link clearLevels} once it has stopped for good.
   */
  sample(micLevel: number, outputLevel: number): void {
    if (!Number.isFinite(micLevel) || !Number.isFinite(outputLevel)) return;
    this.mic.push(micLevel);
    this.out.push(outputLevel);
    if (this.mic.length > STRETCH) {
      this.mic.shift();
      this.out.shift();
    }
    if (this.mic.length % 5 === 0) this.measureLag();
    const ratio = this.ratioNow();
    if (ratio !== null) {
      this.ratios.push(ratio);
      if (this.ratios.length > HISTORY) this.ratios.shift();
    }
    this.louderFor = this.louderThanEcho() === true ? this.louderFor + 1 : 0;
  }

  /**
   * The microphone now, against what the assistant was playing `lag`
   * samples ago. `null` while the assistant, that long ago, was silent.
   */
  private ratioNow(): number | null {
    const now = this.mic.length - 1;
    const then = now - this.lag;
    if (then < 0) return null;
    const out = power(this.out, then);
    if (out < OUTPUT_SILENT) return null;
    return power(this.mic, now) / out;
  }

  /**
   * Find the delay at which the microphone's level follows the
   * assistant's most closely. Speech rises and falls all the time, so
   * where there is an echo the right delay stands out. Where there is
   * none, nothing does, and the delay in use is kept.
   */
  private measureLag(): void {
    const n = this.mic.length;
    // Early in a stretch only short delays can be judged: each needs at
    // least 12 pairs (600 ms) to be compared over.
    const maxLag = Math.min(MAX_LAG, n - 12);
    if (maxLag < 0) return;
    let best = -1;
    let bestAt = this.lag;
    for (let lag = 0; lag <= maxLag; lag++) {
      let sumA = 0;
      let sumB = 0;
      let count = 0;
      for (let i = maxLag; i < n; i++) {
        sumA += this.mic[i];
        sumB += this.out[i - lag];
        count += 1;
      }
      const meanA = sumA / count;
      const meanB = sumB / count;
      let cov = 0;
      let varA = 0;
      let varB = 0;
      for (let i = maxLag; i < n; i++) {
        const a = this.mic[i] - meanA;
        const b = this.out[i - lag] - meanB;
        cov += a * b;
        varA += a * a;
        varB += b * b;
      }
      if (varA === 0 || varB === 0) continue;
      const correlation = cov / Math.sqrt(varA * varB);
      if (correlation > best) {
        best = correlation;
        bestAt = lag;
      }
    }
    if (best >= 0.6 && bestAt !== this.lag) {
      this.lag = bestAt;
      // Ratios taken with the wrong delay compare the microphone with the
      // wrong moment: at the start of a sentence they say "no echo".
      // If there were many, what they had come to serves until there are
      // enough new ones.
      if (this.ratios.length >= WELL_LEARNT) this.heldCoupling = this.coupling();
      this.ratios = [];
      this.louderFor = 0;
    }
  }

  /**
   * How much of the assistant's output reaches the microphone: the lower
   * fifth of the ratios seen, so that stretches where the user also spoke
   * do not raise it. `null` until enough has been heard.
   */
  coupling(): number | null {
    if (this.heldCoupling !== null && this.ratios.length < RELEARN) return this.heldCoupling;
    if (this.ratios.length < MIN_HISTORY) return null;
    const sorted = [...this.ratios].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.2)];
  }

  /** The delay in use, in samples. */
  lagSamples(): number {
    return this.lag;
  }

  /**
   * Is the microphone louder now than the assistant's echo alone would be?
   * `null` when that cannot be told: too little heard so far, or the
   * assistant was silent a moment ago.
   */
  louderThanEcho(): boolean | null {
    const coupling = this.coupling();
    const ratio = this.ratioNow();
    if (coupling === null || ratio === null) return null;
    return ratio > coupling * this.margin;
  }

  /**
   * Is the user speaking over the assistant? True once the microphone has
   * been louder than the echo for 150 ms. `null` when that cannot be told.
   */
  userOverEcho(): boolean | null {
    if (this.louderThanEcho() === null) return null;
    return this.louderFor >= SUSTAINED;
  }

  /**
   * Are there too few levels in this stretch to set the microphone against
   * what the assistant was playing one delay ago? True for the first
   * samples after {@link clearLevels}: until there are more, nothing can
   * be compared.
   */
  tooFewLevels(): boolean {
    return this.mic.length <= this.lag;
  }

  /**
   * The numbers behind the guard's opinion at this moment, for a log line:
   * what it was given and what it made of it. Decides nothing.
   * `micDb`: the microphone's level, smoothed as the guard uses it.
   * `echoDb`: the level the echo alone would have, from what the assistant
   * played and how much of it has reached the microphone so far.
   * Either is null when the guard has nothing to work it out from.
   */
  numbers(): {
    micDb: number | null;
    echoDb: number | null;
    louderForMs: number;
    lagMs: number;
    learntFrom: number;
    samples: number;
  } {
    const toDb = (level: number) => Math.round(20 * Math.log10(Math.max(level, 1e-6)));
    const now = this.mic.length - 1;
    const then = now - this.lag;
    const coupling = this.coupling();
    const out = then >= 0 ? power(this.out, then) : null;
    return {
      micDb: now >= 0 ? toDb(power(this.mic, now)) : null,
      echoDb: coupling !== null && out !== null && out >= OUTPUT_SILENT ? toDb(coupling * out) : null,
      louderForMs: this.louderFor * 50,
      lagMs: this.lag * 50,
      learntFrom: this.ratios.length,
      samples: this.mic.length,
    };
  }

  /** How late the microphone hears the loudspeaker, in milliseconds (at 50 ms a sample). */
  lagMs(): number {
    return this.lag * 50;
  }

  /** The assistant stopped: forget this stretch, keep what was learnt. */
  clearLevels(): void {
    this.mic = [];
    this.out = [];
    this.louderFor = 0;
  }

  /** A new conversation, perhaps a new room or device. */
  reset(): void {
    this.clearLevels();
    this.ratios = [];
    this.heldCoupling = null;
    this.lag = DEFAULT_LAG;
  }
}
