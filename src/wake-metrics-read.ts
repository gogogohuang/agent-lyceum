/**
 * Streaming, bounded reader for `<run>/wake-metrics.jsonl` (issue #209 Phase 1 / PR-C).
 *
 * Limits (documented; oversize is diagnosed, never loaded whole into memory):
 * - {@link WAKE_METRICS_MAX_LINE_BYTES}: max UTF-8 bytes of one line (excluding the trailing LF).
 * - {@link WAKE_METRICS_MAX_TOTAL_BYTES}: max bytes read from the file per call; further content is truncated.
 *
 * Eval never writes under `runs/`. Dispatcher/scheduler must not read this file to decide wake-ups.
 */
import fs from "node:fs";
import path from "node:path";
import type { PromptSource } from "./prompt.js";
import {
  isTokenCount,
  TOKEN_FIELDS,
  WAKE_METRICS_FILE,
  WAKE_METRICS_MAX_LINE_BYTES,
  type ContextResolutionMetric,
  type ContextResolutionOutcome,
  type ContextResolutionProviderMetric,
  type WakeContextItemRef,
  type WakeMemoryRetrievalMetric,
  type WakeMetricOutcome,
  type WakeMetricRow,
} from "./wake-metrics.js";
import { RUNTIMES } from "./schema.js";
import { parseWakeSkipRow, type WakeSkipRow } from "./wake-skip.js";

/** Soft cap for a single JSONL line body. Re-exported from the writer so both share one constant. */
export { WAKE_METRICS_MAX_LINE_BYTES };
/** Soft cap for bytes read from one run's metrics file. Remaining content is not parsed (`truncatedRead`). */
export const WAKE_METRICS_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

/** Reject durations larger than a week (ms). */
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

const PROMPT_SOURCES: readonly PromptSource[] = ["protocol", "persona", "project", "memory", "mailbox", "redo"];

const KNOWN_REASONS = new Set([
  "fallback",
  "retry",
  "redo",
  "dispatcher_failure",
  "follow_up",
  "init",
  "unknown",
]);

const MAIL_REASON_RE = /^mail:([A-Za-z0-9_.-]{1,32})$/;
const CANONICAL_ROUND_RE = /^(0|[1-9][0-9]*)$/;

function isValidAgentId(id: string): boolean {
  if (id.length < 1 || id.length > 256) return false;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return false;
  }
  return true;
}

export interface WakeMetricsReadDiagnostics {
  /** Bad JSON (including a complete middle line that is not JSON). */
  malformedLines: number;
  /** Parsed JSON that fails Phase-1 row validation (never an aggregate sample). */
  invalidRows: number;
  /** Last line has no trailing LF and cannot be parsed as JSON (0 or 1). */
  tornTail: number;
  /** Lines whose `kind` is present but not `"wake"` / recognized `"wake-skip"` v1; ignored for aggregates. */
  unknownKind: number;
  /** Extra rows sharing a `wakeId` already kept (first wins). */
  duplicateWakeIds: number;
  /** Extra rows sharing a `skipId` already kept (first wins). */
  duplicateSkipIds: number;
  /** Valid wake rows whose wakeId round is not in the provided state rounds. */
  orphanRows: number;
  /** Lines that exceeded {@link WAKE_METRICS_MAX_LINE_BYTES} before a LF. */
  overLongLines: number;
  /** Stopped early because {@link WAKE_METRICS_MAX_TOTAL_BYTES} was reached before EOF. */
  truncatedRead: boolean;
  /** File does not exist (ENOENT only — legacy run). */
  missingFile: boolean;
  /** Present but not a readable regular file (directory, symlink, EACCES, EIO, …). */
  unreadable: boolean;
  /** Errno / reason code when `unreadable` (bounded for reports). */
  unreadableCode?: string;
}

export interface WakeMetricsReadResult {
  /** Deduplicated, non-orphan `kind:"wake"` rows (first occurrence wins). */
  rows: WakeMetricRow[];
  /** Valid wake rows excluded from aggregates because their round is not in state.wakes. */
  orphans: WakeMetricRow[];
  /** Deduplicated `kind:"wake-skip"` v1 rows (first skipId wins). Not part of wake coverage. */
  skips: WakeSkipRow[];
  diagnostics: WakeMetricsReadDiagnostics;
}

function emptyDiagnostics(): WakeMetricsReadDiagnostics {
  return {
    malformedLines: 0,
    invalidRows: 0,
    tornTail: 0,
    unknownKind: 0,
    duplicateWakeIds: 0,
    duplicateSkipIds: 0,
    orphanRows: 0,
    overLongLines: 0,
    truncatedRead: false,
    missingFile: false,
    unreadable: false,
  };
}

