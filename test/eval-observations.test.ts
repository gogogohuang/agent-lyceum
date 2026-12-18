import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeMemoryEnv, write, type TestEnv } from "./helpers.js";
import { comparisons, learning, readObservations, type Observations } from "../src/eval-observations.js";
import { delivery, deliverySummary, trace } from "../src/eval-delivery.js";
import type { TaskRow } from "../src/eval-tasks.js";
import type { LedgerEntry } from "../src/review-ledger.js";
import type { RunState } from "../src/run-store.js";
import type { RecoveryEvent } from "../src/recovery.js";
import { commitChanges, undoReuse } from "../src/tidy-change.js";
import { entryBlock } from "../src/memory-retrieval-context.js";
import { sha256Of } from "../src/context-manifest.js";

let env: TestEnv;
beforeEach(() => {
  env = makeMemoryEnv();
});
afterEach(() => env.cleanup());
const start = "a".repeat(40);
const head = "b".repeat(40);
const state = { result_branch: { head, base: start }, reopened: [{ review_fix: true }] } as RunState;
const first = {
  v: 2,
  review_id: "one",
  attempt_no: 1,
  verdict: "changes_requested",
  impl_runtime: "codex",
  reviewer_runtime: "claude-code",
  head: "c".repeat(40),
} as LedgerEntry;
const second = { ...first, review_id: "two", attempt_no: 2, verdict: "pass", head } as LedgerEntry;
const history = trace([
  { source: "input", round: 2, attempt: "a", head, data: { resumed: false, userPrompt: "PRIVATE" } },
] as RecoveryEvent[]);
function row(id: string, gate: "passed" | "rejected" = "passed", entries = [first, second]) {
  return {
    id,
    gate,
    startedAt: "2099-01-01",
    stages: [{ stage: "implement", round: 1 }],
    runtimes: ["codex/model"],
    tokens: {},
    reviewTokens: {},
    elapsedMs: 5,
    delivery: delivery(state, entries, true, gate, undefined, "two", undefined, history, [1]),
  } as TaskRow;
}
it("keeps unrevised and rejected returns in the denominator and excludes unclassified reviews", () => {
  const missing = row("a", "rejected", [first]);
  const same = row("b", "passed", [{ ...first, head }, second]);
  const legacy = row("d", "rejected", [{ ...first, v: 1 } as LedgerEntry]);
  const tasks = [missing, same, row("c", "rejected"), legacy, row("e"), row("f", "passed", [{ ...second, attempt_no: 1 }])];
  expect(deliverySummary(tasks)).toMatchObject({
    firstPass: { passed: 1, total: 5, insufficient: false },
    unknownFirst: 1,
    correction: { passed: 1, total: 4 },
    noRetry: [{ run: "a", reason: "unknown" }],
    freshRecovery: { passed: 3, total: 6 },
  });
  expect(JSON.stringify(tasks)).not.toContain("PRIVATE");
  expect(delivery(state, [second], true, "passed", undefined, "two", undefined, history, []).freshRounds).toEqual([]);
  expect(delivery(state, [first], false, "unknown", undefined, undefined, undefined, history, []).first).toBe("unknown");
});
it("pairs only unique matched conditions, preserves independent truth and missing cost", () => {
  const a: Observations["cases"][number] = {
    run: "a",
    case: "C",
    model: "codex/model",
    start,
    budget: "1",
    arm: "baseline",
    source: "test",
    truth: "fail",
    evidence: "ref1",
  };
  const b = { ...a, run: "b", arm: "candidate" as const, truth: "pass" as const };
  const tasks = [row("a"), row("b", "rejected")];
  expect(comparisons(tasks, [a, b])).toMatchObject({
    n: 1,
    insufficient: true,
    falseAccept: { passed: 1, total: 1 },
    falseReject: { passed: 1, total: 1 },
  });
  for (const mismatch of [{ start: head }, { budget: "2" }, { model: "other" }, { case: "D" }])
    expect(comparisons(tasks, [a, { ...b, ...mismatch }]).n).toBe(0);
  const file = path.join(env.home, "o.json");
  write(file, JSON.stringify({ v: 1, cases: [a, a], learning: [] }));
  expect(() => readObservations(file)).toThrow(/Duplicate/);
});
it("links verified tidy content and separates exposure, behavior, recurrence and missing evidence", () => {
  const p = env.project();
  const file = path.join(p.agents.lead!.memory.project!, "reviewed.md");
  const after = "private lesson";
  const update = commitChanges(p, { agent: "lead" }, [{ file, before: null, after }], {
    run: "origin",
    id: "lessons/test",
    evidence: [start],
  }).id;
  const block = entryBlock({ scope: "project", rel: "reviewed.md", score: 1, excerpt: after, excerptTruncated: false });
  const tasks = ["seen", "dropped", "missing"].map((id) => row(id));
  const dirs = new Map(tasks.map((t) => [t.id, path.join(p.paths.runs, t.id)]));
  for (const [run, dir] of dirs) {
    if (run === "missing") continue;
    write(
      path.join(dir, "stages/assemble-r1/context-manifest.json"),
      JSON.stringify({ round: 1, items: [{ kind: "memory", source: file, score: 1, sha256: sha256Of(block), shown: run === "seen" }] }),
    );
  }
  const observations = tasks.map((t) => ({
    run: t.id,
    update,
    trigger: "T",
    repeated: t.id === "missing" ? null : t.id === "dropped",
    evidence: "E",
  }));
  const result = learning(p, tasks, dirs, observations);
  expect(result.recurrence[0]).toMatchObject({
    repeated: { passed: 1, total: 2 },
    notLoaded: 1,
    unknown: 1,
    unknownLoad: 1,
    behaviorEvidence: 0,
  });
  expect(JSON.stringify(result)).not.toContain(after);
  const withBehavior = learning(p, tasks, dirs, [{ ...observations[0]!, behaviorEvidence: "command-1" }]);
  expect(withBehavior.recurrence[0]).toMatchObject({ behaviorEvidence: 1, repeated: { total: 1, passed: 0 } });
  undoReuse(p, update);
  expect(learning(p, tasks, dirs, observations).unmatched).toBe(3);
  fs.writeFileSync(path.join(p.paths.root, "tidy-history", update + ".json"), "{}");
  expect(learning(p, tasks, dirs, []).unreadable).toBe(1);
});

