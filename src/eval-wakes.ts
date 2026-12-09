/**
 * `eval wakes` aggregates (issue #209 Phase 1 / PR-C). Pure load/aggregate/format — the CLI only wires them.
 * Coverage is measured against recorded `state.wakes` (not against live execution). Persistence is best-effort:
 * a crash between state save and metrics append leaves a gap; there is no fsync and no atomicity claim.
 */
import type { EvalRun } from "./eval-metrics.js";
import type { PromptSource } from "./prompt.js";
import { readWakeMetricsForRun, type WakeMetricsReadDiagnostics } from "./wake-metrics-read.js";
import type { WakeMetricRow } from "./wake-metrics.js";

const PROMPT_SOURCES: readonly PromptSource[] = ["protocol", "persona", "project", "memory", "mailbox", "redo"];

export interface SampleStat {
  /** Sum over rows that have the value; null when n === 0. */
  total: number | null;
  /** total / n; null when n === 0. */
  average: number | null;
  n: number;
}

export interface SourceBytesStat {
  total: number | null;
  average: number | null;
  n: number;
}

export interface WakeCoverage {
  /** Distinct rounds in state.wakes across selected finished runs (denominator). */
  denominatorRounds: number;
  /** Distinct state rounds that have at least one kept metrics row. */
  roundsWithRow: number;
  /** Runs with no wake-metrics.jsonl at all. */
  legacyRuns: number;
  /** Distinct rounds belonging to legacy runs. */
  legacyRounds: number;
  /** WakeRecords with error === "interrupted" and no kept row for that round. */
  interruptedWithoutRow: number;
  /** Other state rounds with no kept row (gap / write failure), excluding interrupted and legacy. */
  otherMissingRounds: number;
  orphanRows: number;
  duplicateRows: number;
  malformedLines: number;
  tornTails: number;
  overLongLines: number;
  truncatedReads: number;
  /**
   * roundsWithRow / denominator when denominator > 0; otherwise null.
   * Measured against recorded wake state; gaps between save and append are possible.
   */
  coveragePct: number | null;
}

export interface WakeEvalReport {
  runsSelected: number;
  skipped: number;
  inFlight: number;
  /** Deduplicated metrics rows kept for aggregates (= attempts). */
  totalWakes: number;
  /** Distinct wakeId rounds among kept rows. */
  distinctRoundsWithRow: number;
  attemptZeroCount: number;
  reasonCounts: Record<string, number>;
  durationMs: SampleStat;
  contextBuildMs: SampleStat;
  runtimeMs: SampleStat;
  contextBytes: SampleStat;
  bytesBySource: Record<PromptSource, SourceBytesStat>;
  outcomes: {
    success: number;
    failed: number;
    /** Phase 1 never produces blocked — always null with note. */
    blocked: null;
    cancelled: number;
  };
  tokens: {
    inputTokens: null;
    outputTokens: null;
    cachedInputTokens: null;
    note: string;
  };
  coverage: WakeCoverage;
  coverageNote: string;
}

function sampleStat(values: number[]): SampleStat {
  const n = values.length;
  if (n === 0) return { total: null, average: null, n: 0 };
  const total = values.reduce((a, b) => a + b, 0);
  return { total, average: total / n, n };
}

function emptySourceStats(): Record<PromptSource, SourceBytesStat> {
  const out = {} as Record<PromptSource, SourceBytesStat>;
  for (const s of PROMPT_SOURCES) out[s] = { total: null, average: null, n: 0 };
  return out;
}

export const COVERAGE_NOTE =
  "Coverage is measured against recorded wake state (state.wakes). A crash between state save and metrics append can leave gaps; persistence is best-effort (no fsync, not atomic).";

export interface AggregateWakeMetricsInput {
  runs: EvalRun[];
  skipped: number;
  inFlight: number;
}

/**
 * Aggregate wake metrics for the selected finished runs. Uses `runDir` / `wakeRounds` when present
 * (filled by `loadEvalRuns`); otherwise skips metrics for that run.
 */