function isSafeNonNegInt(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && Number.isSafeInteger(n);
}

function isDurationMs(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= MAX_DURATION_MS;
}

function isOutcome(v: unknown): v is WakeMetricOutcome {
  return v === "success" || v === "failed";
}

function isValidReason(v: unknown): v is string {
  if (typeof v !== "string") return false;
  if (KNOWN_REASONS.has(v)) return true;
  return MAIL_REASON_RE.test(v);
}

function parseContextSources(v: unknown): Record<PromptSource, number> | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const raw = v as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.length !== PROMPT_SOURCES.length) return undefined;
  const out: Record<PromptSource, number> = {
    protocol: 0,
    persona: 0,
    project: 0,
    memory: 0,
    mailbox: 0,
    redo: 0,
  };
  for (const key of PROMPT_SOURCES) {
    if (!Object.hasOwn(raw, key)) return undefined;
    const n = raw[key];
    if (!isSafeNonNegInt(n)) return undefined;
    out[key] = n;
  }
  for (const key of keys) {
    if (!(PROMPT_SOURCES as readonly string[]).includes(key)) return undefined;
  }
  return out;
}

/**
 * Validate a parsed JSON value as a Phase-1 wake metrics row, or a v1 wake-skip row.
 * Returns `"unknown-kind"` when `kind` is neither `"wake"` nor recognized `"wake-skip"` (`v === 1`).
 * When `expectedRunId` is set, `runId` must equal it; for wakes, `wakeId` must be `${runId}:${canonicalRound}`.
 */
export function parseWakeMetricRow(
  value: unknown,
  opts: { expectedRunId?: string } = {},
): WakeMetricRow | WakeSkipRow | "unknown-kind" | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  if (typeof o.kind !== "string") return undefined;
  if (o.kind === "wake-skip") {
    if (o.v !== 1) return "unknown-kind";
    const skip = parseWakeSkipRow(value);
    if (!skip) return undefined;
    if (opts.expectedRunId !== undefined && skip.runId !== opts.expectedRunId) return undefined;
    return skip;
  }
  if (o.kind !== "wake") return "unknown-kind";
  if (typeof o.runId !== "string" || typeof o.wakeId !== "string" || typeof o.agentId !== "string") return undefined;
  if (!isValidReason(o.reason) || !isSafeNonNegInt(o.attempt) || !isOutcome(o.outcome)) return undefined;
  if (!isValidAgentId(o.agentId)) return undefined;

  const runId = o.runId;
  if (opts.expectedRunId !== undefined && runId !== opts.expectedRunId) return undefined;

  const prefix = `${runId}:`;
  if (!o.wakeId.startsWith(prefix)) return undefined;
  const roundText = o.wakeId.slice(prefix.length);
  if (!CANONICAL_ROUND_RE.test(roundText)) return undefined;
  const round = Number(roundText);
  if (!Number.isSafeInteger(round)) return undefined;

  const row: WakeMetricRow = {
    kind: "wake",
    runId,
    wakeId: o.wakeId,
    agentId: o.agentId,
    reason: o.reason,
    attempt: o.attempt,
    outcome: o.outcome,
  };

  // #209 S4 additive fields. A bad value only drops that field: the rest of the row stays usable.
  const runtime = RUNTIMES.find((r) => r === o.runtime);
  if (runtime) row.runtime = runtime;
  for (const field of TOKEN_FIELDS) {
    const v = o[field];
    if (isTokenCount(v)) row[field] = v;
  }

  if (o.durationMs !== undefined) {
    if (!isDurationMs(o.durationMs)) return undefined;
    row.durationMs = o.durationMs;
  }
  if (o.contextBuildMs !== undefined) {
    if (!isDurationMs(o.contextBuildMs)) return undefined;
    row.contextBuildMs = o.contextBuildMs;
  }
  if (o.runtimeMs !== undefined) {
    if (!isDurationMs(o.runtimeMs)) return undefined;
    row.runtimeMs = o.runtimeMs;
  }

  const hasBytes = o.contextBytes !== undefined;
  const hasSources = o.contextSources !== undefined;
  if (hasBytes !== hasSources) return undefined;
  if (hasBytes) {
    if (!isSafeNonNegInt(o.contextBytes)) return undefined;
    const sources = parseContextSources(o.contextSources);
    if (!sources) return undefined;
    let sum = 0;
    for (const s of PROMPT_SOURCES) sum += sources[s];
    if (sum !== o.contextBytes) return undefined;
    row.contextBytes = o.contextBytes;
    row.contextSources = sources;
  }

  if (o.cancelled !== undefined) {
    if (o.cancelled !== true) return undefined;
    row.cancelled = true;
  }

  // #211 additive fields: absent on old rows; when present they must be well-formed.
  if (o.contextBytesBeforeSelection !== undefined) {
    if (!isSafeNonNegInt(o.contextBytesBeforeSelection)) return undefined;
    row.contextBytesBeforeSelection = o.contextBytesBeforeSelection;
  }
  if (o.includedContext !== undefined) {
    const refs = parseContextItemRefs(o.includedContext);
    if (!refs) return undefined;
    row.includedContext = refs;
  }
  if (o.excludedContext !== undefined) {
    const refs = parseContextItemRefs(o.excludedContext);
    if (!refs) return undefined;
    row.excludedContext = refs;
  }

  // #213 S3 additive field: absent on older rows; when present it must be well-formed.
  if (o.contextResolution !== undefined) {
    const resolution = parseContextResolution(o.contextResolution);
    if (!resolution) return undefined;
    row.contextResolution = resolution;
  }

  // #212 additive field: absent on older rows; when present it must be well-formed.
  if (o.memoryRetrieval !== undefined) {
    const retrieval = parseWakeMemoryRetrievalMetric(o.memoryRetrieval);
    if (!retrieval) return undefined;
    row.memoryRetrieval = retrieval;
  }
  return row;
}

