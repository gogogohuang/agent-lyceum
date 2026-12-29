import { createHash } from "node:crypto";
import type { LedgerEntry } from "./review-ledger.js";
import { callLockKey, resolveCallAgent } from "./call.js";
import path from "node:path";
import { readRegularFileNoFollow } from "./fs-util.js";
import type { RunState } from "./run-store.js";

export function reviewBinding(s: RunState) {
  return createHash("sha256").update(JSON.stringify([
    s.run_id, s.result_branch, s.deliveries?.at(-1), s.verify, s.verify_done,
  ])).digest("hex");
}

export function reviewerSettings(home: string, project: string, reviewer: string) {
  const agent = resolveCallAgent(home, reviewer, project);
  const persona = readRegularFileNoFollow(agent.agentMd);
  if (!persona) throw new Error("Missing reviewer persona");
  const digest = createHash("sha256").update(JSON.stringify(agent)).update(persona).digest("hex");
  return { digest, runtime: agent.runtime };
}

export function quotaReviewAction(s: RunState, dir: string, reviewer?: string, home?: string) {
  return reviewRecovery(s, dir, reviewer, home)?.action;
}

// Before structured contention records, only the exact lock refusal and the
// adjacent failed review stages identify a call that never started.
export const BUSY_DETAIL = "Reviewer is already being called. Wait for release before resuming.";
const legacyBusy = /^call-failed: The review could not be completed: ([\w.-]+) is already being called \(call \d{8}T\d{9}Z-[a-f0-9]{32}, pid [1-9]\d*\)\. Wait for it to finish\.\. Nothing was recorded; submit again\.$/;

export function matchesBusyHistory(s: RunState, entries: readonly LedgerEntry[]) {
  if (entries.length !== s.review_rounds) return false;
  const prior = entries[0];
  return !prior || (entries.length === 1 && prior.verdict === "changes_requested" &&
    prior.head !== s.result_branch?.head && prior.base === s.result_branch?.base);
}

type Stage = Record<string, unknown>;

function busyFailure(s: RunState, e: Stage, previous: () => Stage | undefined, reviewer?: string, home?: string) {
  const head = s.result_branch?.head;
  const used = s.review_rounds;
  if (!head || (used !== 0 && used !== 1) || e.rounds !== used || typeof e.reason !== "string") return;
  const legacy = e.reviewerBusy === undefined && legacyBusy.exec(e.reason);
  if (!legacy && (e.reviewerBusy !== true ||
    e.reason !== "call-failed: " + BUSY_DETAIL)) return;
  const end = previous();
  const start = previous();
  if (end?.event !== "stage-end" || end.stage !== "review" || end.ok !== false || end.head !== head ||
      end.detail !== e.reason || (end.round !== undefined && end.round !== used + 1) ||
      start?.event !== "stage-start" || start.stage !== "review" || start.head !== head || start.round !== used + 1) return;
  const settings = home && reviewer ? reviewerSettings(home, s.project, reviewer) : undefined;
  if (legacy && reviewer && home && legacy[1] !== callLockKey(home, reviewer, s.project)) return;
  // Old round two has no binding. Its prior ledger row pins the base,
  // while the stage pair pins the new head. Round one needs the binding.
  const unbound = !!legacy && used === 1 && e.binding === undefined && e.reviewer === undefined &&
    e.reviewerSettings === undefined && e.runtimeRetries === undefined;
  if (!unbound && (e.binding !== reviewBinding(s) || typeof e.reviewerSettings !== "string" ||
    (settings && settings.digest !== e.reviewerSettings) || (reviewer && reviewer !== e.reviewer))) return;
  const attempts = unbound ? 0 : e.runtimeRetries;
  if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 0 || attempts >= 2) return;
  return { cause: "busy", attempts, reviewerRuntime: settings?.runtime } as const;
}

