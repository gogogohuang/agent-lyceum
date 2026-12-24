import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadEvalRuns } from "../src/eval-metrics.js";
import type { Observations } from "../src/eval-observations.js";
import { type Plan, planId, writePlan } from "../src/plan.js";
import { buildTaskReport, formatTasks, type TaskReport } from "../src/eval-tasks.js";
import type { LedgerEntry } from "../src/review-ledger.js";
import { makeMemoryEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
beforeEach(() => {
  env = makeMemoryEnv();
});
afterEach(() => env.cleanup());

const start = "a".repeat(40);
const head = "b".repeat(40);
const at = (sec: number) => new Date(Date.UTC(2026, 11, 24) + sec * 1000).toISOString();
const usage = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 };

interface Seed {
  scale?: number;
  log?: object[];
  metrics?: object;
  wake?: object;
  reviewUsage?: object;
  reviewAt?: number;
  state?: object;
  version?: string;
}
const entries: LedgerEntry[] = [];
beforeEach(() => entries.splice(0));

/** A one-wake Solo pipeline run: 100 s of work, then a 20 s review that starts after the run's own `end`. */
function seed(run: string, o: Seed = {}) {
  const k = o.scale ?? 1;
  const dir = path.join(env.project().paths.runs, run);
  const wake = { round: 1, agent: "lead", at: at(0), ok: true, runtime: "codex", model: "model", duration_ms: 1000, ...o.wake };
  write(
    path.join(dir, "state.json"),
    JSON.stringify({
      run_id: run, base_sha: start, solo_agent: "lead", rounds: 1, max_rounds: 20, started_at: at(0), ended_at: at(100 * k),
      outcome: "completed", end_reason: "done", review: "pass", result_branch: { base: start, head, branch: "x", files: 1 }, wakes: [wake], ...o.state,
    }),
  );
  if (o.version !== "") {
    write(path.join(dir, "eval-snapshot.json"), JSON.stringify({ version: 1, lyceum_version: o.version ?? "0.83.0", agents: {}, common_md_sha256: null, records: { decisions: [], lessons: [] } }));
  }
  const scaled = Object.fromEntries(Object.entries(usage).map(([f, n]) => [f, n * 100 * k]));
  write(
    path.join(dir, "wake-metrics.jsonl"),
    JSON.stringify({ kind: "wake", runId: run, wakeId: `${run}:1`, agentId: "lead", reason: "init", attempt: 0, runtime: "codex", outcome: "success", ...(o.metrics ?? scaled) }) + "\n",
  );
  const log = o.log ?? [
    { ts: at(0), event: "start" },
    { ts: at(100 * k), event: "end" },
    { ts: at(100 * k), event: "stage-start", stage: "review" },
    { ts: at(120 * k), event: "stage-end", stage: "review", ok: true },
    { ts: at(120 * k), event: "stage-end", stage: "pipeline", rounds: 1 },
  ];
  write(path.join(dir, "log.jsonl"), log.map((r) => JSON.stringify(r)).join("\n") + "\n");
  entries.push({
    v: 2, impl_run_id: run, review_id: `review-${run}`, attempt_no: 1, verdict: "pass", impl_runtime: "codex", reviewer_runtime: "claude-code",
    base: start, head, at: at(o.reviewAt ?? 119 * k), usage: o.reviewUsage ?? scaled,
  } as unknown as LedgerEntry);
}
const cold = { conditions: "cold" };
const label = { case: "C", start, model: "codex/model", budget: "one", source: "test" as const, evidence: "e" };
const cases = (truth: ("pass" | "fail" | undefined)[] = ["pass", "pass"], extra: object[] = [cold, cold]): Observations["cases"] =>
  (["baseline", "candidate"] as const).map((arm, i) => ({ ...label, run: arm, arm, ...(truth[i] ? { truth: truth[i] } : {}), ...extra[i] }));

function report(labels: Observations["cases"] = [], gate: (run: string) => boolean = () => true): TaskReport {
  return buildTaskReport({
    ...loadEvalRuns(env.project().paths.runs, "lead"),
    observations: { v: 1, cases: labels, learning: [] },
    ledger: { entries, corrupt: false },
    gate: (run) => (gate(run) ? { ok: true, entry: entries.find((e) => e.impl_run_id === run)! } : { ok: false, reason: "changes-requested" }) as never,
  });
}
const totals = (r: TaskReport, id = "baseline") => r.tasks.find((t) => t.id === id)!.totals;

