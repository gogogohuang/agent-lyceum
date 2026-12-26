import { it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { sessionHistory } from "../src/session-history.js";
it("deduplicates rotated logs and reports missing evidence separately from observed context", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-"));
  try {
    expect(sessionHistory(dir)).toMatchObject({ coverage: null, peak: null, incomplete: true });
    const common = { attempt: "a-1", round: 1, agent: "dev--2", runtime: "codex", text: "secret" };
    const events = [
      {
        ...common,
        event: "session_plan",
        decision: "handoff",
        reason: "context-limit",
        previous: "a".repeat(64),
        budget: { tokens: 61000, projected: 70200 },
      },
      { ...common, event: "session_checkpoint_check", validity: "verified" },
      {
        ...common,
        event: "session_result",
        ok: true,
        session: "b".repeat(64),
        context_tokens: 7000,
        context_window: 100000,
        calls: 1,
      },
      { ...common, event: "session_plan", attempt: "a-2" },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    for (const name of ["log.1.jsonl", "log.jsonl"]) fs.writeFileSync(path.join(dir, name), events);
    const report = sessionHistory(dir);
    expect(report).toMatchObject({
      attempts: 2,
      peak: 7000,
      coverage: 0.5,
      incomplete: true,
      observedRotations: 1,
      costSavings: null,
      quality: null,
    });
    expect(report.timeline[0]).toMatchObject({ recovery: "verified", before: 61000, after: 7000, calls: 1 });
    expect(JSON.stringify(report)).not.toContain("secret");
    expect(fs.readFileSync(path.join(dir, "log.jsonl"), "utf8")).toBe(events);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("reports a runtime change only when both runtimes were observed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-"));
  try {
    const prefix = { version: 1, bytes: 10, sha256: "a".repeat(64) };
    const events = ["codex", null, "codex", "claude-code"].flatMap((runtime, i) => {
      const common = { agent: "dev", attempt: `a-${i}` };
      return [
        ...(runtime === null ? [] : [{ ...common, event: "session_plan", runtime, decision: "fresh" }]),
        { ...common, event: "prompt_prefix", call: common.attempt + "/1", prefix },
        { ...common, event: "session_result", ok: true, calls: 1 },
      ];
    });
    fs.writeFileSync(path.join(dir, "log.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
    const { timeline, incomplete } = sessionHistory(dir);
    expect(timeline.map((row) => row.runtime)).toEqual(["codex", "unknown", "codex", "claude-code"]);
    expect(timeline.map((row) => row.prefixes.length)).toEqual([1, 1, 1, 1]);
    expect(incomplete).toBe(true);
    expect(timeline.map((row) => row.prefixChange)).toEqual(["first_observed", "unknown", "unknown", "runtime_changed"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("separates the first rotated call from later calls on the same instance and tracks prefix changes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-"));
  try {
    const events = ["a", "b", "c", "d"].flatMap((attempt, i) => {
      const common = { attempt, agent: i === 2 ? "dev--2" : "dev", runtime: "codex", round: i + 1 };
      return [
        { ...common, event: "session_plan", previous: (i ? "b" : "a").repeat(64), decision: i ? "resume" : "handoff" },
        { ...common, event: "prompt_prefix", call: attempt + "/1", prefix: { sha256: (i === 3 ? "d" : "c").repeat(64), version: 1, bytes: 10 } },
        { ...common, event: "session_result", model: "gpt-6.3-astra", model_source: "runtime", ok: true, session: "b".repeat(64),
          calls: 1, accounting: "thread-delta", cache_phase: i ? "resume" : "rotation", usage: { inputTokens: 8, cacheReadTokens: 2 } },
      ];
    });
    fs.writeFileSync(path.join(dir, "log.jsonl"), events.map(e => JSON.stringify(e)).join("\n"));
    const report = sessionHistory(dir);
    expect(report.timeline.map(t => t.phase)).toEqual(["rotation", "post_rotation", "resume", "post_rotation"]);
    expect(report.timeline.map(t => t.prefixChange)).toEqual(["first_observed", "unchanged", "first_observed", "stable_content_changed"]);
    expect(report.timeline[0]?.modelSource).toBe("runtime");
    expect(report.cache.find(g => g.phase === "post_rotation")).toMatchObject({ input: 20, read: 4, rate: 0.2 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function historyFor(events: object[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-"));
  try {
    fs.writeFileSync(path.join(dir, "log.jsonl"), events.map((event) => JSON.stringify(event)).join("\n"));
    return sessionHistory(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const plan = { agent: "dev", attempt: "a", event: "session_plan", runtime: "codex", decision: "resume" };
const result = {
  agent: "dev", attempt: "a", event: "session_result", ok: true, calls: 1, session: "b".repeat(64),
  model: "fixture", model_source: "runtime", cache_phase: "resume", accounting: "thread-delta",
  usage: { inputTokens: 8, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 3 },
};

it("keeps the rejected resume projection separate from handoff bytes and measured occupancy", () => {
  const handoff = {
    ...plan, decision: "handoff", previous: "a".repeat(64),
    resumeBudget: { tokens: 61000, projected: 70200, promptBytes: 5104, text: "secret resume" },
    budget: { tokens: 61000, projected: 73096, promptBytes: 8000, text: "secret handoff" },
  };
  const sample = { ...result, cache_phase: "rotation", context_tokens: 7000, context_window: 100000 };
  const report = historyFor([handoff, sample]);
  expect(report.timeline).toMatchObject([{
    before: 61000, projected: 70200, after: 7000, plannedPromptBytes: 5104, actualPromptBytes: 8000,
  }]);
  expect(report.peak).toBe(7000);
  expect(JSON.stringify(report)).not.toContain("secret");
});

it("keeps disputed plan measurements unknown across replays", () => {
  const first = { ...plan, budget: { tokens: 0, projected: 50 } };
  for (const phase of [undefined, "other"]) {
    const other = { ...plan, phase, budget: { tokens: 10, projected: 50 } };
    for (const copies of [[first, other, first], [other, first, other]]) {
      const report = historyFor([...copies, result]);
      expect(report.incomplete).toBe(true);
      expect(report.timeline).toMatchObject([{ before: null, projected: 50 }]);
    }
  }
  const partial = historyFor([{ ...plan, budget: { tokens: 0 } }, { ...plan, budget: { projected: 50 } }, result]);
  expect(partial.timeline).toMatchObject([{ before: null, projected: null }]);
});

it("never pairs context tokens and windows across snapshots or attempts", () => {
  const tokens = { ...result, context_tokens: 80 };
  const windowOnly = { ...result, context_window: 100 };
  const report = historyFor([
    plan, tokens, windowOnly, tokens,
    { ...plan, attempt: "b" }, { ...tokens, attempt: "b" },
    { ...plan, attempt: "c" }, { ...windowOnly, attempt: "c" },
  ]);
  expect(report).toMatchObject({ attempts: 3, measured: 0, coverage: 0, peak: null });
});

it("counts measured zero once per attempt including a failed call and its retry", () => {
  const sample = { ...result, context_tokens: 0, context_window: 100 };
  const failed = { ...sample, ok: false };
  const report = historyFor([
    plan, failed, failed,
    { ...plan, attempt: "b" }, { ...sample, attempt: "b" },
    { ...plan, agent: "dev--2" }, { ...sample, agent: "dev--2" },
    { ...plan, attempt: "c" }, { ...sample, attempt: "c", context_tokens: 101 },
  ]);
  expect(report).toMatchObject({ attempts: 4, measured: 3, coverage: 0.75, peak: 0 });
});

it.each(["codex", "claude-code"])("requires consistent per-attempt accounting for %s cache rates", (runtime) => {
  const usage = { ...result.usage, cacheWriteTokens: 2 };
  const sample = { ...result, usage };
  const direct = { ...sample, accounting: "attempt" };
  const report = historyFor([
    { ...plan, runtime }, sample, sample,
    { ...plan, runtime, attempt: "b" }, { ...direct, attempt: "b" },
    { ...plan, runtime, attempt: "c" }, { ...sample, attempt: "c", accounting: undefined },
    { ...plan, runtime, attempt: "d" }, { ...sample, attempt: "d", accounting: "cumulative" },
  ]);
  const input = runtime === "claude-code" ? 24 : 20;
  expect(report.cache[0]).toMatchObject({
    attempts: 4, known: 2, coverage: 0.5, input, read: 4, rate: 4 / input,
    unknown: { "unknown usage accounting": 2 },
  });
  expect(report.timeline.map((r) => r.accounting)).toEqual(["thread-delta", "attempt", "unknown", "unknown"]);
  expect(report.timeline[2]).toMatchObject({ calls: 1, usage });

  for (const copies of [[sample, direct, sample], [direct, sample, direct]]) {
    const replay = historyFor([{ ...plan, runtime }, ...copies]);
    expect(replay.incomplete).toBe(true);
    expect(replay.timeline[0]).toMatchObject({ accounting: "unknown", calls: 1, usage });
    expect(replay.cache[0]).toMatchObject({
      attempts: 1, known: 0, input: null, read: null, rate: null, unknown: { "unknown usage accounting": 1 },
    });
  }
});

it("keeps successful handoffs separate from missing or unverified checkpoint evidence", () => {
  const handoff = { ...plan, decision: "handoff", previous: "a".repeat(64) };
  const rotation = { ...result, cache_phase: "rotation" };
  const check = { agent: "dev", attempt: "a", event: "session_checkpoint_check" };
  for (const validity of ["invalid", "stale", "unavailable", "unknown"]) {
    const report = historyFor([handoff, { ...check, validity }, rotation]);
    expect(report.timeline[0]).toMatchObject({ completed: true, recovery: validity });
  }
  for (const checks of [[], [check], [{ ...check, validity: "success" }]]) {
    const report = historyFor([handoff, ...checks, rotation]);
    expect(report.incomplete).toBe(true);
    expect(report.timeline[0]?.recovery).toBe("unknown");
  }
});

it("retains only consistent checkpoint evidence across replays", () => {
  const check = { agent: "dev", attempt: "a", event: "session_checkpoint_check", validity: "verified" };
  const before = { agent: "dev", attempt: "a", event: "session_checkpoint", phase: "before", bytes: 10 };
  const after = { ...before, phase: "after", bytes: 20 };
  expect(historyFor([before, plan, result]).incomplete).toBe(true);
  const replay = historyFor([plan, after, before, check, check, result]);
  expect(replay.timeline).toMatchObject([{ recovery: "verified", checkpointBytes: 20 }]);
  const routed = { ...after, event: "session_checkpoint_steps", bytes: 32 };
  for (const snapshots of [[routed, after], [after, routed]]) {
    expect(historyFor([plan, ...snapshots, before, check, result]).timeline[0]?.checkpointBytes).toBe(32);
  }
  expect(replay.incomplete).toBe(false);
  for (const phase of [undefined, "other"]) {
    const stale = { ...check, phase, validity: "stale" };
    for (const copies of [[check, stale, check], [stale, check, stale]]) {
      const report = historyFor([plan, ...copies, result]);
      expect(report.incomplete).toBe(true);
      expect(report.timeline[0]?.recovery).toBe("unknown");
    }
  }
  const disputed = historyFor([plan, before, after, { ...after, bytes: undefined }, after, result]);
  expect(disputed.incomplete).toBe(true);
  expect(disputed.timeline[0]?.checkpointBytes).toBeNull();
});

it("never accepts a logged post-rotation claim or links sessions through unknown runtimes", () => {
  const report = historyFor([
    { ...plan, runtime: undefined, previous: "a".repeat(64), decision: "handoff" },
    { ...result, cache_phase: "rotation" },
    { ...plan, runtime: undefined, attempt: "b", previous: result.session },
    { ...result, attempt: "b" },
    { ...result, attempt: "c", cache_phase: "post_rotation" },
  ]);
  expect(report.timeline.map((r) => r.phase)).toEqual(["unknown", "resume", "unknown"]);
  expect(report.cache.some((g) => g.phase === "post_rotation")).toBe(false);
});

it("requires a successful change of session IDs before counting a rotation sample", () => {
  const old = "a".repeat(64);
  for (const [previous, session, ok] of [
    [undefined, result.session, true],
    [old, undefined, true],
    [old, old, true],
    [old, result.session, false],
  ] as const) {
    const report = historyFor([
      { ...plan, decision: "handoff", previous },
      { ...result, cache_phase: "rotation", session, ok },
    ]);
    expect(report.observedRotations).toBe(0);
    expect(report.rotationOccupancy).toEqual({ rotations: 0, known: 0, coverage: null, unknown: {}, comparisons: [] });
    expect(report.timeline[0]?.phase).toBe("unknown");
    expect(report.cache.some((g) => g.phase === "rotation")).toBe(false);
  }
});

const prior = {
  ...result, runtime: "codex", attempt: "prior", session: "a".repeat(64), context_tokens: 80, context_window: 100,
};
const rotate = {
  ...plan, previous: prior.session, decision: "handoff",
  resumeBudget: { tokens: 80, window: 100, projected: 120 }, budget: { promptBytes: 500 },
};
const replacement = { ...result, runtime: "codex", cache_phase: "rotation", context_tokens: 0, context_window: 100 };

it("reports signed occupancy differences once per confirmed session change, independent of request phase", () => {
  const report = historyFor([
    prior, rotate, replacement, rotate, replacement,
    { ...plan, attempt: "b", previous: replacement.session, budget: { tokens: 0, window: 100 } },
    { ...replacement, attempt: "b", session: "c".repeat(64), cache_phase: "resume", context_tokens: 10 },
    { ...rotate, agent: "dev--2" }, { ...replacement, agent: "dev--2" },
  ]);
  expect(report.observedRotations).toBe(3);
  expect(report.rotationOccupancy).toEqual({
    rotations: 3, known: 2, coverage: 2 / 3, unknown: { "unconfirmed previous session": 1 },
    comparisons: [
      { agent: "dev", attempt: "a", oldMinusNewTokens: 80 },
      { agent: "dev", attempt: "b", oldMinusNewTokens: -10 },
    ],
  });
  expect(JSON.stringify(report)).not.toContain(prior.session);
  expect(report.costSavings).toBeNull();
});

it("keeps incomparable rotations in coverage without inferring missing measurements", () => {
  for (const [reason, events] of [
    ["unconfirmed previous session", [{ ...prior, session: "a".repeat(63) + "b" }, rotate, replacement]],
    ["runtime mismatch", [{ ...prior, runtime: "claude-code" }, rotate, replacement]],
    ["unknown runtime", [prior, rotate, { ...replacement, runtime: undefined }]],
    ["unknown runtime", [prior, rotate, replacement, { ...replacement, runtime: "claude-code" }, replacement]],
    ["window mismatch", [prior, rotate, { ...replacement, context_window: 200 }]],
    ["unknown old occupancy", [prior, { ...rotate, resumeBudget: { projected: 120, window: 100 } }, replacement]],
    ["unknown old occupancy", [prior, rotate, { ...rotate, resumeBudget: { tokens: 80, window: 200 } }, rotate, replacement]],
    ["unknown new occupancy", [prior, rotate, { ...replacement, context_tokens: 101 }]],
    ["unknown new occupancy", [prior, rotate, { ...replacement, context_window: undefined }]],
  ] as const) {
    expect(historyFor([...events]).rotationOccupancy).toEqual({
      rotations: 1, known: 0, coverage: 0, unknown: { [reason]: 1 }, comparisons: [],
    });
  }
});

it("keeps a failed resume out of post-rotation usage without losing the next successful resume", () => {
  const report = historyFor([
    { ...plan, decision: "handoff", previous: "a".repeat(64) },
    { ...result, cache_phase: "rotation" },
    { ...plan, attempt: "b", previous: result.session },
    { ...result, attempt: "b", ok: false },
    { ...plan, attempt: "c", previous: result.session },
    { ...result, attempt: "c" },
  ]);
  expect(report.timeline.map((r) => r.phase)).toEqual(["rotation", "resume", "post_rotation"]);
  expect(report.cache.find((g) => g.phase === "post_rotation")).toMatchObject({ input: 10, read: 2 });
});

it("counts failed work, its retry and another instance once each despite identical usage and replays", () => {
  const failed = { ...result, ok: false };
  const report = historyFor([
    plan, failed, failed,
    { ...plan, attempt: "b" }, { ...result, attempt: "b" },
    { ...plan, agent: "dev--2" }, { ...result, agent: "dev--2" },
  ]);
  expect(report.timeline.map((r) => [r.agent, r.attempt, r.completed, r.usage])).toEqual([
    ["dev", "a", false, result.usage],
    ["dev", "b", true, result.usage],
    ["dev--2", "a", true, result.usage],
  ]);
  expect(report.incomplete).toBe(false);
  expect(report.cache.reduce((sum, g) => sum + (g.input ?? 0), 0)).toBe(30);
  expect(report.cache.reduce((sum, g) => sum + (g.read ?? 0), 0)).toBe(6);
});

it("keeps conflicting result evidence unknown through replays regardless of phase or order", () => {
  for (const phase of [undefined, "other"]) {
    const conflict = { ...result, phase, model: "different", usage: { ...result.usage, cacheReadTokens: 7 } };
    for (const copies of [[result, conflict, result], [conflict, result, conflict]]) {
      const report = historyFor([plan, ...copies]);
      expect(report.incomplete).toBe(true);
      expect(report.timeline).toHaveLength(1);
      expect(report.timeline[0]?.model).toBe("unknown");
      expect(report.timeline[0]?.usage).toEqual({ inputTokens: 8, cacheWriteTokens: 0, outputTokens: 3 });
      expect(report.cache.some((g) => typeof g.rate === "number")).toBe(false);
    }
  }
});

it("distinguishes zero from missing usage and never constructs a cache rate from partial snapshots", () => {
  const input = { ...result, usage: { inputTokens: 8, outputTokens: 0 } };
  const read = { ...result, phase: "other", usage: { cacheReadTokens: 2, outputTokens: 0 } };
  expect(historyFor([plan, input]).timeline[0]?.usage).toEqual(input.usage);
  const report = historyFor([plan, input, read]);
  expect(report.timeline[0]?.usage).toEqual({ outputTokens: 0 });
  expect(report.cache.some((g) => typeof g.rate === "number")).toBe(false);
});
it("distinguishes rendered reload bytes, persisted checkpoint size and unknown billing", () => {
  const p = { ...plan, handoffBytes: 120, checkpointReloadBytes: 0 };
  const snap = { ...plan, event: "session_checkpoint", phase: "after", bytes: 555 };
  const history = historyFor([p, snap, result]);
  expect(history.timeline[0]).toMatchObject({ handoffBytes: 120, checkpointReloadBytes: 0, checkpointBytes: 555 });
  expect(history.cache[0]?.checkpointReload.value).toBeNull();
  expect(historyFor([plan, result]).timeline[0]).toMatchObject({ handoffBytes: null, checkpointReloadBytes: null });
  expect(historyFor([p, { ...p, handoffBytes: 30 }, p, result]).timeline[0]?.handoffBytes).toBeNull();
});

it("attributes usage to the observed runtime when the plan and result differ", () => {
  const report = historyFor([plan, { ...result, runtime: "claude-code", accounting: "attempt" }]);
  expect(report.timeline[0]?.runtime).toBe("claude-code");
  expect(report.cache).toMatchObject([{ runtime: "claude-code", known: 1, input: 10 }]);
});

it("AC56 separates compaction, measured counters, cumulative tokens and estimated occupancy", () => {
  const resume = { ...plan, budget: { tokens: 80, window: 100, projected: 90 } };
  const done = { ...result, compacted: true, context_tokens: 20, context_window: 100 };
  const history = historyFor([resume, done, done]);
  expect(history).toMatchObject({
    cumulativeTokens: 13, peak: 20,
    timeline: [{ compacted: true, before: 80, after: 20, projected: 90,
      evidence: { projected: {status: "estimated"}, cacheWriteTokens: {status:"measured"} } }],
  });
  const partial = historyFor([plan, { ...result, usage: {inputTokens: 8} }]);
  expect(partial).toMatchObject({ cumulativeTokens: null, timeline: [{compacted: null,
    evidence: {compacted: {status: "unknown"}, cacheWriteTokens: {status:"unknown"}}}] });
  expect(historyFor([])).toMatchObject({cumulativeTokens: null});
  expect(historyFor([plan, {...done, accounting: "unknown"}]).cumulativeTokens).toBeNull();
  expect(historyFor([resume, done, {...done, compacted: false}]).timeline[0]).toMatchObject({compacted:null});
});

it("AC60 rejects cross-round prefix attribution without dropping actual usage", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-round-"));
  try {
    const common = { agent: "dev", attempt: "a", round: 3, runtime: "codex" };
    const plan = { ...common, event: "session_plan", decision: "resume" };
    const prefix = { ...common, event: "prompt_prefix", call: "a/1", prefix: { bytes: 20, version: 1, sha256: "b".repeat(64) } };
    const foreign = { ...prefix, round: 99 };
    const result = { ...common, event: "session_result", ok: true, calls: 1, usage: { inputTokens: 18 } };
    for (const events of [[plan, foreign, result], [foreign, plan, result], [plan, prefix, result, foreign]]) {
      fs.writeFileSync(path.join(dir, "log.jsonl"), events.map(e => JSON.stringify(e)).join("\n"));
      expect(sessionHistory(dir)).toMatchObject({ incomplete: true, timeline: [
        { round: null, completed: true, prefixes: [], prefixChange: "unknown", usage: { inputTokens: 18 } },
      ] });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("treats Claude resume forks as continuity and follows the resumed lineage after a rotation", () => {
  const runtime = "claude-code";
  const turn = (attempt: string, previous: string, id: string, rotate = false) => [
    { ...plan, runtime, attempt, previous: previous.repeat(64), decision: rotate ? "handoff" : "resume" },
    { ...result, runtime, attempt, session: id.repeat(64), cache_phase: rotate ? "rotation" : "resume" },
  ];
  const report = historyFor([
    ...turn("a", "a", "b"),
    ...turn("b", "b", "c", true),
    ...turn("c", "c", "d"),
    ...turn("d", "d", "e"),
    ...turn("e", "b", "f"),
  ]);
  expect(report.observedRotations).toBe(1);
  expect(report.timeline.map(r => r.phase)).toEqual(["resume", "rotation", "post_rotation", "post_rotation", "resume"]);
});
