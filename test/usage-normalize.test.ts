import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildCodexInvocation } from "../src/adapters/codex.js";
import type { WakeResult } from "../src/adapters/types.js";
import { makeEnv } from "./helpers.js";
import { normalizeUsage, staleBaselines, type UsageBaseline } from "../src/usage-normalize.js";

interface Inv { resumed: boolean; usage: Record<string, number>; expectedDelta: Record<string, number> }
const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/usage/codex-thread-cumulative.json", import.meta.url), "utf8")) as {
  threads: { thread_id: string; invocations: Inv[] }[];
};
const A = fixture.threads[0]!;
const B = fixture.threads[1]!;

/** What the real Codex stream parser reports for one measured invocation (input already uncached). */
function codexResult(thread: typeof A, i: number, over: Partial<WakeResult> = {}): WakeResult {
  const env = makeEnv();
  try {
    const project = env.project();
    const inv = buildCodexInvocation({ project, agent: project.agents.lead!, workDir: path.join(env.root, "work"), systemPrompt: "S", userPrompt: "U", timeoutSec: 10 });
    const stream = inv.stream!();
    stream.line(JSON.stringify({ type: "thread.started", thread_id: thread.thread_id }));
    const line = JSON.stringify({ type: "turn.completed", usage: thread.invocations[i]!.usage });
    stream.line(line);
    return { ...stream.finish({ code: 0, stdoutTail: line, stderrTail: "" }), ...over };
  } finally {
    env.cleanup();
  }
}

const baseOf = (thread: typeof A, i: number, over: Partial<UsageBaseline> = {}): UsageBaseline => {
  const u = thread.invocations[i]!.usage;
  return { thread_id: thread.thread_id, input_tokens: u.input_tokens! - u.cached_input_tokens!, cache_read_tokens: u.cached_input_tokens!, cache_write_tokens: u.cache_write_input_tokens!, output_tokens: u.output_tokens!, ...over };
};
const base = (i: number, over: Partial<UsageBaseline> = {}) => baseOf(A, i, over);

