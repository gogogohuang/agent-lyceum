import { traceDelivery } from "../src/eval-trace.js";
import { evaluateReviewGate } from "../src/delivery-gate.js";
import { submitReview } from "../src/review-submit.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as configuration from "../src/config.js";
import { digestOf } from "../src/review-evidence.js";
import { vi, afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadEvalRuns } from "../src/eval-metrics.js";
import { buildTaskReport, formatTasks, loadTaskLedger } from "../src/eval-tasks.js";
import { SOLO_REVIEW_PENDING } from "../src/review-gate.js";
import { collectRequirements, inputDigest } from "../src/review-input.js";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { type LedgerEntry } from "../src/review-ledger.js";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { git, initGitRepo } from "./helpers.js";
import { evidenceReply, makeReviewFixture, type ReviewFixture } from "./review-fixture.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-et-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const at = (h: number) => `2026-01-01T${String(h).padStart(2, "0")}:00:00.000Z`;

const wake = (round: number, over: Record<string, unknown> = {}) => ({
  round,
  agent: "dev",
  at: at(1),
  duration_ms: 5,
  ok: true,
  handling: [],
  runtime: "claude-code",
  model: "m1",
  ...over,
});

function mkRun(id: string, state: Record<string, unknown> = {}, rows: string[] = []): void {
  const runDir = path.join(dir, id);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "state.json"),
    JSON.stringify({ run_id: id, started_at: at(1), ended_at: at(2), end_reason: "done", outcome: "completed", wakes: [wake(1)], ...state }),
  );
  if (rows.length) fs.writeFileSync(path.join(runDir, WAKE_METRICS_FILE), rows.join(""));
}

const row = (runId: string, round: number, over: Partial<Parameters<typeof buildWakeMetricRow>[0]> = {}) =>
  `${JSON.stringify(buildWakeMetricRow({ runId, round, agentId: "dev", reason: "init", attempt: 0, ok: true, ...over }))}\n`;

/** A delivery `dev` wrote and `rev`, on another runtime, gave a verdict on. */
const reviewed = (verdict: string, over: Record<string, unknown> = {}) => ({
  implementers: [{ agent: "dev", at: at(1) }],
  wakes: [wake(1), wake(2, { agent: "rev", runtime: "codex", model: "c1" })],
  reviews: [{ reviewer: "rev", verdict, subject: "x", at: at(2) }],
  ...over,
});

const logs = (id: string, ...events: string[]) =>
  fs.writeFileSync(path.join(dir, id, "log.jsonl"), events.map((event) => `${JSON.stringify({ ts: at(1), event })}\n`).join(""));

const report = (opts: { window?: number; run?: string } = {}) => {
  const loaded = loadEvalRuns(dir, "lead");
  return buildTaskReport({ runs: loaded.runs, skipped: loaded.skipped, inFlight: loaded.inFlight, ...opts });
};
const task = (id: string) => report().tasks.find((t) => t.id === id)!;

describe("eval tasks: tokens", () => {
  it("joins metrics and state by round, keeps runtimes apart and counts coverage", () => {
    mkRun(
      "a",
      { wakes: [wake(1, { output_tokens: 7 }), wake(2, { output_tokens: 3 }), wake(3, { runtime: "codex", model: "c1" })] },
      [
        row("a", 1, { runtime: "claude-code", inputTokens: 100, outputTokens: 7, cacheReadTokens: 50 }),
        row("a", 3, { runtime: "codex", inputTokens: 10, cacheReadTokens: 4 }),
      ],
    );
    const t = task("a");
    expect(t.tokens["claude-code"]).toEqual({
      attempts: 2,
      inputTokens: { total: 100, n: 1 },
      outputTokens: { total: 10, n: 2 },
      cacheReadTokens: { total: 50, n: 1 },
      cacheWriteTokens: { total: null, n: 0 },
    });
    expect(t.tokens.codex).toMatchObject({ attempts: 1, inputTokens: { total: 10, n: 1 }, outputTokens: { total: null, n: 0 } });
    expect(t.runtimes).toEqual(["claude-code/m1", "codex/c1"]);
  });
});

