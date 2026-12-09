/**
 * Per-wake attempt metrics (issue #209 Phase 1). One JSON line per completed invoke attempt is appended to
 * `wake-metrics.jsonl` in the run dir after the WakeRecord has been saved. Metrics observe execution only:
 * dispatcher/scheduler/selector must not read this file. No fsync — a crash between state save and append leaves a gap.
 *
 * Timing (performance.now(); no ordering guarantee between the three durations):
 * - durationMs: entry into the round's invoke callback (runWithFallback attempt body) → saveState() after log("wake").
 *   Excludes shared base prompt construction, cooldown waits, backoff sleeps and output routing. Not end-to-end latency.
 *   WakeRecord.duration_ms keeps using Date.now() and is unchanged.
 * - runtimeMs: wall time of the invoker callback only (wrap the Invoker passed into invokeWithSandboxChecks). Excludes
 *   sandbox preflight. Includes adapter work inside the invoker (e.g. ship-section preparation). ABSENT if the invoker
 *   was never called (sandbox refusal). On throw, time up to the throw.
 * - contextBuildMs: redo/retry assembly for this attempt, plus (first actual attempt of the wake only) the one-time base
 *   system/user Parts construction before the fallback loop. Later attempts must not repeat the base time. Excludes
 *   read-only git snapshot / workspace prep. May exceed durationMs on the first attempt; only runtimeMs <= durationMs is
 *   required. If the wake stops before any attempt, no row is written and the base time is not attributed.
 *
 * reason precedence (first match): fallback (non-primary, non-tiered candidate, including its retries and a cooldown-skipped
 * primary that makes a fallback the first call) → retry (ctx.attempt > 0, including a tier step-up back onto the primary) →
 * redo (attempt 0 with prior failed attempts) → dispatcher_failure → lead user/task: follow_up if message.created >= last
 * state.reopened[].at else init → mail:<type> → unknown. "blocked" is reserved and never produced here.
 */
import path from "node:path";
import { appendJsonLine } from "./fs-util.js";
import type { PromptSource } from "./prompt.js";

export const WAKE_METRICS_FILE = "wake-metrics.jsonl";

export type WakeMetricOutcome = "success" | "failed";

export interface WakeMetricRow {
  kind: "wake";
  runId: string;
  wakeId: string;
  agentId: string;
  reason: string;
  attempt: number;
  durationMs: number;
  contextBuildMs?: number;
  runtimeMs?: number;
  contextBytes?: number;
  contextSources?: Record<PromptSource, number>;
  outcome: WakeMetricOutcome;
  cancelled?: true;
}

export interface WakeReasonInput {
  /** The candidate actually executing this attempt. */
  candidate: { primary: boolean; tiered?: true };
  attempt: number;
  redoPriorCount: number;
  agentId: string;
  leadId: string;
  /** Handled messages in the order this wake handles them. */
  messages: ReadonlyArray<{ from: string; type: string; created: string }>;
  /** ISO timestamp of the last `state.reopened` entry, when any. */
  lastReopenedAt?: string;
}

/**
 * Deterministic wake reason. Init vs follow_up: for the lead handling from=user type=task, compare that message's
 * `meta.created` to the last `state.reopened[].at` (both ISO strings). Created at/after the reopen → follow_up; else init
 * (including when there is no reopen entry).
 */
export function classifyWakeReason(i: WakeReasonInput): string {
  if (!i.candidate.primary && !i.candidate.tiered) return "fallback";
  if (i.attempt > 0) return "retry";
  if (i.redoPriorCount > 0) return "redo";
  const first = i.messages[0];
  if (!first) return "unknown";
  if (first.from === "dispatcher" && first.type === "failure") return "dispatcher_failure";
  if (i.agentId === i.leadId && first.from === "user" && first.type === "task") {
    if (i.lastReopenedAt !== undefined && first.created >= i.lastReopenedAt) return "follow_up";
    return "init";
  }
  return `mail:${first.type}`;
}

export function buildWakeMetricRow(input: {
  runId: string;
  round: number;
  agentId: string;
  reason: string;
  attempt: number;
  durationMs: number;
  contextBuildMs?: number;
  runtimeMs?: number;
  contextBytes?: number;
  contextSources?: Record<PromptSource, number>;
  ok: boolean;
  cancelled?: boolean;
}): WakeMetricRow {
  const row: WakeMetricRow = {
    kind: "wake",
    runId: input.runId,
    wakeId: `${input.runId}:${input.round}`,
    agentId: input.agentId,
    reason: input.reason,
    attempt: input.attempt,
    durationMs: input.durationMs,
    outcome: input.ok ? "success" : "failed",
  };
  if (input.contextBuildMs !== undefined) row.contextBuildMs = input.contextBuildMs;
  if (input.runtimeMs !== undefined) row.runtimeMs = input.runtimeMs;
  if (input.contextBytes !== undefined) row.contextBytes = input.contextBytes;
  if (input.contextSources !== undefined) row.contextSources = input.contextSources;
  if (input.cancelled) row.cancelled = true;
  return row;
}

/** Append one row without fsync (no durability promise). */
export function appendWakeMetric(runDir: string, row: WakeMetricRow): void {
  appendJsonLine(path.join(runDir, WAKE_METRICS_FILE), row);
}

/** Dedicated crash seam for metrics append — not on the shared `fault()` stream (integration tests throw on every other step). */
let wakeMetricsFaultHook: (() => void) | undefined;
export function setWakeMetricsFaultHook(fn: (() => void) | undefined): void {
  wakeMetricsFaultHook = fn;
}

/** Build + append; never throws. On failure emits best-effort `metrics_error` (logger may also throw). */
export function emitWakeMetricBestEffort(opts: {
  runDir: string;
  build: () => WakeMetricRow;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}): void {
  // Outside the best-effort try so a simulated kill is not swallowed.
  wakeMetricsFaultHook?.();
  try {
    appendWakeMetric(opts.runDir, opts.build());
  } catch (err) {
    try {
      opts.log?.("metrics_error", { error: err instanceof Error ? err.message : String(err) });
    } catch {
      // logger appends to a file and may throw
    }
  }
}