export function reviewRecovery(s: RunState, dir: string, reviewer?: string, home?: string) {
  if (!s.solo_agent || s.end_reason !== "done" || s.outcome !== "completed" || s.workflow?.name === "investigate" ||
      s.review !== "skipped" || !s.needs_human_review) return;
  const rejected = s.review_reason === "call-failed" && (s.review_rounds === 0 || s.review_rounds === 1);
  const stale = s.review_reason === "invalid-evidence" && s.review_rounds === 1;
  if (!rejected && !stale) return;
  try {
    const log = readRegularFileNoFollow(path.join(dir, "log.jsonl"));
    if (!log) return;
    const tail = log.toString("utf8").trimEnd().split("\n");
    // Sandbox diagnostics can separate any two stages. Never skip an intervening stage.
    const previousStage = (): Record<string, unknown> | undefined => {
      while (tail.length) {
        const entry = JSON.parse(tail.pop()!);
        if (typeof entry.event !== "string") throw new Error("Invalid run log event");
        if (entry.event.startsWith("stage-")) return entry;
      }
    };
    const failure = (e: Record<string, unknown>, action: "retry" | "reconcile") => {
      if (e.event !== "stage-end" || e.stage !== "pipeline" || e.review !== "skipped" ||
          e.needs_human_review !== true || typeof e.reason !== "string") return;
      if (rejected && (e.reviewerBusy === true || legacyBusy.test(e.reason))) {
        const busy = busyFailure(s, e, previousStage, reviewer, home);
        return busy && { ...busy, action };
      }
      if (e.rounds !== 0 || (rejected && s.review_rounds !== 0)) return;
      const cause = /^call-failed: The review call failed: (?:claude|codex) failed \((rate_limit|auth), exit [1-9]\d*\)\. Nothing was recorded; submit again\.$/.exec(e.reason)?.[1];
      if (cause !== "auth" && cause !== "rate_limit") return;
      const attempts = e.runtimeRetries === undefined ? 0 : e.runtimeRetries;
      if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 0 || attempts >= 2) return;
      const settings = home && reviewer ? reviewerSettings(home, s.project, reviewer) : undefined;
      if (settings) {
        if (e.reviewerSettings !== undefined) {
          if (settings.digest !== e.reviewerSettings) return;
        } else {
          const provider = settings.runtime === "claude-code" ? "claude" : settings.runtime;
          if (!e.reason.startsWith(`call-failed: The review call failed: ${provider} failed (`)) return;
        }
      }
      if (e.reviewerSettings !== undefined || e.binding !== undefined || e.runtimeRetries !== undefined || e.reviewer !== undefined) {
        if (e.runtimeRetries === undefined || e.binding !== reviewBinding(s) || (reviewer && e.reviewer !== reviewer)) return;
      } else {
        const previous = previousStage();
        if (previous?.stage === "review" && (previous.event !== "stage-end" || previous.ok !== false ||
            previous.head !== s.result_branch?.head || previous.detail !== e.reason)) return;
      }
      return { action, cause, attempts, reviewerRuntime: settings?.runtime } as const;
    };
    const last = previousStage();
    if (!last) return;
    if (rejected && last.stage === "pipeline") return failure(last, "retry");
    if (stale && !(last.event === "stage-end" && last.stage === "pipeline" && last.review === "skipped" &&
        last.rounds === 1 && last.needs_human_review === true && last.reason === "invalid-evidence: Solo review was skipped")) return;
    const finish = stale ? previousStage() : last;
    const start = previousStage();
    const head = s.result_branch?.head;
    if (head && start?.event === "stage-start" && finish?.event === "stage-end" && finish.ok === true &&
        [start, finish].every(e => e.stage === "review" && e.round === (stale ? 1 : s.review_rounds! + 1) && e.head === head)) {
      const pipeline = previousStage();
      if (pipeline) return failure(pipeline, "reconcile");
    }
  } catch {
    return;
  }
}