describe("eval tasks: attempts and reliability", () => {
  it("counts failures, interruptions, reopens and what was sent back", () => {
    mkRun("a", {
      solo_agent: "dev",
      reopened: [{ at: at(1) }],
      wakes: [wake(1, { ok: false, error: "interrupted" }), wake(2)],
      verify: [
        { at: at(1), passed: false, source: "s1", commands: [] },
        { at: at(2), passed: true, source: "s2", commands: [] },
      ],
      done_rejections: 1,
    });
    logs("a", "wake", "done-rejected", "verify-rejected", "verify-failed");
    expect(task("a")).toMatchObject({
      mode: "solo",
      attempts: 2,
      failedAttempts: 1,
      interrupted: 1,
      reopens: 1,
      verifyFailures: 1,
      sentBack: 2,
      doneRejections: 1,
      verification: "pass",
      elapsedMs: 3_600_000,
      elapsedIncludesIdle: true,
    });
  });

  it("counts a switch of model as a fallback and only a repeat of the same one as a retry", () => {
    const backup = { runtime: "codex", model: "c1", fallback_from: "claude-code/m1" };
    mkRun("a", { wakes: [wake(1, { ok: false }), wake(2, { ...backup, ok: false }), wake(3, backup)] }, [
      row("a", 1, { ok: false }),
      row("a", 2, { attempt: 1, reason: "fallback", ok: false }),
      row("a", 3, { attempt: 2, reason: "fallback" }),
    ]);
    expect(task("a")).toMatchObject({ fallbacks: 1, retries: { count: 1, rows: 3 } });
  });

  it("counts a later wake that starts on the backup as another switch", () => {
    const backup = { runtime: "codex", model: "c1", fallback_from: "claude-code/m1" };
    mkRun("a", { wakes: [wake(1, backup), wake(2, backup)] }, [row("a", 1, { reason: "fallback" }), row("a", 2, { reason: "fallback" })]);
    expect(task("a")).toMatchObject({ fallbacks: 2, retries: { count: 0, rows: 2 } });
  });

  it("leaves metrics rows of rounds the run never recorded out of every number", () => {
    mkRun("a", { wakes: [wake(1)] }, [row("a", 1, { inputTokens: 5 }), row("a", 9, { attempt: 1, inputTokens: 900 })]);
    expect(task("a").retries).toEqual({ count: 0, rows: 1 });
    expect(task("a").tokens["claude-code"]!.inputTokens).toEqual({ total: 5, n: 1 });
    expect(report().diagnostics.orphanRows).toBe(1);
  });

  it("names the runtime from the metrics row when the wake record has none", () => {
    mkRun("a", { wakes: [wake(1, { runtime: undefined, model: undefined })] }, [row("a", 1, { runtime: "codex" })]);
    expect(task("a").runtimes).toEqual(["codex"]);
    expect(Object.keys(task("a").tokens)).toEqual(["codex"]);
  });

  it("counts the wake a killed run never recorded, before any resume", () => {
    mkRun("a", { ended_at: undefined, end_reason: undefined, outcome: undefined, pid: 0, wakes: [], active: { dev: { round: 1, since: at(1), handling: [] } } });
    expect(task("a")).toMatchObject({ attempts: 1, interrupted: 1, failedAttempts: 1 });
  });

  it("lists a run that was interrupted and then finished", () => {
    mkRun("a", { wakes: [wake(1, { ok: false, error: "interrupted" }), wake(2)] });
    expect(report().summary.look.failedOrInterrupted).toEqual(["a"]);
  });

  it("counts a verdict only when the reviewer ran on another runtime than every implementer", () => {
    mkRun("good", reviewed("pass"));
    mkRun("same", reviewed("pass", { wakes: [wake(1), wake(2, { agent: "rev" })] }));
    mkRun("noauthor", reviewed("pass", { implementers: [] }));
    mkRun("noruntime", reviewed("pass", { wakes: [wake(1), wake(2, { agent: "rev", runtime: undefined })] }));
    mkRun("cancelled", reviewed("pass", { outcome: "cancelled", end_reason: "cancelled" }));
    mkRun("samefail", reviewed("changes_requested", { wakes: [wake(1), wake(2, { agent: "rev" })] }));
    expect(["good", "same", "noauthor", "noruntime", "cancelled", "samefail"].map((id) => task(id).review)).toEqual([
      "pass", "unknown", "unknown", "unknown", "unknown", "unknown",
    ]);
    expect(report().summary.reviewPass).toEqual({ passed: 1, determined: 1, total: 6 });
  });

  it("reads an old run with almost nothing as unknown, never as a success", () => {
    mkRun("a", { ended_at: undefined, end_reason: undefined, outcome: undefined, wakes: undefined, pid: 0 });
    expect(task("a")).toMatchObject({
      mode: "team",
      outcome: "unknown",
      endReason: "interrupted",
      elapsedMs: null,
      attempts: 0,
      retries: { count: null, rows: 0 },
      sentBack: null,
      verification: "unknown",
      review: "unknown",
      tokens: {},
    });
  });

  it("marks a run the review gate left waiting as pending", () => {
    mkRun("a", { outcome: "partial", outcome_note: SOLO_REVIEW_PENDING });
    expect(task("a").review).toBe("pending");
  });

  it("does not let a pass hide the pending review the gate recorded", () => {
    mkRun("a", {
      outcome: "partial",
      outcome_note: SOLO_REVIEW_PENDING,
      reviews: [{ reviewer: "rev", verdict: "pass", subject: "x", at: at(1) }],
    });
    expect(task("a").review).toBe("pending");
    expect(report().summary.reviewPass).toEqual({ passed: 0, determined: 0, total: 1 });
  });

  it("counts only verdicts for the run's pinned review head", () => {
    const review_target = { base: "a".repeat(40), head: "b".repeat(40) };
    const head = (h?: string) => reviewed("pass", { review_target, reviews: [{ reviewer: "rev", verdict: "pass", subject: "x", at: at(2), ...(h ? { head: h } : {}) }] });
    mkRun("other", head("c".repeat(40)));
    mkRun("none", head());
    mkRun("same", head(review_target.head));
    expect(["other", "none", "same"].map((id) => task(id).review)).toEqual(["unknown", "unknown", "pass"]);
  });

  it("ignores verdicts and verify results from before the last reopen", () => {
    mkRun("a", {
      reopened: [{ at: at(5) }],
      reviews: [{ reviewer: "rev", verdict: "pass", subject: "x", at: at(1) }],
      verify: [{ at: at(1), passed: true, source: "s", commands: [] }],
    });
    expect(task("a")).toMatchObject({ review: "unknown", verification: "unknown" });
  });
});