describe("normalizeUsage", () => {
  it("walks both measured threads through the real parser: deltas, baselines and the thread total", () => {
    for (const thread of [A, B]) {
      let baseline: UsageBaseline | undefined;
      const total = { output: 0 };
      thread.invocations.forEach((inv, i) => {
        const out = normalizeUsage({ result: codexResult(thread, i), resumed: inv.resumed, baseline });
        expect(out.usage).toEqual(inv.expectedDelta);
        expect(out.baseline).toEqual(baseOf(thread, i));
        baseline = out.baseline;
        total.output += out.usage.outputTokens!;
      });
      expect(total.output).toBe(thread.invocations.at(-1)!.usage.output_tokens);
    }
    expect(A.invocations.at(-1)!.usage.output_tokens).toBe(17);
  });

  it("passes Claude through without reading or writing a baseline", () => {
    const result: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false, inputTokens: 2, outputTokens: 4, cacheReadTokens: 9, cacheWriteTokens: 1 };
    expect(normalizeUsage({ result, resumed: true, baseline: base(0) })).toEqual({ usage: { inputTokens: 2, outputTokens: 4, cacheReadTokens: 9, cacheWriteTokens: 1 } });
  });

  it("takes the raw values of a fresh Codex attempt even when an old baseline exists", () => {
    const out = normalizeUsage({ result: codexResult(A, 2), resumed: false, baseline: base(0) });
    expect(out.usage).toMatchObject({ outputTokens: 17 });
    expect(out.baseline).toEqual(base(2));
  });

  it("is n/a without a baseline, but still writes one", () => {
    const out = normalizeUsage({ result: codexResult(A, 1), resumed: true, baseline: undefined });
    expect(out.usage).toEqual({});
    expect(out.baseline).toEqual(base(1));
  });

  it("is n/a against a stale baseline, but still writes a fresh one", () => {
    const out = normalizeUsage({ result: codexResult(A, 1), resumed: true, baseline: base(0, { stale: true }) });
    expect(out.usage).toEqual({});
    expect(out.baseline).toEqual(base(1));
  });

  it("makes every field n/a when any field is below its baseline", () => {
    const out = normalizeUsage({ result: codexResult(A, 1, { cacheReadTokens: 1 }), resumed: true, baseline: base(0) });
    expect(out.usage).toEqual({});
    expect(out.baseline).toMatchObject({ cache_read_tokens: 1, output_tokens: 11 });
  });

  it("is n/a for a different thread id, using the thread in the output", () => {
    const out = normalizeUsage({ result: codexResult(A, 1, { sessionId: "t-2" }), resumed: true, baseline: base(0) });
    expect(out.usage).toEqual({});
    expect(out.baseline).toMatchObject({ thread_id: "t-2" });
  });

  it("gives no usage and no baseline for unreported usage", () => {
    const result: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false, sessionId: "thread-A", sessionCumulative: true, usageUnreported: true, outputTokens: 0 };
    expect(normalizeUsage({ result, resumed: true, baseline: base(0) })).toEqual({ usage: {} });
    expect(normalizeUsage({ result, resumed: false, baseline: undefined })).toEqual({ usage: {} });
  });

  it("leaves a field that is missing on either side absent alone", () => {
    const noCache = codexResult(A, 1, { cacheReadTokens: undefined });
    const a = normalizeUsage({ result: noCache, resumed: true, baseline: base(0) });
    expect(a.usage).toEqual({ inputTokens: 21, cacheWriteTokens: 0, outputTokens: 6 });
    expect(a.baseline).not.toHaveProperty("cache_read_tokens");
    const b = normalizeUsage({ result: codexResult(A, 1), resumed: true, baseline: { thread_id: "thread-A", output_tokens: 5 } });
    expect(b.usage).toEqual({ outputTokens: 6 });
  });

  it("writes a baseline for a failed finished attempt, none without a thread id or usage", () => {
    expect(normalizeUsage({ result: codexResult(A, 1, { ok: false }), resumed: true, baseline: base(0) }).baseline).toEqual(base(1));
    expect(normalizeUsage({ result: codexResult(A, 1, { sessionId: undefined }), resumed: true, baseline: base(0) })).toEqual({ usage: {} });
    const bare: WakeResult = { ok: false, text: "", exitCode: 1, timedOut: false, sessionId: "thread-A", sessionCumulative: true };
    expect(normalizeUsage({ result: bare, resumed: true, baseline: base(0) })).toEqual({ usage: {} });
  });

  it("uses killedUsage with its own thread id and writes no baseline", () => {
    const killed: WakeResult = { ok: false, text: "", exitCode: null, timedOut: true, killedUsage: codexResult(A, 1) };
    const out = normalizeUsage({ result: killed, resumed: true, baseline: base(0) });
    expect(out).toEqual({ usage: A.invocations[1]!.expectedDelta });
    expect(normalizeUsage({ result: killed, resumed: true, baseline: base(0, { thread_id: "other" }) }).usage).toEqual({});
  });

  it("does not turn invalid cumulative counts into measured zero deltas", () => {
    const unsafe = Number.MAX_SAFE_INTEGER + 1;
    const result = codexResult(A, 1, { inputTokens: unsafe, cacheReadTokens: 1.5 });
    const out = normalizeUsage({ result, resumed: true, baseline: base(0, { input_tokens: unsafe, cache_read_tokens: 1.5 }) });
    expect(out.usage).toStrictEqual({ outputTokens: 6, cacheWriteTokens: 0 });
    expect(out.baseline).toStrictEqual({ thread_id: A.thread_id, output_tokens: 11, cache_write_tokens: base(1).cache_write_tokens });
  });

  it("ignores a fractional baseline even when the current cache count is valid", () => {
    const result = codexResult(A, 1, { cacheReadTokens: 10 });
    const out = normalizeUsage({ result, resumed: true, baseline: base(0, { cache_read_tokens: 1.5 }) });
    expect(out.usage).toStrictEqual({ inputTokens: 21, outputTokens: 6, cacheWriteTokens: 0 });
    expect(out.baseline?.cache_read_tokens).toBe(10);
  });

  it("treats malformed numbers as absent and never throws", () => {
    const result = codexResult(A, 1, { outputTokens: Number.NaN, inputTokens: -3, cacheReadTokens: Number.POSITIVE_INFINITY, cacheWriteTokens: Number.NaN });
    expect(() => normalizeUsage({ result, resumed: true, baseline: base(0) })).not.toThrow();
    expect(normalizeUsage({ result, resumed: true, baseline: base(0) }).usage).toEqual({});
    expect(normalizeUsage({ result, resumed: true, baseline: { thread_id: "thread-A", output_tokens: "x" } as unknown as UsageBaseline }).usage).toEqual({});
  });
});

describe("baseline after a process that did not exit by itself (#264 review)", () => {
  it("a signal kill (exitCode null, no killedUsage) counts its usage once and sets no baseline", () => {
    const r = normalizeUsage({ result: { ...codexResult(A, 1), ok: false, exitCode: null }, resumed: true, baseline: base(0) });
    expect(r.usage).toEqual(A.invocations[1]!.expectedDelta);
    expect(r.baseline).toBeUndefined();
  });
  it("a nonzero numeric exit still sets one", () => {
    expect(normalizeUsage({ result: { ...codexResult(A, 1), ok: false, exitCode: 1 }, resumed: true, baseline: base(0) }).baseline).toEqual(base(1));
  });
});

describe("staleBaselines", () => {
  const b = (id: string): UsageBaseline => ({ thread_id: id, output_tokens: 1 });
  const all = { lead: b("1"), "lead@m": b("2"), "leader": b("3") };
  it("marks everything when the covered count differs or is unknown, without changing the input", () => {
    for (const covered of [undefined, 2]) expect(Object.values(staleBaselines(all, covered, 3, [])!).every((x) => x.stale)).toBe(true);
    expect(all.lead).toEqual(b("1"));
  });
  it("marks only an active agent's own keys when the count matches", () => {
    const out = staleBaselines(all, 3, 3, ["lead"])!;
    expect(out.lead!.stale && out["lead@m"]!.stale).toBe(true);
    expect(out.leader).toEqual(b("3"));
    expect(staleBaselines(all, 3, 3, [])).toEqual(all);
    expect(staleBaselines(undefined, undefined, 0, ["lead"])).toBeUndefined();
  });
});
