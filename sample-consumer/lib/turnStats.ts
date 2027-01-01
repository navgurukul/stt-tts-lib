import type { TurnCheckEvent } from "speech-to-speech";

/**
 * Collects the `onTurnCheck` events of one conversation and sums them up in
 * a line that is easy to copy into a test report.
 */
export function createTurnStats() {
  let events: TurnCheckEvent[] = [];

  return {
    add(event: TurnCheckEvent) {
      events.push(event);
    },
    reset() {
      events = [];
    },
    /** Null when smart end of turn was not in use. */
    summary(): string | null {
      if (events.length === 0) return null;
      const reasons = { model: 0, timeout: 0, fallback: 0 };
      const endSilence: number[] = [];
      const checkTimes: number[] = [];
      let unanswered = 0;
      for (const event of events) {
        if (event.type === "end") {
          reasons[event.reason] += 1;
          if (event.reason === "model") endSilence.push(event.silenceMs);
        } else if (event.probability === null) {
          unanswered += 1;
        } else {
          checkTimes.push(event.checkMs);
        }
      }
      const median = (values: number[]) => {
        if (values.length === 0) return "n/a";
        const sorted = [...values].sort((a, b) => a - b);
        return `${Math.round(sorted[Math.floor(sorted.length / 2)])}ms`;
      };
      const max = (values: number[]) =>
        values.length ? `${Math.round(Math.max(...values))}ms` : "n/a";
      const turns = reasons.model + reasons.timeout + reasons.fallback;
      return (
        `Smart turn summary: ${turns} turns ended ` +
        `(model ${reasons.model}, timeout ${reasons.timeout}, fallback ${reasons.fallback}); ` +
        `${checkTimes.length} checks answered, median ${median(checkTimes)}, slowest ${max(checkTimes)}; ` +
        `${unanswered} unanswered; ` +
        `silence before a model end: median ${median(endSilence)}`
      );
    },
  };
}
