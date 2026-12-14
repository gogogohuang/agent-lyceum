/**
 * `eval wakes` aggregates (issue #209 Phase 1 / PR-C). Pure load/aggregate/format — the CLI only wires them.
 * Coverage is measured against recorded `state.wakes` (not against live execution). Persistence is best-effort:
 * a crash between state save and metrics append leaves a gap; there is no fsync and no atomicity claim.
 *
 * Aggregation is incremental: each row updates totals/counts then is discarded (memory does not grow with row count).
 */
import type { EvalRun } from "./eval-metrics.js";
import type { PromptSource } from "./prompt.js";
import {
  readWakeMetricsForRun,
  roundFromWakeId,
  type WakeMetricsReadDiagnostics,
  type WakeMetricsReadResult,
} from "./wake-metrics-read.js";
import { TOKEN_FIELDS, type TokenField, type WakeMetricRow } from "./wake-metrics.js";
import type { WakeSkipReason } from "./wake-skip.js";
import { WAKE_SKIP_REASONS } from "./wake-skip.js";

const PROMPT_SOURCES: readonly PromptSource[] = ["protocol", "persona", "project", "memory", "mailbox", "redo"];

/** Bound how many unreadable (runId, code) pairs we keep for the report. */
const UNREADABLE_ERROR_CAP = 32;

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

export interface TokenStat extends SampleStat {
  /** Kept rows (attempts) in scope. */
  attempts: number;
  /** True only when `total` covers every attempt: n == attempts and no attempt is missing from the metrics. */
  complete: boolean;
}

export type TokenStats = Record<TokenField, TokenStat>;

export interface WakeCoverage {
  /** Distinct rounds in state.wakes across selected finished runs (denominator). */
  denominatorRounds: number;
  /** Distinct state rounds that have at least one kept metrics row. */
  roundsWithRow: number;
  /** Distinct rounds belonging to runs that have a readable metrics file (instrumented). */
  roundsInInstrumentedRuns: number;
  /** Runs with no wake-metrics.jsonl at all (ENOENT). */
  legacyRuns: number;
  /** Distinct rounds belonging to legacy runs. */
  legacyRounds: number;
  /** Runs whose metrics path exists but could not be read as a regular file. */
  unreadableFiles: number;
  /** Distinct rounds belonging to unreadable runs (not legacy, not covered). */
  unreadableRounds: number;
  /** Bounded list of (run id, error code) for unreadable files. */
  unreadableErrors: Array<{ runId: string; code: string }>;
  /** WakeRecords with error === "interrupted" and no kept row for that round. */
  interruptedWithoutRow: number;
  /** Other state rounds with no kept row (gap / write failure), excluding interrupted, legacy, and unreadable. */
  otherMissingRounds: number;
  orphanRows: number;
  duplicateRows: number;
  malformedLines: number;
  invalidRows: number;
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
  /** #211; n/a when no row carries the field (pre-#211). */
  contextBytesBeforeSelection: SampleStat;
  /** Mean count of excluded context item refs per row that has `excludedContext`. */
  excludedContextItems: SampleStat;
  bytesBySource: Record<PromptSource, SourceBytesStat>;
  /** #213 S3 Context Resolver; rows without the field do not contribute (n/a when n=0). */
  contextResolution: {
    /** Count of resolutions (rows with non-empty providers), not attempt rows. */
    wakesWithResolution: number;
    outcomesByProvider: Record<string, { resolved: number; unavailable: number; ambiguous: number }>;
    providerDurationMs: SampleStat;
    factBytes: SampleStat;
    /** Always null — no adapter reports tool-call counts. */
    toolCalls: null;
    /** Always null — no adapter reports LLM-inference counts. */
    llmInferences: null;
    note: string;
  };
  outcomes: {
    success: number;
    failed: number;
    /** Phase 1 never produces blocked — always null with note. */
    blocked: null;
    cancelled: number;
  };
  tokens: TokenStats & {
    /** Keyed by the row's runtime; `unknown` for rows that do not record one. */
    byRuntime: Record<string, TokenStats & { attempts: number }>;
    note: string;
  };
  coverage: WakeCoverage;
  coverageNote: string;
  /** Deduplicated wake-skip rows; always present (zeros when none). Not counted in totalWakes. */
  skips: {
    total: number;
    byReason: Record<WakeSkipReason, number>;
  };
}

interface AccSample {
  total: number;
  n: number;
}

function toStat(a: AccSample): SampleStat {
  if (a.n === 0) return { total: null, average: null, n: 0 };
  return { total: a.total, average: a.total / a.n, n: a.n };
}