it("joins validated recovery inputs only to explicit resumes, excluding follow-up reopens", async () => {
  const { record, startRecovery } = await import("../src/recovery.js");
  const { buildTaskReport } = await import("../src/eval-tasks.js");
  const { loadEvalRuns } = await import("../src/eval-metrics.js");
  const p = env.project();
  const dir = path.join(p.paths.runs, "recover");
  write(path.join(dir, "task.md"), "private task");
  const recovery = startRecovery(dir, "policy");
  const wakes = [1, 2, 3].map((round) => ({
    round,
    agent: "lead",
    at: "2026-12-18T00:00:00Z",
    ok: true,
    runtime: "codex",
    model: "model",
    duration_ms: 10,
    output_tokens: 3,
  }));
  for (const w of wakes)
    record(dir, "input", "a" + w.round, { round: w.round, attempt: "a" + w.round, head }, { resumed: false, userPrompt: "private prompt" });
  record(dir, "end", "3", { round: 3, head }, {});
  write(
    path.join(dir, "state.json"),
    JSON.stringify({
      run_id: "recover",
      recovery,
      solo_agent: "lead",
      rounds: 3,
      started_at: "2026-12-18T00:00:00Z",
      ended_at: "2026-12-18T00:00:10Z",
      outcome: "completed",
      end_reason: "done",
      result_branch: { base: start, head, branch: "test", files: 1 },
      wakes,
    }),
  );
  write(
    path.join(dir, "log.jsonl"),
    [
      { event: "resume", rounds: 1 },
      { event: "reopen", n: 1 },
      { event: "resume", rounds: 2 },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  const entries = [
    { ...first, impl_run_id: "recover" },
    { ...second, impl_run_id: "recover" },
  ];
  const report = buildTaskReport({
    ...loadEvalRuns(p.paths.runs, "lead"),
    ledger: { entries, corrupt: false },
    gate: () => ({ ok: true, entry: entries[1]!, checks: { required: 2, passed: 2, failed: 0 } }),
  });
  expect(report.tasks[0]).toMatchObject({ recovery: "present", delivery: { freshRounds: [2], resumes: [2] }, attempts: 3 });
  expect(report.summary.delivery).toMatchObject({
    freshRecovery: { passed: 1, total: 1 },
    correction: { passed: 1, total: 1 },
    requiredAC: { passed: 2, total: 2 },
  });
  expect(JSON.stringify(report)).not.toContain("private");
});

it("associates a verified skill with a reviewed proposal and limits comparisons to an earlier baseline", () => {
  const p = env.project();
  const source = path.join(p.paths.skillsDir, "retry", "SKILL.md");
  const after = "Retry once\n";
  const event = "f".repeat(64);
  const key = "lessons/retry";
  const audit = {
    reviewer: "reviewer",
    runtime: "codex",
    decisions: [
      {
        id: key,
        status: "accepted",
        accepted_as: key,
        verified: true,
        evidence: ["test"],
        reason: "private",
        origin: { run: "origin", agent: "lead", runtime: "claude-code", recovery: { eligible: true, ids: [event] } },
      },
    ],
  };
  write(path.join(p.paths.root, "proposals/.reviews/decision.md"), "# Independent proposal review\n\n" + JSON.stringify(audit));
  const update = commitChanges(p, { skill: "retry" }, [{ file: source, before: null, after }], {
    run: "origin",
    id: key,
    evidence: [event],
  }).id;
  const a = { ...row("before"), startedAt: "2000-01-01", endedAt: "2000-01-02" },
    b = row("after");
  const dir = path.join(p.paths.runs, "after");
  write(
    path.join(dir, "stages/assemble-r1/context-manifest.json"),
    JSON.stringify({ round: 1, items: [{ kind: "skill", source, sha256: sha256Of(after.trim()), shown: true }] }),
  );
  const label = { case: "X", model: "codex/model", start, budget: "10", source: "test" as const, evidence: "test" };
  const { pairs } = comparisons(
    [a, b],
    [
      { ...label, run: a.id, arm: "baseline" },
      { ...label, run: b.id, arm: "candidate" },
    ],
  );
  const result = learning(
    p,
    [a, b],
    new Map([[b.id, dir]]),
    [{ update, run: b.id, trigger: "timeout", repeated: false, evidence: "test" }],
    pairs,
  );
  expect(result.proposals[0]).toMatchObject({ record: key, accepted: true, events: [event] });
  expect(result.updates[0]).toMatchObject({ kind: "skill", events: [event] });
  expect(result.loads).toEqual([{ run: b.id, update, provided: true }]);
  expect(result.recurrence[0]?.beforeAfter).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain("private");
});
