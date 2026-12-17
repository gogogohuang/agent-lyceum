import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { makeEnv, write, type TestEnv } from "./helpers.js";
import { planId, writePlan, type Plan } from "../src/plan.js";
import { loadEvalRuns } from "../src/eval-metrics.js";
import { buildSoloReport, formatSolo } from "../src/eval-solo.js";
import type { LedgerEntry } from "../src/review-ledger.js";
let env: TestEnv;
afterEach(() => env.cleanup());
function seed(id: string, playbook: Plan["playbook"]) {
  const dir = path.join(env.project().paths.runs, id);
  const at = "2026-12-17T00:00:00Z";
  write(
    path.join(dir, "state.json"),
    JSON.stringify({
      run_id: id,
      solo_agent: "lead",
      rounds: 2,
      started_at: at,
      ended_at: at,
      outcome: "completed",
      end_reason: "done",
      review: "skipped",
      review_reason: "no-findings",
      reopened: [{ at: "2026-12-17T00:00:01Z", review_fix: true }],
      wakes: [
        { round: 1, at, duration_ms: 30, output_tokens: 7 },
        { round: 2, at: "2026-12-17T00:00:02Z", duration_ms: 50, output_tokens: 4 },
      ],
    }),
  );
  const plan: Plan = {
    v: 1,
    run: id,
    at,
    playbook,
    source: playbook === "fix" ? "common-agent" : "deterministic",
    plan_id: "",
    declared_playbook: "fix",
    confidence: 0.8,
    reasons: {},
    playbook_guideline: {},
    fallback_reason: null,
    choice: { persona: "x", skills: ["lint"], memory: { hint: "", scopes: [] }, tier: null },
    baseline: { persona: null, skills: [], persona_candidates: [] },
    common_agent: { runtime: "codex", model: null, usage: { inputTokens: 12 }, output_sha256: "0".repeat(64) },
  };
  plan.plan_id = planId(plan);
  writePlan(dir, plan);
  write(
    path.join(dir, "stages/assemble-r1/context-manifest.json"),
    JSON.stringify({
      round: 1,
      persona_selected: "x",
      missing_skills: ["no"],
      items: [
        { kind: "persona", id: "persona:x", bytes: 5, origin: "directive", shown: true, plan_id: plan.plan_id },
        { kind: "skill", id: "skill:lint", bytes: 10, origin: "plan", shown: false, plan_id: plan.plan_id },
      ],
    }),
  );
}
it("groups unclassified separately, compares only plan choices and reports review and wake coverage", () => {
  env = makeEnv();
  seed("one", "fix");
  seed("two", "unclassified");
  const entry = {
    v: 2,
    review_id: "a",
    impl_run_id: "one",
    verdict: "changes_requested",
    findings: { blocking: 1, nit: 1, in_scope: 1, out_of_scope: 1 },
    usage: { outputTokens: 3 },
    verdict_adjusted: false,
  } as LedgerEntry;
  const loaded = loadEvalRuns(env.project().paths.runs, "lead");
  const input = { ...loaded, ledger: { entries: [entry, entry, { ...entry, review_id: "b", verdict: "pass" as const, verdict_adjusted: true }], corrupt: false } };
  const report = buildSoloReport(input);
  expect(report.groups.map((g) => g.playbook).sort()).toEqual(["fix", "unclassified"]);
  expect(formatSolo(report)).toContain("樣本不足");
  const filtered = buildSoloReport({ ...input, playbook: "fix" });
  expect(filtered.groups).toHaveLength(1);
  expect(filtered.groups[0]).toMatchObject({
    n: 1,
    declaredAgreement: 1,
    changedRate: 1,
    review: { nitRate: 0.5, outOfScopeRate: 0.5, adjustedRate: 0.5, nextPassRate: 1, reasons: { "no-findings": 1 } },
    loaded: { skill: { items: 1, bytes: 10, dropped: 1 } },
    cost: {
      classify: { inputTokens: 12 },
      implement: { outputTokens: 7 },
      fix: { outputTokens: 4, durationMs: 50 },
      review: { coverage: "partial", outputTokens: 6 },
    },
  });
});

it("keeps legacy review costs separate when the reviewer runtime changes", () => {
  env = makeEnv();
  seed("one", "fix");
  const entry = { v: 1, impl_run_id: "one", review_id: "a", reviewer_runtime: "codex", usage: { outputTokens: 3 } } as LedgerEntry;
  const loaded = loadEvalRuns(env.project().paths.runs, "lead");
  const ledger = { entries: [entry, entry, { ...entry, review_id: "b", reviewer_runtime: "claude-code" }], corrupt: false };
  const report = buildSoloReport({ ...loaded, ledger });
  expect(report.groups[0]?.cost.review).toMatchObject({
    outputTokens: null,
    byRuntime: { codex: { outputTokens: { total: 3 } }, "claude-code": { outputTokens: { total: 3 } } },
  });
});

it("excludes tidy runs before selecting the latest Solo tasks", () => {
  env = makeEnv();
  seed("task", "fix");
  const runs = env.project().paths.runs;
  const at = "2026-12-17T01:00:00Z";
  write(path.join(runs, "maintenance", "state.json"), JSON.stringify({
    run_id: "maintenance", solo_agent: "lead", tidy: true, started_at: at, ended_at: at, wakes: [],
  }));
  const loaded = loadEvalRuns(runs, "lead");
  expect(loaded.runs).toHaveLength(2);
  const report = buildSoloReport({ ...loaded, ledger: { entries: [], corrupt: false }, window: 1 });
  expect(report.runs).toEqual(["task"]);
});
