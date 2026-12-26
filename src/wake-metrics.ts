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
 * state.reopened[].at else init → mail:<type> (or `mail:other` when type is not `[A-Za-z0-9_.-]{1,32}`) → unknown.
 * "blocked" is reserved and never produced here.
 *
 * Metrics-only helpers (`wakeMetricsNow`, attribution, row build/append) must never throw into the wake execution path.
 * A failed clock or measurement leaves the affected field ABSENT (never a fake 0); the invoker result is unchanged.
 * Measurement failures are recorded on an **attempt-local** collector (never module-level state) and reported once via
 * best-effort `metrics_error` (no prompt text or paths). Base-build failures live on a wake-local collector and are
 * merged into the first actual attempt only. durationMs must be sampled immediately after the post-wake saveState,
 * before attribution. Concurrent wakes must not clear or steal each other's labels.
 */
import { diagnosticData } from "./redaction.js";
import path from "node:path";
import { cutUtf8, appendJsonLine } from "./fs-util.js";
import type { MemoryRoot, MemorySkips } from "./memory-retrieval.js";
import { promptSourceBytes, type PromptSegment, type PromptSource } from "./prompt.js";
import type { Runtime } from "./schema.js";

/** Must match `MEMRET_ID_PREFIX` in `memory-retrieval-context.ts` (kept local to avoid a write-cycle). */
const MEMRET_ID_PREFIX = "memret:";

export const WAKE_METRICS_FILE = "wake-metrics.jsonl";
/** Soft cap for a single JSONL line body (excluding trailing LF). Shared with the reader. */
export const WAKE_METRICS_MAX_LINE_BYTES = 64 * 1024;
/** Incremental serialization budget for the #212 `memoryRetrieval` field under the line cap. */
export const MEMORY_RETRIEVAL_METRICS_MAX_BYTES = 16 * 1024;

export type WakeMetricOutcome = "success" | "failed";

/** Required memory indexes carry their injection-time scope when known (#427). */
export type WakeContextItemRef = { id: string; source: PromptSource; memoryScope?: MemoryRoot["scope"] };