function isContextResolutionOutcome(v: unknown): v is ContextResolutionOutcome {
  return v === "resolved" || v === "unavailable" || v === "ambiguous";
}

function parseContextResolution(v: unknown): ContextResolutionMetric | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.providers) || !isSafeNonNegInt(o.factBytes)) return undefined;
  const providers: ContextResolutionProviderMetric[] = [];
  for (const raw of o.providers) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const p = raw as Record<string, unknown>;
    if (typeof p.provider !== "string" || p.provider.length < 1 || p.provider.length > 64) return undefined;
    if (!isContextResolutionOutcome(p.outcome)) return undefined;
    const entry: ContextResolutionProviderMetric = { provider: p.provider, outcome: p.outcome };
    if (p.durationMs !== undefined) {
      if (!isDurationMs(p.durationMs)) return undefined;
      entry.durationMs = p.durationMs;
    }
    providers.push(entry);
  }
  return { providers, factBytes: o.factBytes };
}

const MEMORY_SKIP_KEYS = new Set([
  "unsupported",
  "unsafe_path",
  "identity_changed",
  "not_regular",
  "io",
  "invalid_frontmatter",
]);
const MEMORY_SUCCESS_KEYS = new Set(["durationMs", "candidates", "scanTruncated", "telemetryTruncated", "skips", "retrieved"]);
const MAX_MEMORY_RETRIEVED = 50;
const MAX_MEMORY_SCORE = 51_200;
const MAX_MEMORY_REASONS = 16;
const MAX_MEMORY_REASON_LEN = 64;

/** Validate `#212` memoryRetrieval (absent on legacy rows). Unknown keys / excerpts / paths → reject the row. */
export function parseWakeMemoryRetrievalMetric(v: unknown): WakeMemoryRetrievalMetric | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (o.error !== undefined) {
    if (Object.keys(o).length !== 1 || o.error !== "exception") return undefined;
    return { error: "exception" };
  }
  if (Object.keys(o).some((k) => !MEMORY_SUCCESS_KEYS.has(k))) return undefined;
  if (!isDurationMs(o.durationMs) || !isSafeNonNegInt(o.candidates) || !Array.isArray(o.retrieved)) return undefined;
  if (o.retrieved.length > MAX_MEMORY_RETRIEVED) return undefined;
  if (o.scanTruncated !== undefined && o.scanTruncated !== true) return undefined;
  if (o.telemetryTruncated !== undefined && o.telemetryTruncated !== true) return undefined;

  let skipsOut: NonNullable<Exclude<WakeMemoryRetrievalMetric, { error: "exception" }>["skips"]> | undefined;
  if (o.skips !== undefined) {
    if (typeof o.skips !== "object" || o.skips === null || Array.isArray(o.skips)) return undefined;
    skipsOut = {};
    for (const [k, n] of Object.entries(o.skips as Record<string, unknown>)) {
      if (!MEMORY_SKIP_KEYS.has(k) || !isSafeNonNegInt(n)) return undefined;
      skipsOut[k as keyof typeof skipsOut] = n;
    }
  }

  const retrieved: { id: string; score: number; reasons: string[] }[] = [];
  for (const raw of o.retrieved) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    const keys = Object.keys(r);
    if (keys.some((k) => k !== "id" && k !== "score" && k !== "reasons")) return undefined;
    if (typeof r.id !== "string" || r.id.length < 1 || r.id.length > 1024) return undefined;
    if (typeof r.score !== "number" || !Number.isInteger(r.score) || r.score < 1 || r.score > MAX_MEMORY_SCORE) {
      return undefined;
    }
    if (!Array.isArray(r.reasons) || r.reasons.length > MAX_MEMORY_REASONS) return undefined;
    const reasons: string[] = [];
    for (const reason of r.reasons) {
      if (typeof reason !== "string" || reason.length > MAX_MEMORY_REASON_LEN) return undefined;
      reasons.push(reason);
    }
    retrieved.push({ id: r.id, score: r.score, reasons });
  }

  const out: Exclude<WakeMemoryRetrievalMetric, { error: "exception" }> = {
    durationMs: o.durationMs,
    candidates: o.candidates,
    retrieved,
  };
  if (o.scanTruncated === true) out.scanTruncated = true;
  if (o.telemetryTruncated === true) out.telemetryTruncated = true;
  if (skipsOut && Object.keys(skipsOut).length) out.skips = skipsOut;
  return out;
}

