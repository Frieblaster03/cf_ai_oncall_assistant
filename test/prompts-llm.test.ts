import { describe, expect, it } from "vitest";
import { parseSseStream } from "../src/lib/llm";
import type { MemoryMatch } from "../src/lib/types";
import { buildTriageMessages, parseRootCause, renderMemoryContext, TRIAGE_SYSTEM_PROMPT } from "../src/prompts";

const match: MemoryMatch = {
  id: "inc-aaaa1111",
  title: "checkout-api Redis timeouts",
  resolvedAt: Date.UTC(2026, 11, 3, 15, 0),
  fixNote: "raised the pool size to 50",
  rootCause: "ioredis pool of 10 saturated under 3x traffic",
  score: 0.71,
  shared: ["db:redis", "db:pool-exhausted", "net:timeout"],
};

describe("prompt building", () => {
  it("injects past incidents with date and fix into the system context", () => {
    const msgs = buildTriageMessages("cart timeouts", [{ id: 1, role: "user", content: "logs", createdAt: 0 }], [match]);
    expect(msgs[0]).toEqual({ role: "system", content: TRIAGE_SYSTEM_PROMPT });
    expect(msgs[1]!.content).toContain('"checkout-api Redis timeouts"');
    expect(msgs[1]!.content).toContain("resolved Dec 3");
    expect(msgs[1]!.content).toContain("Fix applied: raised the pool size to 50");
    expect(msgs.at(-1)).toEqual({ role: "user", content: "logs" });
  });

  it("says so when nothing matched", () => {
    expect(renderMemoryContext([])).toBeNull();
    const msgs = buildTriageMessages("x", [], []);
    expect(msgs[1]!.content).toContain("No similar past incidents");
  });

  it("truncates huge pastes but keeps head and tail", () => {
    const huge = "HEAD" + "x".repeat(50_000) + "TAIL";
    const msgs = buildTriageMessages("x", [{ id: 1, role: "user", content: huge, createdAt: 0 }], []);
    const content = msgs.at(-1)!.content;
    expect(content.length).toBeLessThan(13_000);
    expect(content.startsWith("HEAD")).toBe(true);
    expect(content.endsWith("TAIL")).toBe(true);
  });

  it("parses the one-line root cause from a postmortem", () => {
    expect(parseRootCause("# Postmortem\n**Root cause (one line):** Pool too small.\n## Summary")).toBe("Pool too small.");
    expect(parseRootCause("no marker")).toBeNull();
  });
});

describe("parseSseStream", () => {
  const streamOf = (chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        for (const ch of chunks) c.enqueue(enc.encode(ch));
        c.close();
      },
    });

  it("reassembles deltas split across chunk boundaries and stops at [DONE]", async () => {
    const out: string[] = [];
    const stream = streamOf([
      'data: {"response":"Hel"}\n\ndata: {"resp',
      'onse":"lo"}\n\n',
      'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
      "data: [DONE]\n\n",
      'data: {"response":"ignored"}\n\n',
    ]);
    for await (const d of parseSseStream(stream)) out.push(d);
    expect(out.join("")).toBe("Hello world");
  });

  it("stringifies numeric tokens (Workers AI can send {\"response\":1})", async () => {
    const out: string[] = [];
    const stream = streamOf(['data: {"response":1}\n\n', 'data: {"response":". "}\n\n', 'data: {"response":null}\n\n', "data: [DONE]\n\n"]);
    for await (const d of parseSseStream(stream)) out.push(d);
    expect(out).toEqual(["1", ". "]);
    expect(out.every((d) => typeof d === "string")).toBe(true);
  });
});
