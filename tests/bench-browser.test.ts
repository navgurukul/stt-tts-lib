// @vitest-environment node
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script, no types
import { pageEvaluator, untilPageIsOpen } from "../bench/browser.mjs";

type Reply = { result?: unknown; error?: { code: number; message: string } };

/** A stand-in for Chrome's debugging socket: gives the replies in turn, the last one again and again. */
function chromeThatSays(...replies: Reply[]) {
  const asked: string[] = [];
  const ws = {
    onmessage: undefined as ((m: { data: string }) => void) | undefined,
    send(text: string) {
      const { id, params } = JSON.parse(text) as { id: number; params: { expression: string } };
      const reply = replies[Math.min(asked.length, replies.length - 1)];
      asked.push(params.expression);
      queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify({ id, ...reply }) }));
    },
  };
  return { ws, asked };
}

const value = (v: unknown): Reply => ({ result: { result: { value: v } } });
// What Chrome 159 answers when the page is replaced while an expression runs in it.
const pageGone: Reply = { error: { code: -32000, message: "Inspected target navigated or closed" } };
const origin = "http://localhost:5391";

describe("pageEvaluator", () => {
  it("hands back the page's value", async () => {
    const { ws } = chromeThatSays(value("ok"));
    expect(await pageEvaluator(ws)("1")).toBe("ok");
  });

  it("throws what the page throws", async () => {
    const { ws } = chromeThatSays({ result: { result: {}, exceptionDetails: { text: "Uncaught", exception: { description: "Error: no" } } } });
    await expect(pageEvaluator(ws)("1")).rejects.toThrow("Error: no");
  });

  it("throws when Chrome could not answer, instead of handing back undefined", async () => {
    const { ws } = chromeThatSays(pageGone);
    await expect(pageEvaluator(ws)("1")).rejects.toThrow("Inspected target navigated or closed");
  });
});

describe("untilPageIsOpen", () => {
  it("asks again while the page is opening", async () => {
    const { ws, asked } = chromeThatSays(pageGone, value(false), value(true));
    await untilPageIsOpen(pageEvaluator(ws), origin, { waitMs: 0 });
    expect(asked).toHaveLength(3);
  });

  it("gives up with the reason when the page never opens", async () => {
    const { ws, asked } = chromeThatSays(pageGone);
    await expect(untilPageIsOpen(pageEvaluator(ws), origin, { tries: 4, waitMs: 0 })).rejects.toThrow(
      /did not open in Chrome: .*Inspected target navigated or closed/,
    );
    expect(asked).toHaveLength(4);
  });
});