function parseContextItemRefs(v: unknown): WakeContextItemRef[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: WakeContextItemRef[] = [];
  for (const el of v) {
    if (typeof el !== "object" || el === null || Array.isArray(el)) return undefined;
    const r = el as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id.length < 1 || r.id.length > 1024) return undefined;
    if (!(PROMPT_SOURCES as readonly string[]).includes(r.source as string)) return undefined;
    const ref: WakeContextItemRef = { id: r.id, source: r.source as PromptSource };
    const scope = r.memoryScope;
    if (ref.source === "memory" && (scope === "global" || scope === "project" || scope === "task" ||
      scope === "shared-global" || scope === "shared-project")) ref.memoryScope = scope;
    out.push(ref);
  }
  return out;
}

/** Canonical round from a validated wakeId, or undefined. */
export function roundFromWakeId(wakeId: string, runId: string): number | undefined {
  const prefix = `${runId}:`;
  if (!wakeId.startsWith(prefix)) return undefined;
  const rest = wakeId.slice(prefix.length);
  if (!CANONICAL_ROUND_RE.test(rest)) return undefined;
  const n = Number(rest);
  return Number.isSafeInteger(n) ? n : undefined;
}

export interface ReadWakeMetricsOptions {
  maxLineBytes?: number;
  maxTotalBytes?: number;
  /**
   * Distinct rounds from `state.wakes` for this run. When set, a valid row whose wakeId round is not in the set
   * is counted as an orphan and excluded from `rows`. When omitted, no orphan classification is done.
   */
  knownRounds?: ReadonlySet<number>;
  /** Expected `runId` from state; required for runId/wakeId matching when aggregating a real run. */
  runId?: string;
}

function markUnreadable(diag: WakeMetricsReadDiagnostics, code: string): WakeMetricsReadResult {
  diag.unreadable = true;
  diag.unreadableCode = code;
  return { rows: [], orphans: [], skips: [], diagnostics: diag };
}

/**
 * Stream-read one metrics file. Never throws for missing/unreadable content (returns diagnostics).
 * Only ENOENT is legacy (`missingFile`). Every other open/type failure is `unreadable`.
 * `knownRounds` (from `state.wakes`) drives orphan classification when provided.
 */
