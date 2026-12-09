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
import { WAKE_METRICS_FILE, type WakeMetricOutcome, type WakeMetricRow } from "./wake-metrics.js";

/** Soft cap for a single JSONL line body. A longer line is skipped and counted; its bytes still count toward the total. */
export const WAKE_METRICS_MAX_LINE_BYTES = 64 * 1024;
/** Soft cap for bytes read from one run's metrics file. Remaining content is not parsed (`truncatedRead`). */
export const WAKE_METRICS_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

const PROMPT_SOURCES: readonly PromptSource[] = ["protocol", "persona", "project", "memory", "mailbox", "redo"];

export interface WakeMetricsReadDiagnostics {
  /** Bad JSON or wrong shape (including a complete middle line that is not a wake row). */
  malformedLines: number;
  /** Last line has no trailing LF and cannot be parsed as a valid row (0 or 1). */
  tornTail: number;
  /** Lines whose `kind` is present but not `"wake"` (reserved for #210); ignored for aggregates. */
  unknownKind: number;
  /** Extra rows sharing a `wakeId` already kept (first wins). */
  duplicateWakeIds: number;
  /** Valid wake rows whose wakeId round is not in the provided state rounds. */
  orphanRows: number;
  /** Lines that exceeded {@link WAKE_METRICS_MAX_LINE_BYTES} before a LF. */
  overLongLines: number;
  /** Stopped early because {@link WAKE_METRICS_MAX_TOTAL_BYTES} was reached. */
  truncatedRead: boolean;
  /** File does not exist (legacy run). */
  missingFile: boolean;
}

export interface WakeMetricsReadResult {
  /** Deduplicated, non-orphan `kind:"wake"` rows (first occurrence wins). */
  rows: WakeMetricRow[];
  /** Valid wake rows excluded from aggregates because their round is not in state.wakes. */
  orphans: WakeMetricRow[];
  diagnostics: WakeMetricsReadDiagnostics;
}

function emptyDiagnostics(missingFile = false): WakeMetricsReadDiagnostics {
  return {
    malformedLines: 0,
    tornTail: 0,
    unknownKind: 0,
    duplicateWakeIds: 0,
    orphanRows: 0,
    overLongLines: 0,
    truncatedRead: false,
    missingFile,
  };
}

function isNonNegInt(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && Number.isFinite(n);
}

function isFiniteNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

function isOutcome(v: unknown): v is WakeMetricOutcome {
  return v === "success" || v === "failed";
}

function parseContextSources(v: unknown): Record<PromptSource, number> | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const out: Record<PromptSource, number> = {
    protocol: 0,
    persona: 0,
    project: 0,
    memory: 0,
    mailbox: 0,
    redo: 0,
  };
  for (const key of PROMPT_SOURCES) {
    const n = (v as Record<string, unknown>)[key];
    if (!isFiniteNumber(n)) return undefined;
    out[key] = n;
  }
  for (const key of Object.keys(v as object)) {
    if (!(PROMPT_SOURCES as readonly string[]).includes(key)) return undefined;
  }
  return out;
}

/**
 * Validate a parsed JSON value as a Phase-1 wake metrics row.
 * Returns `"unknown-kind"` when `kind` is a non-"wake" string (counted separately, not malformed).
 */
export function parseWakeMetricRow(value: unknown): WakeMetricRow | "unknown-kind" | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  if (typeof o.kind !== "string") return undefined;
  if (o.kind !== "wake") return "unknown-kind";
  if (typeof o.runId !== "string" || typeof o.wakeId !== "string" || typeof o.agentId !== "string") return undefined;
  if (typeof o.reason !== "string" || !isNonNegInt(o.attempt) || !isOutcome(o.outcome)) return undefined;
  const row: WakeMetricRow = {
    kind: "wake",
    runId: o.runId,
    wakeId: o.wakeId,
    agentId: o.agentId,
    reason: o.reason,
    attempt: o.attempt,
    outcome: o.outcome,
  };
  if (o.durationMs !== undefined) {
    if (!isFiniteNumber(o.durationMs)) return undefined;
    row.durationMs = o.durationMs;
  }
  if (o.contextBuildMs !== undefined) {
    if (!isFiniteNumber(o.contextBuildMs)) return undefined;
    row.contextBuildMs = o.contextBuildMs;
  }
  if (o.runtimeMs !== undefined) {
    if (!isFiniteNumber(o.runtimeMs)) return undefined;
    row.runtimeMs = o.runtimeMs;
  }
  if (o.contextBytes !== undefined) {
    if (!isFiniteNumber(o.contextBytes)) return undefined;
    row.contextBytes = o.contextBytes;
  }
  if (o.contextSources !== undefined) {
    const sources = parseContextSources(o.contextSources);
    if (!sources) return undefined;
    row.contextSources = sources;
  }
  if (o.cancelled !== undefined) {
    if (o.cancelled !== true) return undefined;
    row.cancelled = true;
  }
  return row;
}

