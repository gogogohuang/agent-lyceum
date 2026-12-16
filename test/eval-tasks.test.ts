import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadEvalRuns } from "../src/eval-metrics.js";
import { buildTaskReport, formatTasks } from "../src/eval-tasks.js";
import { SOLO_REVIEW_PENDING } from "../src/review-gate.js";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";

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
  it("counts failures, fallbacks, interruptions, retries, reopens and both kinds of return", () => {
    mkRun(
      "a",
      {
        solo_agent: "dev",
        reopened: [{ at: at(1) }],
        wakes: [wake(1, { ok: false, error: "interrupted" }), wake(2, { fallback_from: "codex/c1" })],
        verify: [
          { at: at(1), passed: false, source: "s1", commands: [] },
          { at: at(2), passed: true, source: "s2", commands: [] },
        ],
        reviews: [{ reviewer: "rev", verdict: "changes_requested", subject: "x", at: at(1) }],
        done_rejections: 1,
      },
      [row("a", 1, { ok: false }), row("a", 2, { attempt: 1, reason: "retry" })],
    );
    expect(task("a")).toMatchObject({
      mode: "solo",
      attempts: 2,
      failedAttempts: 1,
      fallbacks: 1,
      interrupted: 1,
      retries: { count: 1, rows: 2 },
      reopens: 1,
      verifyFailures: 1,
      changesRequested: 1,
      doneRejections: 1,
      verification: "pass",
      review: "changes_requested",
      elapsedMs: 3_600_000,
      elapsedIncludesIdle: true,
    });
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
    const review = (head?: string) => [{ reviewer: "rev", verdict: "pass", subject: "x", at: at(1), ...(head ? { head } : {}) }];
    mkRun("other", { review_target, reviews: review("c".repeat(40)) });
    mkRun("none", { review_target, reviews: review() });
    mkRun("same", { review_target, reviews: review(review_target.head) });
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
    review_target: { base: "a".repeat(40), head: "b".repeat(40) },
    wakes: [wake(1, { read_only: true, output_tokens: 9 })],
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

  it("keeps a resumed solo review run, with its interrupted wake, out of the tasks", () => {
    mkRun("b", { ...reviewState, solo_agent: "dev", wakes: [wake(1, { ok: false, error: "interrupted" }), wake(2, { read_only: true })] });
    const r = report();
    expect(r.tasks).toEqual([]);
    expect(r.reviewRuns.map((t) => t.id)).toEqual(["b"]);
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
    mkRun("a", { reviews: [{ reviewer: "r", verdict: "pass", subject: "x", at: at(2) }] });
    mkRun("b", { outcome: "failed", end_reason: "agent_failed" });
    mkRun("c", {
      reviews: [{ reviewer: "r", verdict: "changes_requested", subject: "x", at: at(2) }],
      wakes: [wake(1, { output_tokens: 500 })],
    });
    const s = report().summary;
    expect(s.tasks).toBe(3);
    expect(s.outcomes).toMatchObject({ completed: 2, failed: 1 });
    expect(s.reviewPass).toEqual({ passed: 1, determined: 2, total: 3 });
    expect(s.verificationPass).toEqual({ passed: 0, determined: 0, total: 3 });
    expect(s.look.highestOutput).toEqual(["c"]);
    expect(s.look.mostReturned).toEqual(["c"]);
    expect(s.look.failedOrInterrupted).toEqual(["b"]);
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
