import { describe, expect, it } from "vitest";
import {
  appendFinalSegment,
  collapseRepeats,
  composeTranscriptText,
  joinWithoutOverlap,
} from "../src/stt/transcript-merge";

describe("joinWithoutOverlap", () => {
  it("joins plain text", () => {
    expect(joinWithoutOverlap("I want to go", "to the market")).toBe(
      "I want to go to the market",
    );
  });

  it("drops a restart overlap of three or more words", () => {
    expect(
      joinWithoutOverlap("please open the door", "open the door for me"),
    ).toBe("please open the door for me");
  });

  it("ignores case and punctuation when matching the overlap", () => {
    expect(
      joinWithoutOverlap("so I said, hello there friend", "Hello there, friend how are you"),
    ).toBe("so I said, hello there friend how are you");
  });

  it("keeps short repeats, which are usually deliberate", () => {
    expect(joinWithoutOverlap("I said no", "no way")).toBe("I said no no way");
  });

  it("adds nothing when the new text is already at the end", () => {
    expect(joinWithoutOverlap("one two three four", "two three four")).toBe(
      "one two three four",
    );
  });

  it("handles empty sides", () => {
    expect(joinWithoutOverlap("", "hello")).toBe("hello");
    expect(joinWithoutOverlap("hello", "")).toBe("hello");
  });
});

describe("composeTranscriptText", () => {
  it("keeps words the speaker repeated on purpose (default mode)", () => {
    expect(composeTranscriptText("", ["no no no"], "", "boundary")).toBe(
      "no no no",
    );
    expect(composeTranscriptText("", ["very very good"], "", "boundary")).toBe(
      "very very good",
    );
    expect(
      composeTranscriptText("the cat sat", ["the cat sat"], "", "boundary"),
    ).toBe("the cat sat");
  });

  it("joins committed text, finals and the interim", () => {
    expect(
      composeTranscriptText("hello there", ["how are", "you"], "today", "boundary"),
    ).toBe("hello there how are you today");
  });

  it("collapses every repeat in aggressive mode (old behaviour)", () => {
    expect(composeTranscriptText("", ["no no no"], "", "aggressive")).toBe("no");
    expect(composeTranscriptText("", ["very very good"], "", "aggressive")).toBe(
      "very good",
    );
  });

  it("does not touch the text in off mode", () => {
    expect(
      composeTranscriptText("open the door", ["open the door now"], "", "off"),
    ).toBe("open the door open the door now");
  });

  it("keeps a repeated phrase when the session was not a silent restart", () => {
    expect(
      composeTranscriptText("the cat sat", ["the cat sat"], "", "boundary", false),
    ).toBe("the cat sat the cat sat");
  });

  it("returns an empty string when nothing was said", () => {
    expect(composeTranscriptText("  ", [], " ", "boundary")).toBe("");
  });
});

describe("composeTranscriptText with cumulative results", () => {
  it("leaves out the last final while the text being spoken repeats it", () => {
    expect(composeTranscriptText("", ["hello"], "hello how", "boundary", false, true)).toBe("hello how");
  });

  it("keeps the last final when the text being spoken is new", () => {
    expect(composeTranscriptText("", ["hello"], "how are you", "boundary", false, true)).toBe(
      "hello how are you",
    );
  });

  it("keeps both by default", () => {
    expect(composeTranscriptText("", ["hello"], "hello how", "boundary", false)).toBe("hello hello how");
  });
});

describe("appendFinalSegment", () => {
  it("appends separate finals", () => {
    const segments: string[] = [];
    appendFinalSegment(segments, "hello");
    appendFinalSegment(segments, "hello");
    expect(segments).toEqual(["hello", "hello"]);
  });

  it("keeps a final that starts again with the words of the one before", () => {
    // Reported on Android Chrome 158: "hello", a pause, then "hello how are you".
    const segments: string[] = [];
    appendFinalSegment(segments, "hello");
    appendFinalSegment(segments, " hello how are you");
    expect(segments).toEqual(["hello", "hello how are you"]);
  });

  it("replaces the previous final when asked to treat finals as cumulative", () => {
    const segments: string[] = [];
    for (const text of ["hello", "hello how", "hello how are you"]) {
      appendFinalSegment(segments, text, { cumulative: true });
    }
    expect(segments).toEqual(["hello how are you"]);
  });

  it("still appends a new sentence in cumulative mode", () => {
    const segments: string[] = ["hello how are you"];
    appendFinalSegment(segments, "I am fine", { cumulative: true });
    expect(segments).toEqual(["hello how are you", "I am fine"]);
  });

  it("ignores empty text", () => {
    const segments: string[] = [];
    appendFinalSegment(segments, "   ");
    expect(segments).toEqual([]);
  });
});

describe("collapseRepeats (legacy)", () => {
  it("collapses repeated phrases", () => {
    expect(collapseRepeats("hello how hello how are you")).toBe(
      "hello how are you",
    );
  });
});