function emptyAcc(): AccSample {
  return { total: 0, n: 0 };
}

function emptySkipByReason(): Record<WakeSkipReason, number> {
  return {
    "no-actionable-work": 0,
    "already-running": 0,
    "already-processed": 0,
  };
}

function addSample(a: AccSample, v: number): void {
  a.total += v;
  a.n++;
}

function emptySourceAcc(): Record<PromptSource, AccSample> {
  const out = {} as Record<PromptSource, AccSample>;
  for (const s of PROMPT_SOURCES) out[s] = emptyAcc();
  return out;
}

export const COVERAGE_NOTE =
  "Coverage is measured against recorded wake state (state.wakes). A crash between state save and metrics append can leave gaps; persistence is best-effort (no fsync, not atomic).";

export const TOKENS_NOTE =
  "input = input not read from cache (claude also excludes cache writes; codex cache writes are recorded when reported and may be included in codex input, unverified). Runtimes count tokens differently: compare per runtime. A partial total is a lower bound. No savings are implied.";

interface TokenAcc {
  attempts: number;
  fields: Record<TokenField, AccSample>;
}

function emptyTokenAcc(): TokenAcc {
  const fields = {} as Record<TokenField, AccSample>;
  for (const f of TOKEN_FIELDS) fields[f] = emptyAcc();
  return { attempts: 0, fields };
}

function addTokens(a: TokenAcc, row: WakeMetricRow): void {
  a.attempts++;
  for (const f of TOKEN_FIELDS) {
    const v = row[f];
    if (v !== undefined) addSample(a.fields[f], v);
  }
}

function toTokenStats(a: TokenAcc, allAttemptsKept: boolean): TokenStats {
  const out = {} as TokenStats;
  for (const f of TOKEN_FIELDS) {
    const s = toStat(a.fields[f]);
    out[f] = { ...s, attempts: a.attempts, complete: allAttemptsKept && s.n > 0 && s.n === a.attempts };
  }
  return out;
}

export const LEGACY_COVERAGE_HINT =
  "Legacy rounds count as not covered. For an instrumented-only picture compare roundsWithRow to roundsInInstrumentedRuns.";

export const CONTEXT_RESOLUTION_NOTE =
  "No cache fields (S2 not implemented). toolCalls and llmInferences are n/a — no adapter reports them.";

export interface AggregateWakeMetricsInput {
  runs: EvalRun[];
  skipped: number;
  inFlight: number;
}

function emptyProviderOutcomes(): { resolved: number; unavailable: number; ambiguous: number } {
  return { resolved: 0, unavailable: 0, ambiguous: 0 };
}

function applyRow(
  row: WakeMetricRow,
  acc: {
    totalWakes: { n: number };
    attemptZero: { n: number };
    reasonCounts: Map<string, number>;
    duration: AccSample;
    contextBuild: AccSample;
    runtime: AccSample;
    contextBytes: AccSample;
    contextBytesBeforeSelection: AccSample;
    excludedContextItems: AccSample;
    sourceAcc: Record<PromptSource, AccSample>;
    success: { n: number };
    failed: { n: number };
    cancelled: { n: number };
    wakesWithResolution: { n: number };
    resolutionFactBytes: AccSample;
    providerDuration: AccSample;
    tokensByRuntime: Map<string, TokenAcc>;
    tokens: TokenAcc;
    outcomesByProvider: Map<string, { resolved: number; unavailable: number; ambiguous: number }>;
  },
): void {
  acc.totalWakes.n++;
  addTokens(acc.tokens, row);
  const runtimeKey = row.runtime ?? "unknown";
  let runtimeAcc = acc.tokensByRuntime.get(runtimeKey);
  if (!runtimeAcc) {
    runtimeAcc = emptyTokenAcc();
    acc.tokensByRuntime.set(runtimeKey, runtimeAcc);
  }
  addTokens(runtimeAcc, row);
  if (row.attempt === 0) acc.attemptZero.n++;
  acc.reasonCounts.set(row.reason, (acc.reasonCounts.get(row.reason) ?? 0) + 1);
  if (row.durationMs !== undefined) addSample(acc.duration, row.durationMs);
  if (row.contextBuildMs !== undefined) addSample(acc.contextBuild, row.contextBuildMs);
  if (row.runtimeMs !== undefined) addSample(acc.runtime, row.runtimeMs);
  if (row.contextBytes !== undefined) addSample(acc.contextBytes, row.contextBytes);
  if (row.contextBytesBeforeSelection !== undefined) {
    addSample(acc.contextBytesBeforeSelection, row.contextBytesBeforeSelection);
  }
  if (row.excludedContext !== undefined) addSample(acc.excludedContextItems, row.excludedContext.length);
  if (row.contextSources) {
    for (const s of PROMPT_SOURCES) addSample(acc.sourceAcc[s], row.contextSources[s]);
  }
  if (row.contextResolution !== undefined) {
    // wakesWithResolution = resolutions (rows that recorded providers), not every attempt row.
    if (row.contextResolution.providers.length > 0) acc.wakesWithResolution.n++;
    addSample(acc.resolutionFactBytes, row.contextResolution.factBytes);
    for (const p of row.contextResolution.providers) {
      let bucket = acc.outcomesByProvider.get(p.provider);
      if (!bucket) {
        bucket = emptyProviderOutcomes();
        acc.outcomesByProvider.set(p.provider, bucket);
      }
      bucket[p.outcome]++;
      if (p.durationMs !== undefined) addSample(acc.providerDuration, p.durationMs);
    }
  }
  if (row.outcome === "success") acc.success.n++;
  else acc.failed.n++;
  if (row.cancelled) acc.cancelled.n++;
}

