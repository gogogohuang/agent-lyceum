/**
 * Deterministic wake-skip metrics rows (issue #210 / spec 33). Append-only observability for
 * decisions that do not invoke a runtime. Not an attempt: no wakeId, no WakeRecord, no round bump.
 */
import path from "node:path";
import { appendJsonLine } from "./fs-util.js";
import type { ClaimStatus } from "./message-store.js";
import { WAKE_METRICS_FILE } from "./wake-metrics.js";

export type WakeSkipReason = "no-actionable-work" | "already-running" | "already-processed";

export const WAKE_SKIP_REASONS: readonly WakeSkipReason[] = [
  "no-actionable-work",
  "already-running",
  "already-processed",
];

/** Where an earlier duplicate mail was found (mailbox reporting only). */
export type DuplicateLocation = "inbox" | "pending" | "read";

/** Claim-aware classification written on skip rows for T16. */
export type WakeSkipEarlier = "queued" | "claimed" | "read";

export interface WakeSkipRow {
  kind: "wake-skip";
  v: 1;
  runId: string;
  skipId: string;
  at: string;
  agentId: string;
  reason: WakeSkipReason;
  messageIds: string[];
  afterRound: number;
  from?: string;
  source?: string;
  earlier?: WakeSkipEarlier;
}

export interface BuildWakeSkipRowInput {
  runId: string;
  skipId: string;
  at: string;
  agentId: string;
  reason: WakeSkipReason;
  messageIds: string[];
  afterRound: number;
  from?: string;
  source?: string;
  earlier?: WakeSkipEarlier;
}

function isWakeSkipReason(v: unknown): v is WakeSkipReason {
  return v === "no-actionable-work" || v === "already-running" || v === "already-processed";
}

function isWakeSkipEarlier(v: unknown): v is WakeSkipEarlier {
  return v === "queued" || v === "claimed" || v === "read";
}

function earlierMatchesReason(earlier: WakeSkipEarlier, reason: WakeSkipReason): boolean {
  if (earlier === "read") return reason === "already-processed";
  return reason === "already-running";
}

function isSafeNonNegInt(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && Number.isSafeInteger(n);
}

/** Non-empty printable string (no C0 / DEL); same bounds as wake-metrics agentId. */
function isSafeId(id: unknown): id is string {
  if (typeof id !== "string" || id.length < 1 || id.length > 256) return false;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return false;
  }
  return true;
}

/** Writer-shaped UTC: `YYYY-MM-DDTHH:mm:ss(.sss)?Z`. Impossible calendars fail the round-trip below. */
const ISO_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

function isIsoAt(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_AT_RE.test(v)) return false;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return false;
  const iso = new Date(ms).toISOString();
  // Exact toISOString, or the same instant without a trailing `.000` fraction.
  return iso === v || (iso.endsWith(".000Z") && v === `${iso.slice(0, -5)}Z`);
}

/**
 * Map mailbox location + optional open claim status to the skip row's `earlier` value.
 * `read` location or a `committed` claim → `read`; open `claimed`/`output_ready` → `claimed`;
 * otherwise (`abandoned`, missing, pending/) → `queued`.
 */
export function earlierState(location: DuplicateLocation, claimStatus: ClaimStatus | undefined): WakeSkipEarlier {
  if (location === "read" || claimStatus === "committed") return "read";
  if (claimStatus === "claimed" || claimStatus === "output_ready") return "claimed";
  return "queued";
}

/** Reason implied by `earlier` (T16 only). */
export function reasonFromEarlier(earlier: WakeSkipEarlier): WakeSkipReason {
  return earlier === "read" ? "already-processed" : "already-running";
}

/** Build a v1 wake-skip row. Caller supplies a deterministic skipId and ISO `at`. */
export function buildWakeSkipRow(input: BuildWakeSkipRowInput): WakeSkipRow {
  const row: WakeSkipRow = {
    kind: "wake-skip",
    v: 1,
    runId: input.runId,
    skipId: input.skipId,
    at: input.at,
    agentId: input.agentId,
    reason: input.reason,
    messageIds: input.messageIds.slice(),
    afterRound: input.afterRound,
  };
  if (input.from !== undefined) row.from = input.from;
  if (input.source !== undefined) row.source = input.source;
  if (input.earlier !== undefined) row.earlier = input.earlier;
  return row;
}

/**
 * Validate a parsed JSON value as a v1 wake-skip row.
 * Returns null when fields are wrong (including `v !== 1`, unknown reason, or mismatched `earlier`).
 */
export function parseWakeSkipRow(raw: unknown): WakeSkipRow | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.kind !== "wake-skip") return null;
  if (o.v !== 1) return null;
  if (!isSafeId(o.runId) || !isSafeId(o.skipId) || !isSafeId(o.agentId)) return null;
  if (!isIsoAt(o.at) || !isWakeSkipReason(o.reason) || !isSafeNonNegInt(o.afterRound)) return null;
  if (!Array.isArray(o.messageIds)) return null;
  const messageIds: string[] = [];
  for (const id of o.messageIds) {
    if (typeof id !== "string") return null;
    messageIds.push(id);
  }
  const row: WakeSkipRow = {
    kind: "wake-skip",
    v: 1,
    runId: o.runId,
    skipId: o.skipId,
    at: o.at,
    agentId: o.agentId,
    reason: o.reason,
    messageIds,
    afterRound: o.afterRound,
  };
  if (o.from !== undefined) {
    if (!isSafeId(o.from)) return null;
    row.from = o.from;
  }
  if (o.source !== undefined) {
    if (!isSafeId(o.source)) return null;
    row.source = o.source;
  }
  if (o.earlier !== undefined) {
    if (!isWakeSkipEarlier(o.earlier) || !earlierMatchesReason(o.earlier, o.reason)) return null;
    row.earlier = o.earlier;
  }
  return row;
}

/** Dedicated crash seam for skip append — not on the shared `fault()` stream. */
let wakeSkipFaultHook: (() => void) | undefined;
export function setWakeSkipFaultHook(fn: (() => void) | undefined): void {
  wakeSkipFaultHook = fn;
}

/**
 * Test-only seam for spec 33 §4 on/off comparison (T16). Default is on.
 * `routeOutboxes` skips `earlierDuplicate` when this is false. Not an env/CLI/settings switch.
 * Pass `undefined` (or `true`) to restore production behaviour.
 */
let duplicateRejectionEnabled = true;
export function setDuplicateRejectionForTest(enabled: boolean | undefined): void {
  duplicateRejectionEnabled = enabled ?? true;
}

/** Whether T16 duplicate rejection is active (always true outside tests). */
export function isDuplicateRejectionEnabled(): boolean {
  return duplicateRejectionEnabled;
}

/** Append one skip row without fsync (no durability promise). */
export function appendWakeSkip(runDir: string, row: WakeSkipRow): void {
  appendJsonLine(path.join(runDir, WAKE_METRICS_FILE), row);
}

/** Build + append; never throws. On failure emits at most one best-effort `metrics_error`. */
export function emitWakeSkipBestEffort(opts: {
  runDir: string;
  build: () => WakeSkipRow;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}): void {
  // Crash hook is intentionally outside the best-effort try so a simulated kill is not swallowed.
  wakeSkipFaultHook?.();
  let appendError: string | undefined;
  try {
    appendWakeSkip(opts.runDir, opts.build());
  } catch (err) {
    appendError = err instanceof Error ? err.message : String(err);
  }
  if (appendError === undefined) return;
  try {
    opts.log?.("metrics_error", { error: appendError });
  } catch {
    // logger appends to a file and may throw — isolated from the wake path
  }
}
