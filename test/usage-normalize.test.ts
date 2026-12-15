import fs from "node:fs";
import { describe, expect, it } from "vitest";
import type { WakeResult } from "../src/adapters/types.js";
import { normalizeUsage, type UsageBaseline } from "../src/usage-normalize.js";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/usage/codex-thread-cumulative.json", import.meta.url), "utf8")) as {
  thread_id: string;
  invocations: { resumed: boolean; usage: { input_tokens: number; cached_input_tokens: number; output_tokens: number }; expectedDelta: Record<string, number> }[];
};

/** What the Codex adapter reports for one fixture invocation (input already uncached). */
function codexResult(i: number, over: Partial<WakeResult> = {}): WakeResult {
  const u = fixture.invocations[i]!.usage;
  return {
    ok: true,
    text: "",
    exitCode: 0,
    timedOut: false,
    sessionId: fixture.thread_id,
    sessionCumulative: true,
    inputTokens: u.input_tokens - u.cached_input_tokens,
    cacheReadTokens: u.cached_input_tokens,
    outputTokens: u.output_tokens,
    ...over,
  };
}

const base = (i: number, over: Partial<UsageBaseline> = {}): UsageBaseline => ({
  thread_id: fixture.thread_id,
  input_tokens: fixture.invocations[i]!.usage.input_tokens - fixture.invocations[i]!.usage.cached_input_tokens,
  cache_read_tokens: fixture.invocations[i]!.usage.cached_input_tokens,
  output_tokens: fixture.invocations[i]!.usage.output_tokens,
  ...over,
});

describe("normalizeUsage", () => {
  it("walks the fixture: fresh then resumes give per-attempt deltas and the next baseline", () => {
    let baseline: UsageBaseline | undefined;
    let total = 0;
    fixture.invocations.forEach((inv, i) => {
      const out = normalizeUsage({ result: codexResult(i), resumed: inv.resumed, baseline });
      expect(out.usage).toEqual(inv.expectedDelta);
      expect(out.baseline).toEqual(base(i));
      baseline = out.baseline;
      total += out.usage.outputTokens!;
    });
    expect(total).toBe(17);
  });

  it("passes Claude through without reading or writing a baseline", () => {
    const result: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false, inputTokens: 2, outputTokens: 4, cacheReadTokens: 9, cacheWriteTokens: 1 };
    expect(normalizeUsage({ result, resumed: true, baseline: base(0) })).toEqual({ usage: { inputTokens: 2, outputTokens: 4, cacheReadTokens: 9, cacheWriteTokens: 1 } });
  });

  it("takes the raw values of a fresh Codex attempt even when an old baseline exists", () => {
    const out = normalizeUsage({ result: codexResult(2), resumed: false, baseline: base(0) });
    expect(out.usage).toMatchObject({ outputTokens: 17 });
    expect(out.baseline).toEqual(base(2));
  });

  it("is n/a without a baseline, but still writes one", () => {
    const out = normalizeUsage({ result: codexResult(1), resumed: true, baseline: undefined });
    expect(out.usage).toEqual({});
    expect(out.baseline).toEqual(base(1));
  });

  it("is n/a against a stale baseline, but still writes a fresh one", () => {
    const out = normalizeUsage({ result: codexResult(1), resumed: true, baseline: base(0, { stale: true }) });
    expect(out.usage).toEqual({});
    expect(out.baseline).toEqual(base(1));
  });

  it("makes every field n/a when any field is below its baseline", () => {
    const out = normalizeUsage({ result: codexResult(1, { cacheReadTokens: 1 }), resumed: true, baseline: base(0) });
    expect(out.usage).toEqual({});
    expect(out.baseline).toMatchObject({ cache_read_tokens: 1, output_tokens: 11 });
  });

  it("is n/a for a different thread id, using the thread in the output", () => {
    const out = normalizeUsage({ result: codexResult(1, { sessionId: "t-2" }), resumed: true, baseline: base(0) });
    expect(out.usage).toEqual({});
    expect(out.baseline).toMatchObject({ thread_id: "t-2" });
  });

  it("gives no usage and no baseline for unreported usage", () => {
    const result: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false, sessionId: "t-1", sessionCumulative: true, usageUnreported: true, outputTokens: 0 };
    expect(normalizeUsage({ result, resumed: true, baseline: base(0) })).toEqual({ usage: {} });
    expect(normalizeUsage({ result, resumed: false, baseline: undefined })).toEqual({ usage: {} });
  });

  it("leaves a field that is missing on either side absent alone", () => {
    const noCache = codexResult(1, { cacheReadTokens: undefined });
    const a = normalizeUsage({ result: noCache, resumed: true, baseline: base(0) });
    expect(a.usage).toEqual({ inputTokens: 7523, outputTokens: 6 });
    expect(a.baseline).not.toHaveProperty("cache_read_tokens");
    const b = normalizeUsage({ result: codexResult(1), resumed: true, baseline: { thread_id: "t-1", output_tokens: 5 } });
    expect(b.usage).toEqual({ outputTokens: 6 });
  });

  it("writes a baseline for a failed finished attempt, none without a thread id or usage", () => {
    expect(normalizeUsage({ result: codexResult(1, { ok: false }), resumed: true, baseline: base(0) }).baseline).toEqual(base(1));
    expect(normalizeUsage({ result: codexResult(1, { sessionId: undefined }), resumed: true, baseline: base(0) })).toEqual({ usage: {} });
    const bare: WakeResult = { ok: false, text: "", exitCode: 1, timedOut: false, sessionId: "t-1", sessionCumulative: true };
    expect(normalizeUsage({ result: bare, resumed: true, baseline: base(0) })).toEqual({ usage: {} });
  });

  it("uses killedUsage with its own thread id and writes no baseline", () => {
    const killed: WakeResult = { ok: false, text: "", exitCode: null, timedOut: true, killedUsage: codexResult(1) };
    const out = normalizeUsage({ result: killed, resumed: true, baseline: base(0) });
    expect(out).toEqual({ usage: fixture.invocations[1]!.expectedDelta });
    expect(normalizeUsage({ result: killed, resumed: true, baseline: base(0, { thread_id: "other" }) }).usage).toEqual({});
  });

  it("treats malformed numbers as absent and never throws", () => {
    const result = codexResult(1, { outputTokens: Number.NaN, inputTokens: -3, cacheReadTokens: Number.POSITIVE_INFINITY });
    expect(() => normalizeUsage({ result, resumed: true, baseline: base(0) })).not.toThrow();
    expect(normalizeUsage({ result, resumed: true, baseline: base(0) }).usage).toEqual({});
    expect(normalizeUsage({ result, resumed: true, baseline: { thread_id: "t-1", output_tokens: "x" } as unknown as UsageBaseline }).usage).toEqual({});
  });
});
