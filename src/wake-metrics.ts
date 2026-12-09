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
 *
 * Metrics-only helpers (`wakeMetricsNow`, attribution, row build/append) must never throw into the wake execution path.
 * A failed clock or measurement leaves the affected field ABSENT (never a fake 0); the invoker result is unchanged.
 * Measurement failures are also recorded as labels (`clock`, `attribution`) and reported once via best-effort `metrics_error`
 * (no prompt text or paths). durationMs must be sampled immediately after the post-wake saveState, before attribution.
 */
import path from "node:path";
import { appendJsonLine } from "./fs-util.js";
import { promptSourceBytes, type PromptSegment, type PromptSource } from "./prompt.js";

export const WAKE_METRICS_FILE = "wake-metrics.jsonl";

export type WakeMetricOutcome = "success" | "failed";

export interface WakeMetricRow {
  kind: "wake";
  runId: string;
  wakeId: string;
  agentId: string;
  reason: string;
  attempt: number;
  /** Absent when the metrics clock could not measure the attempt span. */
  durationMs?: number;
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
  durationMs?: number;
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
    outcome: input.ok ? "success" : "failed",
  };
  if (input.durationMs !== undefined) row.durationMs = input.durationMs;
  if (input.contextBuildMs !== undefined) row.contextBuildMs = input.contextBuildMs;
  if (input.runtimeMs !== undefined) row.runtimeMs = input.runtimeMs;
  if (input.contextBytes !== undefined) row.contextBytes = input.contextBytes;
  if (input.contextSources !== undefined) row.contextSources = input.contextSources;
  if (input.cancelled) row.cancelled = true;
  return row;
}

type WakeMetricsClock = () => number;
let wakeMetricsClock: WakeMetricsClock = () => performance.now();

/** Labels for measurement failures in the current attempt (reported once by `emitWakeMetricBestEffort`). */
let measurementFailures: string[] = [];

function noteMeasurementFailure(label: string): void {
  if (!measurementFailures.includes(label)) measurementFailures.push(label);
}

/** Clear pending measurement-failure labels (call at the start of each attempt). */
export function resetWakeMetricsMeasurementFailures(): void {
  measurementFailures = [];
}

/** Take and clear pending measurement-failure labels (test seam / emit diagnostic). */
export function takeWakeMetricsMeasurementFailures(): string[] {
  const out = measurementFailures;
  measurementFailures = [];
  return out;
}

/** Test seam: replace the metrics clock. Pass undefined to restore `performance.now`. */
export function setWakeMetricsClock(fn: WakeMetricsClock | undefined): void {
  wakeMetricsClock = fn ?? (() => performance.now());
}

/** Metrics-only clock read. Returns undefined on throw or non-finite; never throws. */
export function wakeMetricsNow(): number | undefined {
  try {
    const n = wakeMetricsClock();
    if (typeof n === "number" && Number.isFinite(n)) return n;
    noteMeasurementFailure("clock");
    return undefined;
  } catch {
    noteMeasurementFailure("clock");
    return undefined;
  }
}

/** Rounded duration in ms. Undefined if either endpoint is missing or arithmetic fails — never a fake 0. */
export function wakeMetricsDurationMs(start: number | undefined, end: number | undefined = wakeMetricsNow()): number | undefined {
  if (start === undefined || end === undefined) {
    noteMeasurementFailure("clock");
    return undefined;
  }
  try {
    const d = Math.round(end - start);
    if (Number.isFinite(d)) return d;
    noteMeasurementFailure("clock");
    return undefined;
  } catch {
    noteMeasurementFailure("clock");
    return undefined;
  }
}

/**
 * Add two optional ms contributions. Undefined unless BOTH were measured — a partial sum must not be presented as a
 * full first-attempt contextBuildMs sample.
 */
export function wakeMetricsAddMs(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined || b === undefined) {
    noteMeasurementFailure("clock");
    return undefined;
  }
  try {
    const s = a + b;
    if (Number.isFinite(s)) return s;
    noteMeasurementFailure("clock");
    return undefined;
  } catch {
    noteMeasurementFailure("clock");
    return undefined;
  }
}

let wakeMetricsAttributionHook: (() => void) | undefined;
/** Test seam for attribution failures; invoked from `safePromptSourceBytes` (that helper swallows the throw). */
export function setWakeMetricsAttributionHook(fn: (() => void) | undefined): void {
  wakeMetricsAttributionHook = fn;
}

/** Metrics-only UTF-8 attribution over retained Parts. Undefined on failure; never throws. */
export function safePromptSourceBytes(
  parts: readonly PromptSegment[],
): { total: number; bySource: Record<PromptSource, number> } | undefined {
  try {
    wakeMetricsAttributionHook?.();
    return promptSourceBytes(parts);
  } catch {
    noteMeasurementFailure("attribution");
    return undefined;
  }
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
  // Crash hook is intentionally outside the best-effort try so a simulated kill is not swallowed.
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
  const fails = takeWakeMetricsMeasurementFailures();
  if (fails.length) {
    try {
      opts.log?.("metrics_error", { error: `measurement_failed:${fails.join(",")}` });
    } catch {
      // logger appends to a file and may throw
    }
  }
}