/**
 * Readable sidecar whose only kept lines are valid `wake-skip` rows (no wake row, orphan,
 * invalid/malformed/unknown-kind line, torn tail, over-long line, or truncated read).
 * Classified like a missing file for coverage; skips are still counted by the caller.
 */
function isSkipOnlySidecar(read: WakeMetricsReadResult): boolean {
  if (read.skips.length < 1) return false;
  if (read.rows.length > 0 || read.orphans.length > 0) return false;
  const d = read.diagnostics;
  if (d.malformedLines > 0 || d.invalidRows > 0 || d.tornTail > 0 || d.unknownKind > 0) return false;
  // Over-long / truncated content is another non-skip line class; keep those runs instrumented.
  if (d.overLongLines > 0 || d.truncatedRead) return false;
  return true;
}

/**
 * Aggregate wake metrics for the selected finished runs. Uses `runDir` / `wakeRounds` when present
 * (filled by `loadEvalRuns`); otherwise skips metrics for that run.
 * Rows are not retained after their contribution is recorded.
 */
export function aggregateWakeMetrics(input: AggregateWakeMetricsInput): WakeEvalReport {
  const reasonCounts = new Map<string, number>();
  const duration = emptyAcc();
  const contextBuild = emptyAcc();
  const runtime = emptyAcc();
  const contextBytes = emptyAcc();
  const contextBytesBeforeSelection = emptyAcc();
  const excludedContextItems = emptyAcc();
  const sourceAcc = emptySourceAcc();
  const success = { n: 0 };
  const failed = { n: 0 };
  const cancelled = { n: 0 };
  const attemptZero = { n: 0 };
  const totalWakes = { n: 0 };
  /** Per run-directory key so two dirs that share a state run id cannot collapse each other. */
  const roundsWithRow = new Set<string>();

  let legacyRuns = 0;
  let legacyRounds = 0;
  let unreadableFiles = 0;
  let unreadableRounds = 0;
  const unreadableErrors: Array<{ runId: string; code: string }> = [];
  let interruptedWithoutRow = 0;
  let otherMissingRounds = 0;
  let orphanRows = 0;
  let duplicateRows = 0;
  let malformedLines = 0;
  let invalidRows = 0;
  let tornTails = 0;
  let overLongLines = 0;
  let truncatedReads = 0;
  let denominatorRounds = 0;
  let roundsInInstrumentedRuns = 0;
  const skipByReason = emptySkipByReason();
  let skipTotal = 0;
  const wakesWithResolution = { n: 0 };
  const resolutionFactBytes = emptyAcc();
  const providerDuration = emptyAcc();
  const outcomesByProvider = new Map<string, { resolved: number; unavailable: number; ambiguous: number }>();

  const tokens = emptyTokenAcc();
  const tokensByRuntime = new Map<string, TokenAcc>();

  const rowAcc = {
    tokens,
    tokensByRuntime,
    totalWakes,
    attemptZero,
    reasonCounts,
    duration,
    contextBuild,
    runtime,
    contextBytes,
    contextBytesBeforeSelection,
    excludedContextItems,
    sourceAcc,
    success,
    failed,
    cancelled,
    wakesWithResolution,
    resolutionFactBytes,
    providerDuration,
    outcomesByProvider,
  };

  for (const run of input.runs) {
    const wakeRounds = run.wakeRounds ?? [];
    // Index recorded rounds once per run (and keep first-seen interruption flag on conflicts).
    const roundInterrupted = new Map<number, boolean>();
    for (const w of wakeRounds) {
      if (!roundInterrupted.has(w.round)) roundInterrupted.set(w.round, w.interrupted === true);
    }
    const distinctRounds = roundInterrupted;
    denominatorRounds += distinctRounds.size;

    if (!run.runDir) {
      legacyRuns++;
      legacyRounds += distinctRounds.size;
      continue;
    }

    const knownRounds = new Set(distinctRounds.keys());
    const read = readWakeMetricsForRun(run.runDir, { knownRounds, runId: run.id });
    const d: WakeMetricsReadDiagnostics = read.diagnostics;
    orphanRows += d.orphanRows;
    duplicateRows += d.duplicateWakeIds;
    malformedLines += d.malformedLines;
    invalidRows += d.invalidRows;
    tornTails += d.tornTail;
    overLongLines += d.overLongLines;
    if (d.truncatedRead) truncatedReads++;

    if (d.missingFile) {
      legacyRuns++;
      legacyRounds += distinctRounds.size;
      continue;
    }

    if (d.unreadable) {
      unreadableFiles++;
      unreadableRounds += distinctRounds.size;
      if (unreadableErrors.length < UNREADABLE_ERROR_CAP) {
        unreadableErrors.push({ runId: run.id, code: d.unreadableCode ?? "unknown" });
      }
      continue;
    }

    for (const skip of read.skips) {
      skipTotal++;
      skipByReason[skip.reason]++;
    }

    // Skip-only sidecar (valid wake-skip rows, no other line of any kind): same coverage
    // class as a missing file. Spec 33: skips do not enter coverage / instrumentation.
    if (isSkipOnlySidecar(read)) {
      legacyRuns++;
      legacyRounds += distinctRounds.size;
      continue;
    }

    roundsInInstrumentedRuns += distinctRounds.size;

    const rowRounds = new Set<number>();
    const dirKey = run.runDir;
    for (const row of read.rows) {
      const round = roundFromWakeId(row.wakeId, run.id);
      if (round !== undefined) {
        rowRounds.add(round);
        roundsWithRow.add(`${dirKey}:${round}`);
      }
      applyRow(row, rowAcc);
    }
    // Drop row objects — read.rows goes out of scope after this iteration.

    for (const [round, interrupted] of distinctRounds) {
      if (rowRounds.has(round)) continue;
      if (interrupted) interruptedWithoutRow++;
      else otherMissingRounds++;
    }
  }

  const bytesBySource = {} as Record<PromptSource, SourceBytesStat>;
  for (const s of PROMPT_SOURCES) bytesBySource[s] = toStat(sourceAcc[s]);

  const coveragePct = denominatorRounds > 0 ? (roundsWithRow.size / denominatorRounds) * 100 : null;

  const reasonOut: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [k, v] of reasonCounts) reasonOut[k] = v;

  // A total is complete only if no attempt can be missing from the kept rows.
  const allAttemptsKept =
    input.skipped === 0 &&
    roundsWithRow.size === denominatorRounds &&
    orphanRows + malformedLines + invalidRows + tornTails + overLongLines + truncatedReads === 0;
  const byRuntime: Record<string, TokenStats & { attempts: number }> = Object.create(null) as Record<
    string,
    TokenStats & { attempts: number }
  >;
  for (const [runtime, a] of tokensByRuntime) byRuntime[runtime] = { ...toTokenStats(a, allAttemptsKept), attempts: a.attempts };

  return {
    runsSelected: input.runs.length,
    skipped: input.skipped,
    inFlight: input.inFlight,
    totalWakes: totalWakes.n,
    distinctRoundsWithRow: roundsWithRow.size,
    attemptZeroCount: attemptZero.n,
    reasonCounts: reasonOut,
    durationMs: toStat(duration),
    contextBuildMs: toStat(contextBuild),
    runtimeMs: toStat(runtime),
    contextBytes: toStat(contextBytes),
    contextBytesBeforeSelection: toStat(contextBytesBeforeSelection),
    excludedContextItems: toStat(excludedContextItems),
    bytesBySource,
    contextResolution: (() => {
      const byProvider: Record<string, { resolved: number; unavailable: number; ambiguous: number }> =
        Object.create(null) as Record<string, { resolved: number; unavailable: number; ambiguous: number }>;
      for (const [name, counts] of outcomesByProvider) byProvider[name] = counts;
      return {
        wakesWithResolution: wakesWithResolution.n,
        outcomesByProvider: byProvider,
        providerDurationMs: toStat(providerDuration),
        factBytes: toStat(resolutionFactBytes),
        toolCalls: null,
        llmInferences: null,
        note: CONTEXT_RESOLUTION_NOTE,
      };
    })(),
    outcomes: { success: success.n, failed: failed.n, blocked: null, cancelled: cancelled.n },
    tokens: { ...toTokenStats(tokens, allAttemptsKept), byRuntime, note: TOKENS_NOTE },
    coverage: {
      denominatorRounds,
      roundsWithRow: roundsWithRow.size,
      roundsInInstrumentedRuns,
      legacyRuns,
      legacyRounds,
      unreadableFiles,
      unreadableRounds,
      unreadableErrors,
      interruptedWithoutRow,
      otherMissingRounds,
      orphanRows,
      duplicateRows,
      malformedLines,
      invalidRows,
      tornTails,
      overLongLines,
      truncatedReads,
      coveragePct,
    },
    coverageNote: COVERAGE_NOTE,
    skips: { total: skipTotal, byReason: skipByReason },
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

function fmtTokens(prefix: string, stats: TokenStats): string[] {
  return TOKEN_FIELDS.map((f) => {
    const s = stats[f];
    const label = `${prefix}.${f.replace("Tokens", "")}`;
    if (s.n === 0) return `${label}  n/a (n=0/${s.attempts} attempts)`;
    return `${label}  total ${s.total}  n=${s.n}/${s.attempts} attempts${s.complete ? "" : "  (partial)"}`;
  });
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
  lines.push(
    `skips  total=${report.skips.total}  ${WAKE_SKIP_REASONS.map((r) => `${r}=${report.skips.byReason[r]}`).join("  ")}`,
  );
  lines.push(fmtSample("durationMs", report.durationMs, "ms"));
  lines.push(fmtSample("contextBuildMs", report.contextBuildMs, "ms"));
  lines.push(fmtSample("runtimeMs", report.runtimeMs, "ms"));
  lines.push(fmtSample("contextBytes", report.contextBytes));
  lines.push(fmtSample("contextBytesBeforeSelection", report.contextBytesBeforeSelection));
  lines.push(fmtSample("excludedContextItems", report.excludedContextItems));
  for (const s of PROMPT_SOURCES) {
    lines.push(fmtSample(`contextSources.${s}`, report.bytesBySource[s]));
  }
  const cr = report.contextResolution;
  if (cr.wakesWithResolution === 0) {
    lines.push("contextResolution  n/a (n=0)");
  } else {
    lines.push(
      `contextResolution  wakesWithResolution=${cr.wakesWithResolution}  ${fmtSample("factBytes", cr.factBytes)}`,
    );
    lines.push(fmtSample("contextResolution.providerDurationMs", cr.providerDurationMs, "ms"));
    for (const name of Object.keys(cr.outcomesByProvider).sort()) {
      const o = cr.outcomesByProvider[name]!;
      lines.push(
        `contextResolution.${name}  resolved=${o.resolved}  unavailable=${o.unavailable}  ambiguous=${o.ambiguous}`,
      );
    }
  }
  lines.push(`contextResolution  toolCalls=n/a  llmInferences=n/a (${cr.note})`);
  lines.push(
    `outcome  success=${report.outcomes.success}  failed=${report.outcomes.failed}  cancelled=${report.outcomes.cancelled}  blocked=n/a (not classified in Phase 1)`,
  );
  lines.push(...fmtTokens("tokens", report.tokens));
  const runtimes = Object.keys(report.tokens.byRuntime).sort();
  if (runtimes.length > 1) {
    lines.push(`tokens  mixed runtimes (${runtimes.join(", ")}): totals above are not comparable across them`);
  }
  for (const r of runtimes) lines.push(...fmtTokens(`tokens[${r}]`, report.tokens.byRuntime[r]!));
  lines.push(`tokens  note: ${report.tokens.note}`);
  const c = report.coverage;
  lines.push(
    `coverage  ${fmtPct(c.coveragePct)}  roundsWithRow=${c.roundsWithRow}/${c.denominatorRounds}  roundsInInstrumentedRuns=${c.roundsInInstrumentedRuns}  legacyRuns=${c.legacyRuns} (rounds ${c.legacyRounds})  unreadableFiles=${c.unreadableFiles} (rounds ${c.unreadableRounds})  interruptedWithoutRow=${c.interruptedWithoutRow}  otherMissing=${c.otherMissingRounds}`,
  );
  if (c.legacyRuns > 0) lines.push(LEGACY_COVERAGE_HINT);
  lines.push(
    `diagnostics  orphans=${c.orphanRows}  duplicates=${c.duplicateRows}  malformed=${c.malformedLines}  invalidRows=${c.invalidRows}  tornTails=${c.tornTails}  overLong=${c.overLongLines}  truncatedReads=${c.truncatedReads}`,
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