/** Recovery journal records are what shows that no review call is missing from the ledger. */
async function journal(run: string, calls: { attempt: string; ok: boolean }[]) {
  const { record, startRecovery } = await import("../src/recovery.js");
  const dir = path.join(env.project().paths.runs, run);
  write(path.join(dir, "task.md"), "task");
  const recovery = startRecovery(dir, "policy");
  record(dir, "input", "a1", { round: 1, attempt: "a1", head }, { resumed: false });
  for (const c of calls) {
    record(dir, "review-input", c.attempt, { round: 1, head, attempt: c.attempt }, { runtime: "claude-code" });
    record(dir, "review-output", c.attempt, { round: 1, head, attempt: c.attempt }, { ok: c.ok });
  }
  record(dir, "end", "1", { round: 1, head }, {});
  record(dir, "gate", "1", { round: 1, head }, { verdict: "pass" });
  return recovery;
}
async function complete(run: string, o: Seed = {}, calls = [{ attempt: `review-${run}/1`, ok: true }]) {
  fs.rmSync(path.join(env.project().paths.runs, run), { recursive: true, force: true });
  seed(run, { ...o, state: { ...o.state, recovery: await journal(run, calls) } });
}

it("counts every stage's tokens and the time up to the end of the review, not of the run", async () => {
  await complete("baseline", { version: "0.83.0" });
  // 1000 for the wake and 1000 for the review.
  expect(totals(report())).toMatchObject({ version: "0.83.0", tokens: 2000, missing: [], wallMs: 120_000, stoppedMs: 0, activeMs: 120_000 });
});

it("leaves the token total unknown and names the stage when any call has a missing field", async () => {
  await complete("baseline", { metrics: { ...usage, cacheWriteTokens: undefined } });
  expect(totals(report())).toMatchObject({ tokens: null, missing: ["implement"] });
  entries.splice(0);
  await complete("baseline", { reviewUsage: { outputTokens: 5 } });
  expect(totals(report())).toMatchObject({ tokens: null, missing: ["review"] });
});

it("does not hide a failed review call that left no ledger entry", async () => {
  await complete("baseline", {}, [{ attempt: "lost/1", ok: false }, { attempt: "review-baseline/1", ok: true }]);
  expect(totals(report())).toMatchObject({ tokens: null, missing: ["review"] });
});

it("cannot rule out unrecorded review calls without the recovery journal", () => {
  seed("baseline");
  expect(totals(report())).toMatchObject({ tokens: null, missing: ["review"] });
});

it("lists waiting for a person apart from working time, and an automatic fix as work", async () => {
  await complete("baseline", {
    reviewAt: 59,
    log: [
      { ts: at(0), event: "start" },
      { ts: at(50), event: "end" },
      { ts: at(50), event: "stage-start", stage: "review" },
      { ts: at(60), event: "stage-end", stage: "review", ok: true },
      { ts: at(61), event: "stage-start", stage: "fix" },
      { ts: at(62), event: "resume", rounds: 1 },
      { ts: at(62), event: "reopen", n: 1 },
      { ts: at(90), event: "end" },
      { ts: at(90), event: "stage-end", stage: "pipeline", rounds: 2 },
      { ts: at(1090), event: "resume", rounds: 2 },
      { ts: at(1200), event: "end" },
    ],
  });
  expect(totals(report())).toMatchObject({ wallMs: 1_200_000, stoppedMs: 1_000_000, activeMs: 200_000 });
});

it("keeps waiting unknown when a run was killed, reviewed later by hand, or its log is damaged or rotated away", async () => {
  const killed = [{ ts: at(0), event: "start" }, { ts: at(30), event: "wake" }, { ts: at(500), event: "resume", rounds: 1 }, { ts: at(600), event: "end" }];
  await complete("baseline", { log: killed });
  expect(totals(report())).toMatchObject({ wallMs: 600_000, stoppedMs: null, activeMs: null });
  entries.splice(0);
  await complete("baseline", { reviewAt: 5000 });
  expect(totals(report())).toMatchObject({ wallMs: 5_000_000, stoppedMs: null, activeMs: null });
  entries.splice(0);
  await complete("baseline", { log: killed.slice(1) });
  expect(totals(report())).toMatchObject({ wallMs: null, stoppedMs: null, activeMs: null });
  write(path.join(env.project().paths.runs, "baseline", "log.jsonl"), "{broken");
  expect(totals(report())).toMatchObject({ wallMs: null, stoppedMs: null, activeMs: null });
});