export function aggregateWakeMetrics(input: AggregateWakeMetricsInput): WakeEvalReport {
  const reasonCounts: Record<string, number> = {};
  const duration: number[] = [];
  const contextBuild: number[] = [];
  const runtime: number[] = [];
  const contextBytes: number[] = [];
  const sourceVals: Record<PromptSource, number[]> = {
    protocol: [],
    persona: [],
    project: [],
    memory: [],
    mailbox: [],
    redo: [],
  };
  let success = 0;
  let failed = 0;
  let cancelled = 0;
  let attemptZero = 0;
  const keptRows: WakeMetricRow[] = [];
  const roundsWithRow = new Set<string>(); // `${runId}:${round}`

  let legacyRuns = 0;
  let legacyRounds = 0;
  let interruptedWithoutRow = 0;
  let otherMissingRounds = 0;
  let orphanRows = 0;
  let duplicateRows = 0;
  let malformedLines = 0;
  let tornTails = 0;
  let overLongLines = 0;
  let truncatedReads = 0;
  let denominatorRounds = 0;

  for (const run of input.runs) {
    const wakeRounds = run.wakeRounds ?? [];
    const distinctRounds = new Set(wakeRounds.map((w) => w.round));
    denominatorRounds += distinctRounds.size;

    if (!run.runDir) {
      // Synthetic EvalRun without a dir: treat as legacy for coverage.
      legacyRuns++;
      legacyRounds += distinctRounds.size;
      continue;
    }

    const knownRounds = new Set(wakeRounds.map((w) => w.round));
    const read = readWakeMetricsForRun(run.runDir, { knownRounds, runId: run.id });
    const d: WakeMetricsReadDiagnostics = read.diagnostics;
    orphanRows += d.orphanRows;
    duplicateRows += d.duplicateWakeIds;
    malformedLines += d.malformedLines;
    tornTails += d.tornTail;
    overLongLines += d.overLongLines;
    if (d.truncatedRead) truncatedReads++;

    if (d.missingFile) {
      legacyRuns++;
      legacyRounds += distinctRounds.size;
      continue;
    }

    const rowRounds = new Set<number>();
    for (const row of read.rows) {
      keptRows.push(row);
      const m = row.wakeId.match(/:(\d+)$/);
      const round = m ? Number(m[1]) : NaN;
      if (Number.isFinite(round)) {
        rowRounds.add(round);
        roundsWithRow.add(`${run.id}:${round}`);
      }
      if (row.attempt === 0) attemptZero++;
      reasonCounts[row.reason] = (reasonCounts[row.reason] ?? 0) + 1;
      if (row.durationMs !== undefined) duration.push(row.durationMs);
      if (row.contextBuildMs !== undefined) contextBuild.push(row.contextBuildMs);
      if (row.runtimeMs !== undefined) runtime.push(row.runtimeMs);
      if (row.contextBytes !== undefined) contextBytes.push(row.contextBytes);
      if (row.contextSources) {
        for (const s of PROMPT_SOURCES) sourceVals[s].push(row.contextSources[s]);
      }
      if (row.outcome === "success") success++;
      else failed++;
      if (row.cancelled) cancelled++;
    }

    for (const round of distinctRounds) {
      if (rowRounds.has(round)) continue;
      const rec = wakeRounds.find((w) => w.round === round);
      if (rec?.interrupted) interruptedWithoutRow++;
      else otherMissingRounds++;
    }
  }

  const bytesBySource = emptySourceStats();
  for (const s of PROMPT_SOURCES) bytesBySource[s] = sampleStat(sourceVals[s]);

  const coveragePct = denominatorRounds > 0 ? (roundsWithRow.size / denominatorRounds) * 100 : null;

  return {
    runsSelected: input.runs.length,
    skipped: input.skipped,
    inFlight: input.inFlight,
    totalWakes: keptRows.length,
    distinctRoundsWithRow: roundsWithRow.size,
    attemptZeroCount: attemptZero,
    reasonCounts,
    durationMs: sampleStat(duration),
    contextBuildMs: sampleStat(contextBuild),
    runtimeMs: sampleStat(runtime),
    contextBytes: sampleStat(contextBytes),
    bytesBySource,
    outcomes: { success, failed, blocked: null, cancelled },
    tokens: {
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      note: "not collected in Phase 1",
    },
    coverage: {
      denominatorRounds,
      roundsWithRow: roundsWithRow.size,
      legacyRuns,
      legacyRounds,
      interruptedWithoutRow,
      otherMissingRounds,
      orphanRows,
      duplicateRows,
      malformedLines,
      tornTails,
      overLongLines,
      truncatedReads,
      coveragePct,
    },
    coverageNote: COVERAGE_NOTE,
  };
}

