import { describe, expect, it } from "vitest";
import { HF_BASE } from "@realtimex/piper-tts-web";
import { VOICES_BASE, VOICES_REVISION } from "../src/tts/voice-source";

// The real Piper package, not a mock: its voice list has to fit the repo and
// the commit named here. If a new version of it moves to another repo, this fails.
describe("where the Piper voices come from", () => {
  it("is one commit of the Piper package's own repo, not a branch", () => {
    expect(VOICES_REVISION).toMatch(/^[0-9a-f]{40}$/);
    expect(HF_BASE).toMatch(/\/resolve\/main$/);
    expect(VOICES_BASE).toBe(HF_BASE.replace(/main$/, VOICES_REVISION));
  });
});