it("keeps an interrupted review out of the waiting time and does not end the run at the review's start", async () => {
  const cut = [{ ts: at(0), event: "start" }, { ts: at(100), event: "end" }, { ts: at(100), event: "stage-start", stage: "review" }];
  await complete("baseline", { log: cut });
  expect(totals(report())).toMatchObject({ wallMs: null, stoppedMs: null, activeMs: null });
  entries.splice(0);
  await complete("baseline", {
    log: [
      ...cut,
      { ts: at(500), event: "resume", rounds: 1 },
      { ts: at(600), event: "end" },
      { ts: at(600), event: "stage-start", stage: "review" },
      { ts: at(620), event: "stage-end", stage: "review", ok: true },
    ],
  });
  expect(totals(report())).toMatchObject({ wallMs: 620_000, stoppedMs: null, activeMs: null });
});

it("does not count a review sent by hand between two sessions as waiting", async () => {
  await complete("baseline", {
    reviewAt: 300,
    log: [{ ts: at(0), event: "start" }, { ts: at(100), event: "end" }, { ts: at(500), event: "resume", rounds: 1 }, { ts: at(600), event: "end" }],
  });
  expect(totals(report())).toMatchObject({ wallMs: 600_000, stoppedMs: null, activeMs: null });
});

it("counts the wait after a fix that never started as waiting, not as an automatic fix", async () => {
  await complete("baseline", {
    log: [
      { ts: at(0), event: "start" },
      { ts: at(100), event: "end" },
      { ts: at(120), event: "stage-start", stage: "fix" },
      { ts: at(130), event: "stage-end", stage: "fix", ok: false },
      { ts: at(130), event: "stage-end", stage: "pipeline" },
      { ts: at(1130), event: "resume", rounds: 1 },
      { ts: at(1200), event: "end" },
    ],
  });
  expect(totals(report())).toMatchObject({ wallMs: 1_200_000, stoppedMs: 1_000_000, activeMs: 200_000 });
});

const mail = (...file: string[]) => path.join(env.project().paths.runs, "baseline", "mail", ...file);
const attempt = (claim: string, n = 1) =>
  write(mail("attempts", `${claim}-a${n}.json`), JSON.stringify({ id: `${claim}-a${n}`, claim_id: claim, agent: "lead", n, started_at: at(n) }));
const claim = (id: string, message: string) => write(mail("claims", `${id}.json`), JSON.stringify({ id, agent: "lead", message_ids: [message] }));

/** State with `n` recorded wakes. Each of them left one attempt record. */
const woken = (n: number) => ({
  state: { rounds: n, wakes: Array.from({ length: n }, (_, i) => ({ round: i + 1, agent: "lead", at: at(i), ok: true, runtime: "codex", model: "model", duration_ms: 1000 })) },
});

it("counts one logical wake-up per dispatch however often it was tried", async () => {
  await complete("baseline", woken(4));
  expect(totals(report()).logicalWakes).toBeNull();
  attempt("c1");
  attempt("c1", 2);
  attempt("c2");
  attempt("c3");
  claim("c1", "m1");
  claim("c2", "m1");
  claim("c3", "m2");
  expect(totals(report()).logicalWakes).toBe(2);
});

it.each(["c1-a1", "c1-a2", "c2-a1"])("reports unknown logical wake-ups when only attempt %s is lost", async (lost) => {
  await complete("baseline", woken(3));
  attempt("c1");
  attempt("c1", 2);
  attempt("c2");
  claim("c1", "m1");
  claim("c2", "m2");
  expect(totals(report()).logicalWakes).toBe(2);
  fs.rmSync(mail("attempts", `${lost}.json`));
  expect(totals(report()).logicalWakes).toBeNull();
});

it("reports unknown logical wake-ups when an attempt has no recorded wake", async () => {
  await complete("baseline");
  attempt("c1");
  attempt("c2");
  claim("c1", "m1");
  claim("c2", "m2");
  expect(totals(report()).logicalWakes).toBeNull();
});

it.each([
  ["null attempt", "attempts/c1-a1.json", "null"],
  ["torn attempt", "attempts/c1-a1.json", "{"],
  ["attempt without a claim id", "attempts/c1-a1.json", '{"agent":"lead"}'],
  ["claim id that leaves the run", "attempts/c1-a1.json", '{"agent":"lead","claim_id":"../../x"}'],
  ["null claim", "claims/c1.json", "null"],
  ["claim without messages", "claims/c1.json", "{}"],
])("reports unknown logical wake-ups instead of crashing on a %s", async (_name, file, body) => {
  await complete("baseline");
  attempt("c1");
  claim("c1", "m1");
  write(mail(file), body);
  expect(totals(report())).toMatchObject({ logicalWakes: null, tokens: 2000 });
});