describe("eval tasks: denominator and summary", () => {
  const reviewState = {
    readonly_epochs: 1,
    review_target: { base: "a".repeat(40), head: "b".repeat(40) },
    wakes: [wake(1, { read_only: true, workspace_check: "clean", output_tokens: 9 })],
    reviews: [{ reviewer: "dev", verdict: "pass", head: "b".repeat(40), subject: "x", at: at(2) }],
  };

  it("keeps review runs (unlinked) and tidy runs out of the task list", () => {
    mkRun("a");
    mkRun("b", reviewState);
    mkRun("c", { tidy: true });
    const r = report();
    expect(r.tasks.map((t) => t.id)).toEqual(["a"]);
    expect(r.reviewRuns.map((t) => [t.id, t.link])).toEqual([["b", "unlinked"]]);
    expect(r.tidyRuns).toBe(1);
    expect(r.summary.review.unknown).toBe(1);
    expect(r.summary.tokens).toMatchObject({ "claude-code": { outputTokens: { total: null } } });
    expect(r.summary.reviewRunTokens["claude-code"]!.outputTokens).toEqual({ total: 9, n: 1 });
  });

  it("REQ3 counts a review with unknown interrupted writes as a task", () => {
    mkRun("b", { ...reviewState, solo_agent: "dev", wakes: [wake(1, { ok: false, error: "interrupted" }), wake(2, { read_only: true })] });
    const r = report();
    expect(r.tasks.map(t => t.id)).toEqual(["b"]);
    expect(r.reviewRuns).toEqual([]);
  });

  it("keeps a solo implementation run that was later reopened for a review", () => {
    mkRun("a", { review_target: reviewState.review_target, solo_agent: "dev", wakes: [wake(1), wake(2, { read_only: true })] });
    expect(report().tasks.map((t) => t.id)).toEqual(["a"]);
  });

  it("keeps an implementation run that also has a review target", () => {
    mkRun("a", { review_target: reviewState.review_target });
    expect(report().tasks.map((t) => t.id)).toEqual(["a"]);
  });

  it("rates success only over determined results and lists the runs to look at", () => {
    mkRun("a", reviewed("pass"));
    mkRun("b", { outcome: "failed", end_reason: "agent_failed", verify: [{ at: at(2), passed: false, source: "s", commands: [] }] });
    logs("b", "verify-failed");
    mkRun("c", reviewed("changes_requested"));
    logs("c", "wake");
    const s = report().summary;
    expect(s.tasks).toBe(3);
    expect(s.outcomes).toMatchObject({ completed: 2, failed: 1 });
    expect(s.reviewPass).toEqual({ passed: 1, determined: 2, total: 3 });
    expect(s.verificationPass).toEqual({ passed: 0, determined: 1, total: 3 });
    expect(s.look.mostReturned).toEqual(["c"]);
    expect(s.look.failedOrInterrupted).toEqual(["b"]);
  });

  it("ranks output tokens within each runtime, with how many attempts reported them", () => {
    mkRun("mixed", { wakes: [wake(1, { output_tokens: 70 }), wake(2, { runtime: "codex", output_tokens: 60 })] });
    mkRun("claude", { wakes: [wake(1, { output_tokens: 100 }), wake(2)] });
    expect(report().summary.look.highestOutput).toEqual({
      "claude-code": [
        { id: "claude", output: 100, n: 1, attempts: 2 },
        { id: "mixed", output: 70, n: 1, attempts: 1 },
      ],
      codex: [{ id: "mixed", output: 60, n: 1, attempts: 1 }],
    });
    expect(formatTasks(report())).toContain("claude 100 (1/2)");
  });

  it("selects the most recent tasks by window, or one run by id", () => {
    mkRun("a", { started_at: at(1) });
    mkRun("b", { started_at: at(3) });
    mkRun("old-review", { ...reviewState, started_at: at(2) });
    mkRun("new-review", { ...reviewState, started_at: at(4) });
    const r = report({ window: 1 });
    expect(r.tasks.map((t) => t.id)).toEqual(["b"]);
    expect(r.reviewRuns.map((t) => t.id)).toEqual(["new-review"]);
    expect(r.period).toEqual({ from: at(3), to: at(4) });
    expect(report({ run: "a" }).tasks.map((t) => t.id)).toEqual(["a"]);
    expect(() => report({ run: "zzz" })).toThrow(/zzz/);
  });

  it("formats run ids, n/a and the missing links", () => {
    mkRun("a");
    mkRun("b", reviewState);
    const out = formatTasks(report());
    expect(out).toContain("a");
    expect(out).toContain("n/a");
    expect(out).toContain("unlinked");
    expect(formatTasks(buildTaskReport({ runs: [], skipped: 2, inFlight: 0 }))).toContain("無資料");
  });
});

