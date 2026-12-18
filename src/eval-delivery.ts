import type { LedgerEntry } from "./review-ledger.js";
import type { RunState } from "./run-store.js";
import type { GateStatus, TaskRow } from "./eval-tasks.js";
import type { RecoveryEvent } from "./recovery.js";
import type { GateOutcomeReason } from "./review-facts.js";

import type { CheckCounts as Checks } from "./review-evidence.js";

// Project only linkage metadata. Prompts, filesystem paths and runtime replies stay private.
export function trace(events: RecoveryEvent[]) {
  const inputs = events
    .filter((e) => e.source === "input")
    .map((e) => ({
      round: e.round,
      attempt: e.attempt,
      head: e.head,
      resumed: typeof e.data.resumed === "boolean" ? e.data.resumed : null,
      fix: e.data.fix === true,
      fallback: e.data.fallback === true,
    }));
  const knowledge = events
    .filter((e) => ["decision", "error", "correction", "finding"].includes(e.source))
    .map((e) => ({ id: e.id, kind: e.source, round: e.round, attempt: e.attempt }));
  const reviewCalls = events
    .filter((e) => e.source === "review-input")
    .map((e) => {
      const end = e.attempt ? events.find((x) => x.source === "review-output" && x.attempt === e.attempt) : undefined;
      const ms = end ? Date.parse(end.at) - Date.parse(e.at) : NaN;
      return {
        round: e.round,
        attempt: e.attempt,
        head: e.head,
        durationMs: ms >= 0 ? ms : null,
        ok: typeof end?.data.ok === "boolean" ? end.data.ok : null,
        runtime: typeof e.data.runtime === "string" ? e.data.runtime : null,
      };
    });
  return { inputs, knowledge, reviewCalls };
}

export function delivery(
  state: RunState,
  entries: LedgerEntry[],
  trustworthy: boolean,
  gate: GateStatus,
  reason: GateOutcomeReason | undefined,
  approvedReview: string | undefined,
  checks: Checks | undefined,
  history: ReturnType<typeof trace>,
  resumes: number[],
  logAvailable = true,
) {
  const independent = (e: LedgerEntry, i: number) =>
    e.attempt_no === i + 1 &&
    e.v === 2 &&
    e.impl_runtime.trim() &&
    e.reviewer_runtime.trim() &&
    !e.impl_runtime
      .split(",")
      .map((s) => s.trim())
      .includes(e.reviewer_runtime.trim());
  const first = trustworthy && entries[0] && independent(entries[0], 0) ? entries[0] : undefined;
  const latest = entries.at(-1);
  const returned = first?.verdict === "changes_requested";
  const retry = returned && entries.length > 1;
  const fixed =
    retry &&
    entries.every(independent) &&
    latest?.verdict === "pass" &&
    latest.head !== first.head &&
    latest.head === state.result_branch?.head &&
    latest.review_id === approvedReview &&
    gate === "passed";
  const noRetry =
    !returned || retry
      ? null
      : (state.review_reason ?? state.review ?? (state.end_reason === "done" ? "unknown" : (state.end_reason ?? "unknown")));
  const attempts = entries.map((e) => ({
    reviewId: e.review_id,
    attempt: e.attempt_no,
    head: e.head,
    verdict: e.v === 2 ? e.verdict : "unknown",
    runtime: e.reviewer_runtime,
    version: e.v,
    calls: history.reviewCalls.filter((c) => c.attempt?.startsWith(e.review_id + "/")).map((c) => c.attempt),
  }));
  // A fresh implementation call is only recovery when it follows an explicit resume boundary.
  const freshRounds = resumes.filter((round) => history.inputs.some((i) => i.round === round + 1 && i.resumed === false));
  return {
    first: first?.verdict ?? "unknown",
    attempts,
    noRetry,
    fixed,
    rework: state.reopened?.filter((r) => r.review_fix).length ?? 0,
    head: state.result_branch?.head ?? null,
    base: state.base_sha ?? state.result_branch?.base ?? null,
    stale: !!reason && ["head-moved", "verify-stale", "stale-input", "wrong-version"].includes(reason),
    pipeline: state.review ?? "unknown",
    needsHuman: state.needs_human_review ?? null,
    checks: checks ?? null,
    resumes,
    logAvailable,
    freshRounds,
    ...history,
  };
}

export const fraction = (passed: number, total: number) => ({
  passed,
  total,
  rate: total ? passed / total : null,
  insufficient: total < 5,
});

export function deliverySummary(tasks: TaskRow[]) {
  const first = tasks.filter((t) => t.delivery.first !== "unknown");
  const returned = first.filter((t) => t.delivery.first === "changes_requested");
  const fresh = tasks.filter((t) => t.delivery.freshRounds.length);
  const checks = tasks.flatMap((t) => t.delivery.checks ?? []);
  const decided = tasks.filter((t) => t.gate === "passed" || t.gate === "rejected");
  const required = checks.reduce((n, c) => n + c.required, 0);
  const passed = checks.reduce((n, c) => n + c.passed, 0);
  const failed = checks.reduce((n, c) => n + c.failed, 0);
  return {
    firstPass: fraction(first.filter((t) => t.delivery.first === "pass").length, first.length),
    unknownFirst: tasks.length - first.length,
    correction: fraction(returned.filter((t) => t.delivery.fixed).length, returned.length),
    noRetry: returned.flatMap((t) => (t.delivery.noRetry ? [{ run: t.id, reason: t.delivery.noRetry }] : [])),
    deliverable: fraction(decided.filter((t) => t.gate === "passed").length, decided.length),
    unknownDelivery: tasks.length - decided.length,
    requiredAC: {
      ...fraction(passed, required),
      failed,
      unchecked: required - passed - failed,
      unknownTasks: tasks.length - checks.length,
    },
    reworkRounds: tasks.reduce((n, t) => n + t.delivery.rework, 0),
    freshRecovery: fraction(fresh.filter((t) => t.gate === "passed").length, fresh.length),
    unknownSession: tasks.filter(
      (t) =>
        !t.delivery.logAvailable || t.delivery.resumes.some((r) => !t.delivery.inputs.some((i) => i.round === r + 1 && i.resumed !== null)),
    ).length,
  };
}
