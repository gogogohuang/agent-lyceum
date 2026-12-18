import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { makeEnv, write, type TestEnv } from "./helpers.js";
import { planId, writePlan, type Plan } from "../src/plan.js";
import { loadEvalRuns } from "../src/eval-metrics.js";
import { buildSoloReport, formatSolo } from "../src/eval-solo.js";
import type { LedgerEntry } from "../src/review-ledger.js";
let env: TestEnv;
afterEach(() => env.cleanup());
function seed(id: string, playbook: Plan["playbook"], extra = {}) {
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
        { round: 1, at, ok: true, runtime: "codex", duration_ms: 30, output_tokens: 7 },
        { round: 2, at: "2026-12-17T00:00:02Z", ok: true, runtime: "codex", duration_ms: 50, output_tokens: 4 },
      ],
      ...extra,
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
it("deduplicates ledger reviews, separates unclassified runs and compares only plan choices", () => {
  env = makeEnv();
  seed("one", "fix");
  seed("two", "unclassified");
  const entry = {
    v: 2,
    impl_run_id: "one",
    impl_runtime: "codex", reviewer_runtime: "claude-code", attempt_no: 1,
    review_id: "first",
    verdict: "changes_requested",
    findings: { blocking: 1, nit: 1, in_scope: 1, out_of_scope: 1 },
    usage: { outputTokens: 3 },
    verdict_adjusted: false,
  } as LedgerEntry;
  const loaded = loadEvalRuns(env.project().paths.runs, "lead");
  const input = { ...loaded, ledger: { entries: [entry, entry, { ...entry, review_id: "second", attempt_no: 2, verdict: "pass" as const, verdict_adjusted: true }], corrupt: false } };
  const report = buildSoloReport(input);
  expect(report.groups.map((g) => g.playbook).sort()).toEqual(["fix", "unclassified"]);
  expect(formatSolo(report)).toContain("樣本不足");
  const filtered = buildSoloReport({ ...input, playbook: "fix" });
  expect(filtered.groups).toHaveLength(1);
  expect(filtered.groups[0]).toMatchObject({
    n: 1,
    declaredAgreement: 1,
    changedRate: 1,
    manifestCoverage: { expected: 2, rate: 0.5, gaps: [{ run: "one", round: 2, reason: "missing" }] },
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

it("excludes tidy and pure review before windowing but keeps reopened implementations", () => {
  env = makeEnv();
  const target = { base: "a".repeat(40), head: "b".repeat(40) };
  seed("impl", "fix", { review_target: target });
  seed("tidy", "fix", { tidy: true });
  seed("review", "fix", { review_target: target, wakes: [{ round: 1, error: "interrupted" }, { round: 2, read_only: true }] });
  const loaded = loadEvalRuns(env.project().paths.runs, "lead");
  const input = { ...loaded, runs: loaded.runs.sort((a, b) => a.id.localeCompare(b.id)), ledger: { entries: [], corrupt: false } };
  expect(buildSoloReport(input).runs).toEqual(["impl"]);
  expect(buildSoloReport({ ...input, window: 1 }).runs).toEqual(["impl"]);
  expect(() => buildSoloReport({ ...input, run: "review" })).toThrow(/Unknown/);
});

it("counts only matching manifests and never substitutes a later round for the first", () => {
  env = makeEnv();
  seed("one", "fix");
  const root = path.join(env.project().paths.runs, "one", "stages");
  const row = JSON.stringify({ round: 2, persona_selected: null, items: [], missing_skills: [] });
  for (const round of [1, 2, 3]) write(path.join(root, "assemble-r" + round, "context-manifest.json"), row);
  const loaded = loadEvalRuns(env.project().paths.runs, "lead");
  const report = buildSoloReport({ ...loaded, ledger: { entries: [], corrupt: false } });
  expect(report.groups[0]).toMatchObject({
    manifestCount: 1, changedRate: null,
    manifestCoverage: { expected: 2, rate: 0.5, gaps: [{ run: "one", round: 1, reason: "invalid" }] },
  });
  expect(formatSolo(report)).toContain("manifests=1/2");
});

it("counts interrupted active rounds once before and after resume, with or without a manifest", () => {
  env = makeEnv();
  const at = "2026-12-17T00:00:00Z";
  const active = { lead: { round: 2, since: at, handling: [] } };
  const wakes = [{ agent:"lead", round:1, at, ok:true }];
  const interrupted = { ...wakes[0], round:2, ok:false, error:"interrupted" };
  seed("mixed", "fix");
  const read = (extra: object) => {
    write(path.join(env.project().paths.runs, "mixed", "state.json"),
      JSON.stringify({ run_id: "mixed", solo_agent: "lead", started_at: at, rounds: 2, pid: 0, ...extra }));
    const loaded = loadEvalRuns(env.project().paths.runs, "lead");
    return buildSoloReport({ ...loaded, ledger: { entries: [], corrupt: false } }).groups[0]!.manifestCoverage;
  };
  const before = read({ wakes, active });
  expect(before).toEqual({ expected:2, rate:0.5, gaps:[{run:"mixed",round:2,reason:"missing"}] });
  expect(read({ wakes:[...wakes, interrupted] })).toEqual(before);
  expect(read({ wakes:[...wakes, interrupted], active })).toEqual(before);
  write(path.join(env.project().paths.runs,"mixed/stages/assemble-r2/context-manifest.json"),
    JSON.stringify({round:2,persona_selected:null,missing_skills:[],items:[]}));
  expect(read({ wakes, active })).toEqual({ expected:2, rate:1, gaps:[] });
  expect(read({ wakes:[...wakes, interrupted] })).toEqual({ expected:2, rate:1, gaps:[] });
});

it("excludes a second pass by the writer even when the ledger claims a different writer", () => {
  env = makeEnv();
  seed("writer", "fix");
  const entries = [1, 2].map(attempt_no => ({
    v: 2, impl_run_id: "writer", review_id: String(attempt_no), attempt_no,
    verdict: attempt_no === 1 ? "changes_requested" : "pass",
    reviewer_runtime: attempt_no === 1 ? "claude-code" : "codex",
    impl_runtime: attempt_no === 1 ? "codex" : "claude-code",
  } as LedgerEntry));
  const loaded = loadEvalRuns(env.project().paths.runs, "lead");
  const report = buildSoloReport({ ...loaded, ledger: { entries, corrupt: false } });
  expect(report.groups[0]!.review).toMatchObject({ nextRoundCount: 0, nextPassRate: null });
});