describe("eval tasks: review ledger", () => {
  const base = "a".repeat(40);
  let repo: string;
  let repoRoot: string;
  let head: string;
  let n = 0;
  beforeEach(() => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-et-repo-"));
    repo = path.join(repoRoot, "repo");
    fs.mkdirSync(repo);
    initGitRepo(repo);
    head = git(repo, "rev-parse", "HEAD");
  });
  afterEach(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  /** A completed run with a committed delivery and its task file. */
  const mkDelivered = (id: string, state: Record<string, unknown> = {}) => {
    mkRun(id, { result_branch: { branch: "agent-lyceum/x", base, head, files: 1 }, ...state });
    fs.writeFileSync(path.join(dir, id, "task.md"), `task ${id}\n`);
  };
  const digestOf = (id: string) => inputDigest(collectRequirements(path.join(dir, id), repo, head).parts);
  const entry = (impl_run_id: string, over: Partial<LedgerEntry> = {}): LedgerEntry => ({
    v: 1,
    impl_run_id,
    review_id: `r${++n}`,
    base,
    head,
    input_digest: digestOf(impl_run_id),
    verify_head: null,
    impl_runtime: "claude-code",
    reviewer_runtime: "codex",
    reviewer_model: null,
    verdict: "pass",
    attempt_no: 1,
    at: at(3),
    ...over,
  });
  const withLedger = (entries: LedgerEntry[], corrupt = false) => {
    const loaded = loadEvalRuns(dir, "lead");
    return buildTaskReport({ runs: loaded.runs, skipped: 0, inFlight: 0, repoDir: repo, ledger: { entries, corrupt } });
  };
  const reviewOf = (r: ReturnType<typeof withLedger>) => Object.fromEntries(r.tasks.map((t) => [t.id, t.review]));

  it("takes a pass of the delivered revision on a completed run", () => {
    mkDelivered("a");
    const r = withLedger([entry("a")]);
    expect(r.tasks[0]).toMatchObject({ review: "pass", changesRequested: 0 });
    expect(r.summary.reviewPass).toEqual({ passed: 1, determined: 1, total: 1 });
  });

  it("reads a ledger that mixes v1 and v2 lines like one with v1 only (spec 36 D-12)", () => {
    mkDelivered("a");
    mkDelivered("b");
    const v1 = [entry("a"), entry("b", { verdict: "changes_requested" })];
    const file = path.join(repoRoot, "mixed-ledger.jsonl");
    const v2b = { ...v1[1], v: 2, findings: { blocking: 1, nit: 0, in_scope: 1, out_of_scope: 0 }, reply_sha256: "d".repeat(64) };
    fs.writeFileSync(file, `${JSON.stringify(v1[0])}\n${JSON.stringify(v2b)}\n`);
    const loaded = loadTaskLedger(file);
    expect(loaded.corrupt).toBe(false);
    const runs = loadEvalRuns(dir, "lead").runs;
    const same = buildTaskReport({ runs, skipped: 0, inFlight: 0, repoDir: repo, ledger: { entries: v1, corrupt: false } });
    const mixed = buildTaskReport({ runs, skipped: 0, inFlight: 0, repoDir: repo, ledger: loaded });
    expect(reviewOf(mixed)).toEqual(reviewOf(same));
    expect(mixed.tasks.map((t) => t.review)).not.toContain("unknown");
  });

  it("takes a ledger verdict whatever the run's outcome, and leaves the outcome as recorded", () => {
    mkDelivered("waiting", { outcome: "partial", outcome_note: SOLO_REVIEW_PENDING });
    mkDelivered("returned", { outcome: "partial", outcome_note: SOLO_REVIEW_PENDING });
    const r = withLedger([entry("waiting"), entry("returned", { verdict: "changes_requested" })]);
    expect(reviewOf(r)).toEqual({ waiting: "pass", returned: "changes_requested" });
    expect(r.tasks.map((t) => t.outcome)).toEqual(["partial", "partial"]);
    expect(r.summary.reviewPass).toEqual({ passed: 1, determined: 2, total: 2 });
  });

  it("reports the delivery gate's own answer beside the verdict, only for tasks the ledger reviewed", () => {
    mkDelivered("ok", { outcome: "partial" });
    mkDelivered("moved", { outcome: "partial" });
    mkDelivered("broken", { outcome: "partial" });
    mkRun("unreviewed");
    const entries = [entry("ok"), entry("moved"), entry("broken")];
    const loaded = loadEvalRuns(dir, "lead");
    const asked: string[] = [];
    const r = buildTaskReport({
      runs: loaded.runs,
      skipped: 0,
      inFlight: 0,
      repoDir: repo,
      ledger: { entries, corrupt: false },
      gate: (id) => {
        asked.push(id);
        if (id === "broken") throw new Error("boom");
        return id === "ok" ? { ok: true, entry: entries[0]! } : { ok: false, reason: "head-moved", detail: "x" };
      },
    });
    expect(Object.fromEntries(r.tasks.map((t) => [t.id, [t.review, t.gate, t.gateReason]]))).toEqual({
      ok: ["pass", "passed", undefined],
      moved: ["pass", "rejected", "head-moved"],
      broken: ["pass", "unknown", undefined],
      unreviewed: ["unknown", "n/a", undefined],
    });
    expect(asked.sort()).toEqual(["broken", "moved", "ok"]);
    expect(r.summary.gate).toEqual({ passed: 1, rejected: 1, unknown: 1, "n/a": 1 });
    expect(formatTasks(r)).toContain("gate=rejected(head-moved)");
  });

  it("keeps prior changes_requested separate from an unreviewed fix and interrupted reopen", () => {
    mkDelivered("fixed", { solo_agent: "dev" });
    mkDelivered("interrupted", { solo_agent: "dev", result_branch: undefined, end_reason: undefined,
      ended_at: undefined, outcome: undefined, pid: 0,
      reopened: [{ at: at(4) }] });
    const previous = { head: "f".repeat(40), verdict: "changes_requested" as const };
    const ledger = { corrupt: false, entries: [
      entry("fixed", previous), entry("interrupted", previous),
      entry("interrupted", { ...previous, head: "e".repeat(40), attempt_no: 2 }),
    ] };
    const report = buildTaskReport({ ...loadEvalRuns(dir, "lead"), repoDir: repo, ledger,
      gate: id => evaluateReviewGate({ ledger, verifyRequired: true, crossRuntimeRequired: true,
        run: id === "fixed" ? { id, base, head, branchTip: head } : { id } }) });
    const unknown = { verification: "unknown", review: "unknown", pipeline: "unknown", checks: null };
    expect(report.tasks.find(t => t.id === "fixed")).toMatchObject({
      changesRequested: 1, historical: unknown, gate: "rejected", gateReason: "wrong-version",
    });
    expect(report.tasks.find(t => t.id === "interrupted")).toMatchObject({
      endReason: "interrupted", changesRequested: 2, historical: unknown, gate: "rejected", gateReason: "not-committed",
    });
  });

  it("distinguishes legacy zero-round exhaustion from verification and the current gate", () => {
    mkDelivered("a", { solo_agent: "dev", review: "exhausted", needs_human_review: true, verify: [{ at: at(2), passed: true }] });
    const events = [{ event: "stage-end", stage: "pipeline", rounds: 2 }, { event: "reopen" },
      { event: "stage-end", stage: "pipeline", review: "exhausted", rounds: 0 }];
    fs.writeFileSync(path.join(dir, "a", "log.jsonl"), events.map(e => JSON.stringify(e)).join("\n"));
    const entries = ["c", "d"].map(c => entry("a", { head: c.repeat(40), verdict: "changes_requested" }));
    const report = buildTaskReport({
      runs: loadEvalRuns(dir, "lead").runs, skipped: 0, inFlight: 0, repoDir: repo, ledger: { entries, corrupt: false },
      gate: () => ({ ok: false, reason: "wrong-version", detail: "other heads" }),
    });
    expect(report.tasks[0]).toMatchObject({
      outcome: "completed", verification: "pass", review: "unknown", gate: "rejected", gateReason: "wrong-version",
      pipeline: { rounds: 0, stopReason: "exhausted", currentHead: "unreviewed", changesRequested: 2, needsHumanReview: true, budgetScope: "legacy-run" },
    });
    expect(formatTasks(report)).toContain("rounds=0 stop=exhausted human=true head=unreviewed");
  });

  it("lets the latest entry decide and counts every changes_requested as sent back", () => {
    mkDelivered("a");
    logs("a", "wake");
    const old = entry("a", { head: "c".repeat(40), verdict: "changes_requested" });
    const r = withLedger([old, entry("a", { verdict: "changes_requested" }), entry("a")]);
    expect(r.tasks[0]).toMatchObject({ review: "pass", changesRequested: 2, sentBack: 2 });
  });

  it("does not count another head, a pinned other head, a reopen since, or requirements the review never saw", () => {
    mkDelivered("oldhead");
    mkDelivered("pinned", { review_target: { base, head: "c".repeat(40) } });
    mkDelivered("reopened", { reopened: [{ at: at(5) }] });
    mkDelivered("followup");
    mkDelivered("notask");
    const entries = [entry("oldhead", { head: "c".repeat(40) }), entry("pinned"), entry("reopened"), entry("followup"), entry("notask")];
    // Sent in after the review started: the verdict is written later, on the same commit.
    fs.mkdirSync(path.join(dir, "followup", "followups"));
    fs.writeFileSync(path.join(dir, "followup", "followups", "1.md"), "also do this\n");
    fs.rmSync(path.join(dir, "notask", "task.md"));
    expect(reviewOf(withLedger(entries))).toEqual({ oldhead: "unknown", pinned: "unknown", reopened: "unknown", followup: "unknown", notask: "unknown" });
  });

  it("quarantines contradictory review IDs in either order without bypassing the gate", () => {
    mkDelivered("a");
    const first = entry("a", { v: 2, verdict: "changes_requested" });
    const conflicting = { ...first, verdict: "pass" as const };
    for (const entries of [[first, conflicting], [conflicting, first]]) {
      const r = buildTaskReport({ ...loadEvalRuns(dir, "lead"), ledger: { entries, corrupt: false },
        gate: () => ({ok:false, reason:"replayed", detail:"duplicate", checks:{passed:1,failed:0,required:1}}) });
      expect(r.tasks[0]).toMatchObject({ gate:"rejected", gateReason:"replayed", review:"unknown", delivery:{first:"unknown",checks:null} });
      expect(r.summary.delivery).toMatchObject({firstPass:{total:0},correction:{total:0}});
    }
    expect(withLedger([first,first]).summary.delivery.correction.total).toBe(1);
  });

  it("excludes a reviewer who actually wrote code even when the ledger claims independence", () => {
    mkDelivered("a");
    const r = withLedger([entry("a", {v:2, reviewer_runtime:"claude-code",impl_runtime:"codex"})]);
    expect(r.summary.delivery.firstPass.total).toBe(0);
  });

  it("takes the runtimes the run really ran on over the ledger's record of them", () => {
    mkDelivered("switched");
    fs.writeFileSync(path.join(dir, "switched", WAKE_METRICS_FILE), row("switched", 1, { runtime: "codex" }));
    mkDelivered("unrecorded", { wakes: [wake(1, { runtime: undefined })] });
    mkDelivered("same");
    mkDelivered("noimpl");
    const r = withLedger([entry("switched"), entry("unrecorded"), entry("same", { reviewer_runtime: "claude-code" }), entry("noimpl", { impl_runtime: "" })]);
    expect(reviewOf(r)).toEqual({ switched: "unknown", unrecorded: "unknown", same: "unknown", noimpl: "unknown" });
  });

  it("keeps review tokens by reviewer runtime, apart from the task's own, once per review_id, marked partial", () => {
    mkDelivered("a", { wakes: [wake(1, { output_tokens: 5 })] });
    mkRun("b");
    const one = entry("a", { usage: { inputTokens: 10, outputTokens: 4 } });
    const r = withLedger([one, one, entry("a"), { ...one, review_id: "x", impl_run_id: "nowhere", usage: { outputTokens: 99 } }]);
    const a = r.tasks.find((t) => t.id === "a")!;
    expect(a.reviewTokens.codex).toMatchObject({ attempts: 2, inputTokens: { total: 10, n: 1 }, outputTokens: { total: 4, n: 1 } });
    expect(a.tokens["claude-code"]!.outputTokens).toEqual({ total: 5, n: 1 });
    expect(a.reviewCost).toBe("partial");
    expect(r.tasks.find((t) => t.id === "b")!.reviewCost).toBeUndefined();
    expect(r.summary.ledgerReviewTokens.codex!.outputTokens).toEqual({ total: 4, n: 1 });
    expect(formatTasks(r)).toContain("review tokens (partial) tokens[codex]  input=10 (1/2)  output=4 (1/2)");
  });

  it("ranks a task by its own and its reviews' output per runtime, with the coverage of both", () => {
    mkDelivered("small", { wakes: [wake(1, { runtime: "codex", output_tokens: 1000 })] });
    mkDelivered("reviewed", { wakes: [wake(1, { runtime: "codex", output_tokens: 10 })] });
    const r = withLedger([entry("reviewed", { usage: { outputTokens: 100_000 } }), entry("reviewed")]);
    expect(r.summary.look.highestOutput.codex).toEqual([
      { id: "reviewed", output: 100_010, n: 2, attempts: 3 },
      { id: "small", output: 1000, n: 1, attempts: 1 },
    ]);
  });

  it("reads every review as unknown when the ledger has a bad line, and says so", () => {
    mkRun("a", reviewed("pass"));
    const r = withLedger([], true);
    expect(r.tasks[0]!.review).toBe("unknown");
    expect(r.diagnostics.ledgerCorrupt).toBe(1);
  });

  it("keeps the report when the ledger cannot be read, with every review unknown and the error named", () => {
    mkRun("a", reviewed("pass"));
    const file = path.join(repoRoot, "ledger-is-a-folder");
    fs.mkdirSync(file);
    const loaded = loadEvalRuns(dir, "lead");
    const r = buildTaskReport({ runs: loaded.runs, skipped: 0, inFlight: 0, ledger: loadTaskLedger(file) });
    expect(r.tasks[0]).toMatchObject({ review: "unknown", outcome: "completed" });
    expect(r.ledgerError).toBe("EISDIR");
    expect(formatTasks(r)).toContain("EISDIR");
  });
});