it("reports unknown logical wake-ups when a claim is missing", async () => {
  await complete("baseline");
  attempt("c1");
  expect(totals(report()).logicalWakes).toBeNull();
});

const classified = [
  { ts: at(0), event: "start" },
  { ts: at(0), event: "stage-start", stage: "classify", reused: false },
  { ts: at(5), event: "stage-end", stage: "classify" },
  { ts: at(100), event: "end" },
];
function plan(fallback_reason: string, common_agent?: object) {
  const body = {
    playbook: "unclassified" as const,
    source: "deterministic" as const,
    choice: { persona: null, skills: [], tier: null, memory: { hint: "", scopes: [] } },
    baseline: { persona: null, skills: [], persona_candidates: [] },
  };
  writePlan(path.join(env.project().paths.runs, "baseline"), {
    v: 1, plan_id: planId(body), run: "baseline", at: at(0), declared_playbook: null, fallback_reason, playbook_guideline: {}, reasons: {}, confidence: null, ...body,
    ...(common_agent ? { common_agent } : {}),
  } as Plan);
}

it("does not take a logged classification without a readable plan for a free one", async () => {
  await complete("baseline", { log: classified });
  expect(totals(report())).toMatchObject({ tokens: null, missing: ["classify"] });
  write(path.join(env.project().paths.runs, "baseline", "plan.json"), "{broken");
  expect(totals(report())).toMatchObject({ tokens: null, missing: ["classify"] });
});

it("does not take a broken plan or a damaged log for a run without classification", async () => {
  await complete("baseline");
  write(path.join(env.project().paths.runs, "baseline", "plan.json"), "null");
  expect(totals(report())).toMatchObject({ tokens: null, missing: ["classify"] });
  entries.splice(0);
  await complete("baseline");
  write(path.join(env.project().paths.runs, "baseline", "log.jsonl"), "{broken");
  expect(totals(report())).toMatchObject({ tokens: null, missing: ["classify"] });
});

it.each([
  ["no-common-agent", undefined, 2000],
  ["missing-guideline", undefined, 2000],
  ["unsupported-runtime", undefined, 2000],
  ["call-failed", undefined, null],
  ["call-failed", {}, null],
  ["invalid-output", usage, 2010],
] as const)("charges a classification with fallback %s and usage %j as %s", async (reason, used, tokens) => {
  await complete("baseline", { log: classified });
  plan(reason, used && { runtime: "codex", model: "m", usage: used, output_sha256: "0".repeat(64) });
  expect(totals(report())).toMatchObject({ tokens, missing: tokens === null ? ["classify"] : [] });
});

it("reports candidate/baseline ratios for a pair of equal quality", async () => {
  await complete("baseline", { scale: 10, version: "0.83.0" });
  await complete("candidate", { scale: 1, version: "0.84.0" });
  const r = report(cases());
  expect(r.comparison.pairs[0]!.performance).toMatchObject({
    equalQuality: true, comparable: true, excluded: [], conditions: ["cold", "cold"], versions: ["0.83.0", "0.84.0"], tokens: [20_000, 2000], tokenRatio: 0.1,
    wallMs: [1_200_000, 120_000], timeRatio: 0.1, activeMs: [1_200_000, 120_000], activeRatio: 0.1, attempts: [1, 1],
  });
  expect(r.comparison.performance).toMatchObject({ equalQuality: 1, tokenRatio: { n: 1, median: 0.1, p90: 0.1 }, timeRatio: { n: 1, median: 0.1, insufficient: true } });
  const text = formatTasks(r);
  expect(text).toContain("tokenRatio=0.1");
  expect(text).toContain("pair C baseline/candidate wall=1200s/120s");
  expect(text).toMatch(/baseline accepted=1\/1 .*wall=1200s/);
});

it("takes the time ratio from the wall clock, waits included, and keeps the active ratio apart", async () => {
  await complete("baseline", { scale: 10 });
  await complete("candidate", {
    log: [{ ts: at(0), event: "start" }, { ts: at(60), event: "end" }, { ts: at(540), event: "resume", rounds: 1 }, { ts: at(600), event: "end" }],
    reviewAt: 50,
  });
  const { comparison } = report(cases());
  expect(comparison.pairs[0]!.performance).toMatchObject({ wallMs: [1_200_000, 600_000], timeRatio: 0.5, activeMs: [1_200_000, 120_000], activeRatio: 0.1 });
  expect(comparison.arms.candidate.wallMs).toMatchObject({ n: 1, median: 600_000 });
});