function roundFromWakeId(wakeId: string, runId: string): number | undefined {
  const prefix = `${runId}:`;
  if (!wakeId.startsWith(prefix)) return undefined;
  const rest = wakeId.slice(prefix.length);
  if (!/^[0-9]+$/.test(rest)) return undefined;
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
  /** Expected `runId` for orphan/wakeId parsing; defaults to each row's own `runId`. */
  runId?: string;
}

/**
 * Stream-read one metrics file. Never throws for missing/unreadable content (returns diagnostics).
 * `knownRounds` (from `state.wakes`) drives orphan classification when provided.
 */
export function readWakeMetricsFile(filePath: string, opts: ReadWakeMetricsOptions = {}): WakeMetricsReadResult {
  const maxLine = opts.maxLineBytes ?? WAKE_METRICS_MAX_LINE_BYTES;
  const maxTotal = opts.maxTotalBytes ?? WAKE_METRICS_MAX_TOTAL_BYTES;
  const diag = emptyDiagnostics();
  const rows: WakeMetricRow[] = [];
  const orphans: WakeMetricRow[] = [];
  const seen = new Set<string>();

  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    diag.missingFile = true;
    return { rows, orphans, diagnostics: diag };
  }
  if (!st.isFile()) {
    diag.missingFile = true;
    return { rows, orphans, diagnostics: diag };
  }

  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    if (!fs.fstatSync(fd).isFile()) {
      diag.missingFile = true;
      return { rows, orphans, diagnostics: diag };
    }

    const chunkSize = Math.min(64 * 1024, Math.max(1, maxTotal));
    const chunk = Buffer.alloc(chunkSize);
    let totalRead = 0;
    let lineParts: Buffer[] = [];
    let lineLen = 0;
    let skippingOverLong = false;
    let truncated = false;

    const accept = (raw: Buffer, hadLf: boolean): void => {
      const text = raw.toString("utf8");
      if (text.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        if (!hadLf) diag.tornTail++;
        else diag.malformedLines++;
        return;
      }
      const row = parseWakeMetricRow(parsed);
      if (row === undefined) {
        if (!hadLf) diag.tornTail++;
        else diag.malformedLines++;
        return;
      }
      if (row === "unknown-kind") {
        diag.unknownKind++;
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
          lineParts.push(rest);
          lineLen += rest.length;
          return;
        }
        const piece = buf.subarray(offset, nl);
        if (lineLen + piece.length > maxLine) {
          diag.overLongLines++;
          skippingOverLong = true;
          lineParts = [];
          lineLen = 0;
          offset = nl + 1;
          // consume the over-long line's LF via the skippingOverLong path next iter — already past LF
          skippingOverLong = false;
          continue;
        }
        if (piece.length) {
          lineParts.push(piece);
          lineLen += piece.length;
        }
        flushLine(true);
        offset = nl + 1;
      }
    };

    for (;;) {
      if (totalRead >= maxTotal) {
        truncated = true;
        break;
      }
      const want = Math.min(chunk.length, maxTotal - totalRead);
      const n = fs.readSync(fd, chunk, 0, want, totalRead);
      if (n === 0) break;
      totalRead += n;
      pushBytes(chunk.subarray(0, n));
      if (totalRead >= maxTotal) {
        truncated = true;
        break;
      }
    }

    if (truncated) diag.truncatedRead = true;

    if (skippingOverLong) {
      // over-long line hit EOF without LF — already counted
    } else if (lineLen > 0) {
      flushLine(false);
    }

    return { rows, orphans, diagnostics: diag };
  } catch {
    return { rows: [], orphans: [], diagnostics: emptyDiagnostics(true) };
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