export function readWakeMetricsFile(filePath: string, opts: ReadWakeMetricsOptions = {}): WakeMetricsReadResult {
  const maxLine = opts.maxLineBytes ?? WAKE_METRICS_MAX_LINE_BYTES;
  const maxTotal = opts.maxTotalBytes ?? WAKE_METRICS_MAX_TOTAL_BYTES;
  const diag = emptyDiagnostics();
  const rows: WakeMetricRow[] = [];
  const orphans: WakeMetricRow[] = [];
  const skips: WakeSkipRow[] = [];
  const seen = new Set<string>();
  const seenSkipIds = new Set<string>();

  let fd: number | undefined;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ENOENT") {
      diag.missingFile = true;
      return { rows, orphans, skips, diagnostics: diag };
    }
    return markUnreadable(diag, code === "ELOOP" ? "symlink" : code);
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return markUnreadable(diag, "not_regular");
    }
    const fileSize = st.size;

    const chunkSize = Math.min(64 * 1024, Math.max(1, maxTotal));
    const chunk = Buffer.alloc(chunkSize);
    let totalRead = 0;
    /** Owned buffers only — never a view into `chunk` (next read would overwrite). */
    let lineParts: Buffer[] = [];
    let lineLen = 0;
    let skippingOverLong = false;
    let truncated = false;

    const accept = (raw: Buffer, hadLf: boolean): void => {
      let text = raw.toString("utf8");
      if (text.endsWith("\r")) text = text.slice(0, -1);
      if (text.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        if (!hadLf) diag.tornTail++;
        else diag.malformedLines++;
        return;
      }
      const row = parseWakeMetricRow(parsed, { expectedRunId: opts.runId });
      if (row === undefined) {
        diag.invalidRows++;
        return;
      }
      if (row === "unknown-kind") {
        diag.unknownKind++;
        return;
      }
      if (row.kind === "wake-skip") {
        if (seenSkipIds.has(row.skipId)) {
          diag.duplicateSkipIds++;
          return;
        }
        seenSkipIds.add(row.skipId);
        skips.push(row);
        return;
      }
      if (seen.has(row.wakeId)) {
        diag.duplicateWakeIds++;
        return;
      }
      const expectedRunId = opts.runId ?? row.runId;
      const round = roundFromWakeId(row.wakeId, expectedRunId);
      if (opts.knownRounds && (round === undefined || !opts.knownRounds.has(round))) {
        diag.orphanRows++;
        orphans.push(row);
        seen.add(row.wakeId);
        return;
      }
      seen.add(row.wakeId);
      rows.push(row);
    };

    const flushLine = (hadLf: boolean): void => {
      if (skippingOverLong) {
        skippingOverLong = false;
        lineParts = [];
        lineLen = 0;
        return;
      }
      const line = lineParts.length === 1 ? lineParts[0]! : Buffer.concat(lineParts, lineLen);
      lineParts = [];
      lineLen = 0;
      accept(line, hadLf);
    };

    const pushOwned = (buf: Buffer): void => {
      // Always copy: `buf` may be a view into the reusable chunk.
      lineParts.push(Buffer.from(buf));
      lineLen += buf.length;
    };

    const pushBytes = (buf: Buffer): void => {
      let offset = 0;
      while (offset < buf.length) {
        if (skippingOverLong) {
          const nl = buf.indexOf(0x0a, offset);
          if (nl < 0) return;
          skippingOverLong = false;
          lineParts = [];
          lineLen = 0;
          offset = nl + 1;
          continue;
        }
        const nl = buf.indexOf(0x0a, offset);
        if (nl < 0) {
          const rest = buf.subarray(offset);
          if (lineLen + rest.length > maxLine) {
            diag.overLongLines++;
            skippingOverLong = true;
            lineParts = [];
            lineLen = 0;
            return;
          }
          pushOwned(rest);
          return;
        }
        const piece = buf.subarray(offset, nl);
        if (lineLen + piece.length > maxLine) {
          diag.overLongLines++;
          skippingOverLong = false;
          lineParts = [];
          lineLen = 0;
          offset = nl + 1;
          continue;
        }
        if (piece.length) pushOwned(piece);
        flushLine(true);
        offset = nl + 1;
      }
    };

    for (;;) {
      if (totalRead >= maxTotal) {
        truncated = totalRead < fileSize;
        break;
      }
      const want = Math.min(chunk.length, maxTotal - totalRead);
      let n: number;
      try {
        n = fs.readSync(fd, chunk, 0, want, totalRead);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? "unknown";
        return markUnreadable(diag, code);
      }
      if (n === 0) break;
      totalRead += n;
      pushBytes(chunk.subarray(0, n));
      if (totalRead >= maxTotal) {
        truncated = totalRead < fileSize;
        break;
      }
    }

    if (truncated) {
      diag.truncatedRead = true;
      lineParts = [];
      lineLen = 0;
      skippingOverLong = false;
    } else if (skippingOverLong) {
      // over-long line hit EOF without LF — already counted
    } else if (lineLen > 0) {
      flushLine(false);
    }

    return { rows, orphans, skips, diagnostics: diag };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unknown";
    return markUnreadable(emptyDiagnostics(), code);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/** Convenience: read `<runDir>/wake-metrics.jsonl` with optional known rounds from state. */
export function readWakeMetricsForRun(
  runDir: string,
  opts: Omit<ReadWakeMetricsOptions, "runId"> & { runId?: string; knownRounds?: ReadonlySet<number> } = {},
): WakeMetricsReadResult {
  return readWakeMetricsFile(path.join(runDir, WAKE_METRICS_FILE), opts);
}