describe("eval tasks: with #189's own delivery gate", () => {
  let fx: ReviewFixture;
  afterEach(() => fx.env.cleanup());

  it("replays the round 10 receipt after only the baseline approval changes", async () => {
    fx = makeReviewFixture({ task: "Change and test\n## Acceptance\n" +
      Array.from({ length: 28 }, (_, i) => "criterion " + i).join("\n") });
    const input = { home: fx.env.home, project: "demo", implRunId: fx.runId };
    const project = fx.env.project();
    const commands = (approvalDigest: string) => ["typecheck", "lint", "test"].map(name =>
      ({ name, run: "npm run " + name, timeout_sec: 600, approvalDigest }));
    const approved = commands("1dbfe9cd");
    project.verify!.commands = approved;
    const config = vi.spyOn(configuration, "resolveProject").mockReturnValue(project);
    try {
      fx.setState(s => {
        s.deliveries = [digestOf("delivery")];
        s.wakes[0]!.round = 10;
        const last = s.verify![0]!;
        last.commands_digest = digestOf(approved);
        last.commands = approved.map(c => ({ ...last.commands[0]!, name: c.name, command_digest: digestOf(c) }));
      });
      expect(await submitReview({ ...input, reviewer: "fe-member", invoker: async i => evidenceReply(i.userPrompt) }))
        .toMatchObject({ ok: true });
      fx.setState(s => { s.review = "pass"; });
      const inspect = () => buildTaskReport({ ...loadEvalRuns(path.dirname(fx.runDir), "lead"),
        repoDir: fx.env.repo, ledger: loadTaskLedger(fx.ledger), gate: () => gateWithFacts(collectFacts(input)) });
      expect(inspect().tasks[0]?.gate).toBe("passed");
      const trace = () => traceDelivery(project, fx.runId);
      expect(trace()).toMatchObject({ status: "passed", differences: { commandsIncludingApproval: "same" } });
      project.verify!.commands = commands("10b2259d");
      const detail = "Missing, failed or changed verify commands";
      const report = inspect();
      expect(report.tasks[0]).toMatchObject({
        historical: { verification: "pass", review: "pass", pipeline: "pass", checks: { passed: 29, required: 29 } },
        gate: "rejected", gateReason: "invalid-evidence", gateDetail: detail, delivery: { fixed: false, checks: null },
      });
      expect(report.summary).toMatchObject({
        historical: { verification: { pass: 1 }, review: { pass: 1 }, pipeline: { pass: 1 } },
        gateRejections: [{ reason: "invalid-evidence", detail, count: 1 }], gate: { rejected: 1 },
      });
      expect(formatTasks(report)).toContain("historical verification=pass review=pass pipeline=pass checks=29/29");
      expect(formatTasks(report)).toContain(detail);
      const files = () => [path.join(fx.runDir, "state.json"), fx.ledger].map(file => fs.readFileSync(file, "utf8"));
      const before = files();
      const result = trace();
      expect(result).toMatchObject({
        historical: { verification: "pass", review: "pass" },
        verification: { commands: digestOf(approved), index: 1 },
        review: { verifyIndex: 1 },
        gate: { status: "rejected", reason: "invalid-evidence", commands: digestOf(project.verify!.commands) },
        differences: { commandsIncludingApproval: "different", approvalOnly: "unknown", branchTip: "same" },
      });
      expect(JSON.stringify(result)).not.toMatch(/npm run|10b2259d|1dbfe9cd|criterion/);
      expect(files()).toEqual(before);
      fx.setState(s => { s.reopened = [{ at: "2099-01-01T00:00:00Z" }]; });
      expect(trace()).toMatchObject({
        historical: { verification: "unknown", review: "unknown" },
        gaps: expect.arrayContaining(["verification predates reopen", "review predates reopen"]),
      });
      fx.setState(s => { delete s.reopened; });
      fs.writeFileSync(path.join(fx.runDir, "review-attempt"), "unrelated");
      expect(inspect().tasks[0]?.historical).toMatchObject({ review: "unknown", checks: null });
    } finally {
      config.mockRestore();
    }
  });

  it("shows a partial run that passed the external gate as partial, pass and passed, without rewriting it", async () => {
    fx = makeReviewFixture();
    const row1 = buildWakeMetricRow({ runId: fx.runId, round: 1, agentId: "lead", reason: "init", attempt: 0, ok: true, runtime: "claude-code" });
    fs.writeFileSync(path.join(fx.runDir, WAKE_METRICS_FILE), `${JSON.stringify(row1)}\n`);
    const facts = () => collectFacts({ home: fx.env.home, project: "demo", implRunId: fx.runId });
    expect(await submitReview({ home: fx.env.home, project: "demo", implRunId: fx.runId, reviewer: "fe-member",
      invoker: async i => evidenceReply(i.userPrompt) })).toMatchObject({ok:true});
    const state = fs.readFileSync(path.join(fx.runDir, "state.json"));
    const loaded = loadEvalRuns(path.dirname(fx.runDir), "lead");
    const r = buildTaskReport({ ...loaded, repoDir: fx.env.repo, ledger: loadTaskLedger(fx.ledger), gate: () => gateWithFacts(facts()) });
    expect(r.tasks[0]).toMatchObject({ outcome: "partial", review: "pass", gate: "passed" });
    expect(facts().checks).toMatchObject({ failed: 0, passed: expect.any(Number) });
    fs.writeFileSync(path.join(fx.runDir, "review-attempt"), "new-attempt");
    const stale = buildTaskReport({ ...loaded, repoDir: fx.env.repo, ledger: loadTaskLedger(fx.ledger), gate: () => gateWithFacts(facts()) });
    expect(stale.tasks[0]).toMatchObject({ outcome: "partial", review: "pass", gate: "rejected", gateReason: "invalid-evidence" });
    expect(fs.readFileSync(path.join(fx.runDir, "state.json"))).toEqual(state);
  });
});