it("judges the sample size of each ratio by its own known values", async () => {
  const labels: Observations["cases"] = [];
  for (let i = 0; i < 5; i++)
    for (const c of cases()) {
      const run = `${c.arm}-${i}`;
      await complete(run, { metrics: { outputTokens: 1 } });
      labels.push({ ...c, run, case: `C${i}` });
    }
  const r = report(labels);
  expect(r.comparison.performance).toMatchObject({
    equalQuality: 5, comparable: 5, tokenRatio: { n: 0, unknown: 5, insufficient: true }, timeRatio: { n: 5, insufficient: false },
  });
  expect(formatTasks(r)).toMatch(/tokenRatio=n\/a \(0\/5\) 樣本不足 timeRatio=1 p90=1 \(5\/5\) activeRatio/);
});

it.each([
  ["conditions", [{}, {}], "0.83.0"],
  ["version", [cold, cold], ""],
  ["version", [cold, cold], "unknown"],
] as const)("gives no ratio without evidence of the %s", async (reason, extra, version) => {
  await complete("baseline");
  await complete("candidate", { version });
  const { comparison } = report(cases(undefined, [...extra]));
  expect(comparison.pairs[0]!.performance).toMatchObject({
    equalQuality: true, comparable: false, excluded: [reason], tokenRatio: null, timeRatio: null, activeRatio: null, tokens: [2000, 2000], wallMs: [120_000, 120_000],
  });
  expect(comparison.performance).toMatchObject({ equalQuality: 1, comparable: 0, timeRatio: { n: 0 } });
});

it("gives no token ratio when the two runs used different runtimes, which may count differently", async () => {
  await complete("baseline");
  await complete("candidate");
  Object.assign(entries[1]!, { reviewer_runtime: "agy" });
  expect(report(cases()).comparison.pairs[0]!.performance).toMatchObject({ comparable: true, sameRuntimes: false, tokenRatio: null, timeRatio: 1 });
});

it.each([
  ["the candidate failed its independent check", ["pass", "fail"], () => true],
  ["the independent check is missing", ["pass", undefined], () => true],
  ["the gate refused the candidate", ["pass", "pass"], (run: string) => run === "baseline"],
] as const)("gives no ratio when %s, but keeps the run's cost in its arm", async (_name, truth, gate) => {
  await complete("baseline", { scale: 10 });
  await complete("candidate");
  const r = report(cases([...truth]), gate);
  expect(r.comparison.n).toBe(1);
  expect(r.comparison.pairs[0]!.performance).toMatchObject({ equalQuality: false, tokenRatio: null, timeRatio: null, tokens: [20_000, 2000] });
  expect(r.comparison.performance).toMatchObject({ equalQuality: 0, tokenRatio: { n: 0, median: null } });
  expect(r.comparison.arms.candidate).toMatchObject({ runs: 1, accepted: 0, tokens: { n: 1, unknown: 0, median: 2000 } });
});

it("gives no ratio for an unknown total and says how many are unknown", async () => {
  await complete("baseline");
  seed("candidate");
  const r = report(cases());
  expect(r.comparison.pairs[0]!.performance).toMatchObject({ equalQuality: true, tokens: [2000, null], tokenRatio: null, timeRatio: 1 });
  expect(r.comparison.arms.candidate.tokens).toMatchObject({ n: 0, unknown: 1, median: null });
});

it("does not pair a cold start with a warm one", async () => {
  await complete("baseline");
  await complete("candidate");
  expect(report(cases(undefined, [{ conditions: "cold" }, { conditions: "warm" }])).comparison.n).toBe(0);
  expect(report(cases(undefined, [{ conditions: "cold" }, {}])).comparison.n).toBe(0);
});

it("keeps a run whose recorded start or model contradicts its label out of the arm", async () => {
  await complete("baseline");
  const { comparison } = report([{ ...cases()[0]!, start: head }]);
  expect(comparison).toMatchObject({ unmatched: ["baseline"], arms: { baseline: { runs: 0 } } });
});

it("reports a baseline arm on its own before any candidate exists", async () => {
  await complete("baseline");
  const { comparison } = report(cases().slice(0, 1));
  expect(comparison).toMatchObject({ n: 0, performance: { equalQuality: 0, tokenRatio: { n: 0, median: null } } });
  expect(comparison.arms).toMatchObject({ baseline: { runs: 1, accepted: 1, tokens: { median: 2000 }, activeMs: { median: 120_000 } }, candidate: { runs: 0 } });
});
