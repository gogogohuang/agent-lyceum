/**
 * Deterministic wake-skip metrics rows (issue #210 / spec 33). Append-only observability for
 * decisions that do not invoke a runtime. Not an attempt: no wakeId, no WakeRecord, no round bump.
 */

export type WakeSkipReason = "no-actionable-work" | "already-running" | "already-processed";

export const WAKE_SKIP_REASONS: readonly WakeSkipReason[] = [
  "no-actionable-work",
  "already-running",
  "already-processed",
];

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
}

function isWakeSkipReason(v: unknown): v is WakeSkipReason {
  return v === "no-actionable-work" || v === "already-running" || v === "already-processed";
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

/** `new Date().toISOString()` shape: `YYYY-MM-DDTHH:mm:ss(.sss)?Z` with a finite Date.parse. */
const ISO_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

function isIsoAt(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_AT_RE.test(v)) return false;
  return Number.isFinite(Date.parse(v));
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
  return row;
}

/**
 * Validate a parsed JSON value as a v1 wake-skip row.
 * Returns null when fields are wrong (including `v !== 1` or unknown reason).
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
  return row;
}