export function wakeContextItemRef(
  { id, source, required }: { id: string; source: PromptSource; required: boolean },
  roots: readonly MemoryRoot[],
): WakeContextItemRef {
  if (required && source === "memory" && id.startsWith("memory:")) {
    const dir = id.slice("memory:".length);
    const lookup = (name: string) => roots.find(root => root.dir === path.resolve(name));
    // A literal directory ending in #n takes precedence over a duplicate index suffix.
    const root = lookup(dir) ?? (/#\d+$/.test(dir) ? lookup(dir.replace(/#\d+$/, "")) : undefined);
    if (root) return { id, source, memoryScope: root.scope };
  }
  return { id, source };
}

/** Per-provider Context Resolver timing (#213 S3). Never holds fact values, URLs, paths, or stderr. */
export type ContextResolutionOutcome = "resolved" | "unavailable" | "ambiguous";

export interface ContextResolutionProviderMetric {
  provider: string;
  outcome: ContextResolutionOutcome;
  reason?: import("./context-resolve.js").ContextFactReason | "budget_excluded";
  /** Absent when the metrics clock could not measure this provider. */
  durationMs?: number;
}

/**
 * Written only when dispatcher.context_providers is non-empty. No cache fields (S2 not done).
 * `providers` (name/outcome/duration) are recorded on the first actual attempt of the wake only;
 * later retry/fallback/redo rows keep `factBytes` with `providers: []`.
 */
export interface ContextResolutionMetric {
  providers: ContextResolutionProviderMetric[];
  /** UTF-8 bytes of resolved facts included after #211 selection (0 when none included). */
  factBytes: number;
}

/** #212 memory retrieval observability. Never holds excerpts or absolute paths. */
export type WakeMemoryRetrievalMetric =
  | { error: "exception" }
  | {
      durationMs: number;
      candidates: number;
      scanTruncated?: true;
      telemetryTruncated?: true;
      skips?: MemorySkips;
      retrieved: { id: string; score: number; reasons: string[] }[];
    };

/** Token fields of a row (#209 S4); see `WakeResult` for the definitions. Each is absent when not reported. */
export const TOKEN_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
export type TokenField = (typeof TOKEN_FIELDS)[number];
export type WakeTokens = Partial<Record<TokenField, number>>;

export const isTokenCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

export interface WakeMetricRow extends WakeTokens {
  /** Runtime that executed the attempt; absent on older rows. */
  runtime?: Runtime;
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
  /** UTF-8 prompt bytes before optional-context selection (#211). Absent on pre-#211 rows. */
  contextBytesBeforeSelection?: number;
  /** Required and optional items kept after selection. */
  includedContext?: WakeContextItemRef[];
  /** Optional items left out by the budget (ids only). Required items never appear here. */
  excludedContext?: WakeContextItemRef[];
  /** #213 S3; absent when context_providers is unset/empty or on pre-S3 rows. */
  contextResolution?: ContextResolutionMetric;
  /** #212; absent when memory_retrieval is off or on pre-#212 rows. */
  memoryRetrieval?: WakeMemoryRetrievalMetric;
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

/** Attempt- or wake-local collector for measurement-failure labels (`clock`, `attribution`). */
export interface WakeMetricsFailureCollector {
  note(label: string): void;
  /** Take and clear. */
  take(): string[];
}

export function createWakeMetricsFailureCollector(): WakeMetricsFailureCollector {
  const labels: string[] = [];
  return {
    note(label: string): void {
      if (!labels.includes(label)) labels.push(label);
    },
    take(): string[] {
      const out = labels.slice();
      labels.length = 0;
      return out;
    },
  };
}

const MAIL_TYPE_RE = /^[A-Za-z0-9_.-]{1,32}$/;

/** Sanitize a mail type for `mail:<type>` so the writer never emits a row the reader rejects. */
export function mailWakeReason(type: string): string {
  return MAIL_TYPE_RE.test(type) ? `mail:${type}` : "mail:other";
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
  return mailWakeReason(first.type);
}

export function buildWakeMetricRow(input: WakeTokens & {
  runtime?: Runtime;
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
  contextBytesBeforeSelection?: number;
  includedContext?: WakeContextItemRef[];
  excludedContext?: WakeContextItemRef[];
  contextResolution?: ContextResolutionMetric;
  memoryRetrieval?: WakeMemoryRetrievalMetric;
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
  if (input.runtime !== undefined) row.runtime = input.runtime;
  for (const field of TOKEN_FIELDS) {
    // An unusable number from a CLI is dropped here, so it cannot make the reader reject the whole row.
    const v: unknown = input[field];
    if (isTokenCount(v)) row[field] = v;
  }
  if (input.durationMs !== undefined) row.durationMs = input.durationMs;
  if (input.contextBuildMs !== undefined) row.contextBuildMs = input.contextBuildMs;
  if (input.runtimeMs !== undefined) row.runtimeMs = input.runtimeMs;
  if (input.contextBytes !== undefined) row.contextBytes = input.contextBytes;
  if (input.contextSources !== undefined) row.contextSources = input.contextSources;
  if (input.contextBytesBeforeSelection !== undefined) row.contextBytesBeforeSelection = input.contextBytesBeforeSelection;
  if (input.includedContext !== undefined) row.includedContext = input.includedContext;
  if (input.excludedContext !== undefined) row.excludedContext = input.excludedContext;
  if (input.contextResolution !== undefined) row.contextResolution = input.contextResolution;
  if (input.memoryRetrieval !== undefined) row.memoryRetrieval = input.memoryRetrieval;
  if (input.cancelled) row.cancelled = true;
  return row;
}

const MAX_RETRIEVED_REASONS = 16;
const MAX_REASON_BYTES = 64;
const MAX_REF_ID_LEN = 1024;

function rowBodyBytes(row: WakeMetricRow): number {
  return Buffer.byteLength(JSON.stringify(row), "utf8");
}

function isMemretRef(id: string): boolean {
  return id.startsWith(MEMRET_ID_PREFIX);
}

function sanitizeRetrievalMetric(metric: WakeMemoryRetrievalMetric): WakeMemoryRetrievalMetric {
  if ("error" in metric) return { error: "exception" };
  const retrieved: { id: string; score: number; reasons: string[] }[] = [];
  let cut = false;
  for (const hit of metric.retrieved) {
    if (typeof hit.id !== "string" || hit.id.length < 1 || hit.id.length > MAX_REF_ID_LEN || !isMemretRef(hit.id)) {
      cut = true;
      continue;
    }
    if (hit.reasons.length > MAX_RETRIEVED_REASONS) cut = true;
    const reasons = hit.reasons.slice(0, MAX_RETRIEVED_REASONS).map((r) => {
      const raw = Buffer.from(String(r), "utf8");
      if (raw.length > MAX_REASON_BYTES) cut = true;
      return cutUtf8(raw, MAX_REASON_BYTES).toString("utf8");
    });
    retrieved.push({ id: hit.id, score: hit.score, reasons });
  }
  const out: Exclude<WakeMemoryRetrievalMetric, { error: "exception" }> = {
    durationMs: metric.durationMs,
    candidates: metric.candidates,
    retrieved,
  };
  if (metric.scanTruncated) out.scanTruncated = true;
  if (metric.telemetryTruncated || cut) out.telemetryTruncated = true;
  if (metric.skips && Object.keys(metric.skips).length > 0) out.skips = { ...metric.skips };
  return out;
}

function withoutMemretRefs(refs: WakeContextItemRef[] | undefined): WakeContextItemRef[] | undefined {
  return refs?.filter((r) => !isMemretRef(r.id));
}

/**
 * Attach `#212` `memoryRetrieval` under a 16 KiB incremental budget (and the line cap).
 * Spec 34 §2.4: the budget is measured against a feature-free base (no `memret:` refs); each retrieval id costs
 * its serialized size in `retrieved` AND in the selector refs, and is evicted from both together.
 * When even the minimal summary does not fit, returns the feature-free base and notes `memory_retrieval_budget`.
 */
export function attachMemoryRetrievalMetric(
  base: WakeMetricRow,
  metric: WakeMemoryRetrievalMetric,
  failures?: WakeMetricsFailureCollector,
): WakeMetricRow {
  try {
    const included0 = base.includedContext;
    const excluded0 = base.excludedContext;
    const free: WakeMetricRow = { ...base };
    if (included0 !== undefined) free.includedContext = withoutMemretRefs(included0);
    if (excluded0 !== undefined) free.excludedContext = withoutMemretRefs(excluded0);
    const baseBytes = rowBodyBytes(free);
    const room = Math.min(MEMORY_RETRIEVAL_METRICS_MAX_BYTES, WAKE_METRICS_MAX_LINE_BYTES - baseBytes);
    if (room <= 0) {
      failures?.note("memory_retrieval_budget");
      return free;
    }
    const fits = (row: WakeMetricRow): boolean => {
      const bytes = rowBodyBytes(row);
      return bytes <= WAKE_METRICS_MAX_LINE_BYTES && bytes - baseBytes <= room;
    };

    const candidate = sanitizeRetrievalMetric(metric);
    if ("error" in candidate) {
      const row: WakeMetricRow = { ...free, memoryRetrieval: candidate };
      if (fits(row)) return row;
      failures?.note("memory_retrieval_budget");
      return free;
    }

    // Every shape is recomputed from the full arrays: first n ranks kept, reasons cleared from rank `strip` down.
    const entries = candidate.retrieved;
    const build = (n: number, strip: number): WakeMetricRow => {
      const kept = entries.slice(0, n).map((r, i) => (i >= strip ? { ...r, reasons: [] } : r));
      const keptIds = new Set(kept.map((r) => r.id));
      const changed = n < entries.length || entries.slice(0, n).some((r, i) => i >= strip && r.reasons.length > 0);
      const m: Exclude<WakeMemoryRetrievalMetric, { error: "exception" }> = { ...candidate, retrieved: kept };
      if (changed || candidate.telemetryTruncated) m.telemetryTruncated = true;
      const row: WakeMetricRow = { ...free, memoryRetrieval: m };
      const keepRefs = (refs: WakeContextItemRef[] | undefined) =>
        refs?.filter((r) => !isMemretRef(r.id) || keptIds.has(r.id));
      if (included0 !== undefined) row.includedContext = keepRefs(included0);
      if (excluded0 !== undefined) row.excludedContext = keepRefs(excluded0);
      return row;
    };

    const len = entries.length;
    // Full, then reasons cleared from the lowest rank upward, then whole entries evicted from the lowest rank.
    for (let strip = len; strip >= 0; strip--) {
      const row = build(len, strip);
      if (fits(row)) return row;
    }
    for (let n = len - 1; n >= 0; n--) {
      const row = build(n, 0);
      if (fits(row)) return row;
    }
    failures?.note("memory_retrieval_budget");
    return free;
  } catch {
    failures?.note("memory_retrieval_metrics");
    return base;
  }
}

type WakeMetricsClock = () => number;
let wakeMetricsClock: WakeMetricsClock = () => performance.now();

/** Test seam: replace the metrics clock. Pass undefined to restore `performance.now`. */
export function setWakeMetricsClock(fn: WakeMetricsClock | undefined): void {
  wakeMetricsClock = fn ?? (() => performance.now());
}

function noteFailure(failures: WakeMetricsFailureCollector | undefined, label: string): void {
  failures?.note(label);
}

/** Metrics-only clock read. Returns undefined on throw or non-finite; never throws. */
export function wakeMetricsNow(failures?: WakeMetricsFailureCollector): number | undefined {
  try {
    const n = wakeMetricsClock();
    if (typeof n === "number" && Number.isFinite(n)) return n;
    noteFailure(failures, "clock");
    return undefined;
  } catch {
    noteFailure(failures, "clock");
    return undefined;
  }
}

/**
 * Rounded duration in ms. Undefined if either endpoint is missing or arithmetic fails — never a fake 0.
 * When `end` is omitted, samples `wakeMetricsNow(failures)` as the end.
 * Pass `end` explicitly as `undefined` with a third `failures` arg to sample now into that collector.
 */
export function wakeMetricsDurationMs(
  start: number | undefined,
  end?: number | undefined,
  failures?: WakeMetricsFailureCollector,
): number | undefined {
  // `end === undefined` covers both "omitted" and "explicit undefined + failures" — sample now either way.
  const endMs = end !== undefined ? end : wakeMetricsNow(failures);
  if (start === undefined || endMs === undefined) {
    noteFailure(failures, "clock");
    return undefined;
  }
  try {
    const d = Math.round(endMs - start);
    if (Number.isFinite(d)) return d;
    noteFailure(failures, "clock");
    return undefined;
  } catch {
    noteFailure(failures, "clock");
    return undefined;
  }
}

/**
 * Add two optional ms contributions. Undefined unless BOTH were measured — a partial sum must not be presented as a
 * full first-attempt contextBuildMs sample.
 */
export function wakeMetricsAddMs(
  a: number | undefined,
  b: number | undefined,
  failures?: WakeMetricsFailureCollector,
): number | undefined {
  if (a === undefined || b === undefined) {
    noteFailure(failures, "clock");
    return undefined;
  }
  try {
    const s = a + b;
    if (Number.isFinite(s)) return s;
    noteFailure(failures, "clock");
    return undefined;
  } catch {
    noteFailure(failures, "clock");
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
  failures?: WakeMetricsFailureCollector,
): { total: number; bySource: Record<PromptSource, number> } | undefined {
  try {
    wakeMetricsAttributionHook?.();
    return promptSourceBytes(parts);
  } catch {
    noteFailure(failures, "attribution");
    return undefined;
  }
}

/** Append one row without fsync (no durability promise). */
export function appendWakeMetric(runDir: string, row: WakeMetricRow): void {
  appendJsonLine(path.join(runDir, WAKE_METRICS_FILE), diagnosticData(row));
}

/** Dedicated crash seam for metrics append — not on the shared `fault()` stream (integration tests throw on every other step). */
let wakeMetricsFaultHook: (() => void) | undefined;
export function setWakeMetricsFaultHook(fn: (() => void) | undefined): void {
  wakeMetricsFaultHook = fn;
}

/** Build + append; never throws. On failure emits at most one best-effort `metrics_error` per attempt. */
export function emitWakeMetricBestEffort(opts: {
  runDir: string;
  build: () => WakeMetricRow;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  /** Attempt-local failure labels; taken once after append (or append failure). */
  failures?: WakeMetricsFailureCollector;
}): void {
  // Crash hook is intentionally outside the best-effort try so a simulated kill is not swallowed.
  wakeMetricsFaultHook?.();
  let appendError: string | undefined;
  try {
    appendWakeMetric(opts.runDir, opts.build());
  } catch (err) {
    appendError = err instanceof Error ? err.message : String(err);
  }
  const measurement = opts.failures?.take() ?? [];
  if (appendError === undefined && measurement.length === 0) return;
  const fields: Record<string, unknown> = {
    error: appendError ?? `measurement_failed:${measurement.join(",")}`,
  };
  if (appendError !== undefined && measurement.length) fields.measurement = measurement;
  try {
    opts.log?.("metrics_error", fields);
  } catch {
    // logger appends to a file and may throw — isolated from the wake path
  }
}