function fmtSample(label: string, s: SampleStat, unit = ""): string {
  if (s.n === 0) return `${label}  n/a (n=0)`;
  const avg = s.average === null ? "n/a" : String(Math.round(s.average * 1000) / 1000);
  const tot = s.total === null ? "n/a" : String(s.total);
  return `${label}  total ${tot}${unit}  avg ${avg}${unit}  n=${s.n}`;
}

function fmtPct(n: number | null): string {
  if (n === null) return "n/a";
  return `${Math.round(n * 10) / 10}%`;
}

/** Traditional Chinese labels; English field names where existing eval output keeps them. */
export function formatWakes(report: WakeEvalReport): string {
  if (report.runsSelected === 0) {
    const lines = ["無資料"];
    if (report.skipped > 0) lines.push(`略過 ${report.skipped} 個無法讀取的 run`);
    if (report.inFlight > 0) lines.push(`${report.inFlight} 個進行中，未計入`);
    lines.push(report.coverageNote);
    return lines.join("\n");
  }

  const lines: string[] = [];
  lines.push(`runs ${report.runsSelected}  wakes(attempts) ${report.totalWakes}  distinct rounds(with row) ${report.distinctRoundsWithRow}`);
  lines.push(`attempt==0  ${report.attemptZeroCount}`);
  const reasons = Object.keys(report.reasonCounts)
    .sort()
    .map((k) => `${k}=${report.reasonCounts[k]}`)
    .join("  ");
  lines.push(`reason  ${reasons || "(none)"}`);
  lines.push(fmtSample("durationMs", report.durationMs, "ms"));
  lines.push(fmtSample("contextBuildMs", report.contextBuildMs, "ms"));
  lines.push(fmtSample("runtimeMs", report.runtimeMs, "ms"));
  lines.push(fmtSample("contextBytes", report.contextBytes));
  for (const s of PROMPT_SOURCES) {
    lines.push(fmtSample(`contextSources.${s}`, report.bytesBySource[s]));
  }
  lines.push(
    `outcome  success=${report.outcomes.success}  failed=${report.outcomes.failed}  cancelled=${report.outcomes.cancelled}  blocked=n/a (not classified in Phase 1)`,
  );
  lines.push(`tokens  input/output/cachedInput=n/a (${report.tokens.note})`);
  const c = report.coverage;
  lines.push(
    `coverage  ${fmtPct(c.coveragePct)}  roundsWithRow=${c.roundsWithRow}/${c.denominatorRounds}  legacyRuns=${c.legacyRuns} (rounds ${c.legacyRounds})  interruptedWithoutRow=${c.interruptedWithoutRow}  otherMissing=${c.otherMissingRounds}`,
  );
  lines.push(
    `diagnostics  orphans=${c.orphanRows}  duplicates=${c.duplicateRows}  malformed=${c.malformedLines}  tornTails=${c.tornTails}  overLong=${c.overLongLines}  truncatedReads=${c.truncatedReads}`,
  );
  if (report.skipped > 0) lines.push(`略過 ${report.skipped} 個無法讀取的 run`);
  if (report.inFlight > 0) lines.push(`${report.inFlight} 個進行中，未計入`);
  lines.push(report.coverageNote);
  return lines.join("\n");
}

/** Select the n most recent runs (EvalRun is oldest-first). */
export function takeRecentRuns(runs: EvalRun[], window: number | undefined): EvalRun[] {
  if (window === undefined) return runs;
  if (window >= runs.length) return runs;
  return runs.slice(runs.length - window);
}

/**
 * Resolve `--run id` against finished runs. Throws a clear Error for CLI `fail()` when the id is unknown
 * or still in flight (in-flight runs are excluded from `loaded.runs`).
 */
export function pickEvalRunById(loaded: { runs: EvalRun[] }, id: string): EvalRun {
  const found = loaded.runs.find((r) => r.id === id);
  if (found) return found;
  throw new Error(`Unknown or in-flight run id: ${id}. Use a finished run id from status, or omit --run.`);
}
