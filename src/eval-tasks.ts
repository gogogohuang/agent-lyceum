/**
 * `eval tasks` (issue #274): cost and delivery quality per task, from what finished runs already recorded.
 * Read-only and deterministic. One run is one task (a follow-up reopens the same run). Nothing is inferred
 * from names: a value the run did not record is `unknown` or n/a, never 0 or a success.
 */
import { isDeepStrictEqual } from "node:util";
import { comparisons, learning, type Observations } from "./eval-observations.js";
import type { ResolvedProject } from "./config.js";
import type { CheckCounts as Checks } from "./review-evidence.js";
import { delivery, deliverySummary, trace } from "./eval-delivery.js";
import { type Spread, type TaskTotals, taskTotals } from "./eval-performance.js";
import { readEvalSnapshot } from "./eval-snapshot.js";
import { checkRecovery } from "./recovery.js";
import path from "node:path";
import type { Verdict } from "./attribution.js";
import { pickEvalRunById } from "./eval-wakes.js";
import type { EvalRun } from "./eval-metrics.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { REVIEW_PENDING_MARKERS } from "./review-gate.js";
import { historicalSoloEvidence, type GateOutcome, type GateOutcomeReason } from "./review-facts.js";
import { collectRequirements, inputDigest } from "./review-input.js";
import { deliveryEntries, independentSoloReviewer, type LedgerEntry, readLedger } from "./review-ledger.js";
import { activeRoundOverride, type RoundOverride } from "./round-limit.js";
import { loadRunState, outcomeOf, roundsLabel, type RunState } from "./run-store.js";
import { readWakeMetricsForRun, roundFromWakeId, type WakeMetricsReadDiagnostics } from "./wake-metrics-read.js";
import { TOKEN_FIELDS, type TokenField, type WakeMetricRow } from "./wake-metrics.js";

/** How many run ids each "look at these" list holds. */
const LOOK_LIMIT = 3;
/** Read cap for one log file; the default `log_max_bytes` is 8 MiB. */
const LOG_LIMIT = 16 * 1024 * 1024;
/** `log.jsonl` events written when a `done` report was sent back to the lead. */
const SENT_BACK_EVENTS: ReadonlySet<string> = new Set(["done-rejected", "verify-rejected"]);

export interface TokenSum {
  /** Sum over the attempts that reported the value; null when none did. */
  total: number | null;
  n: number;
}
export type RuntimeTokens = Record<TokenField, TokenSum> & { attempts: number };
/** Keyed by runtime: runtimes count tokens differently, so they are never added together. */
export type TokensByRuntime = Record<string, RuntimeTokens>;

export type VerificationStatus = "pass" | "fail" | "unknown";
export type ReviewStatus = Verdict | "pending" | "unknown";
/** What `review gate` would answer now; `n/a` when the ledger has no review of the run. */
export type GateStatus = "passed" | "rejected" | "unknown" | "n/a";

function recoveryStatus(dir: string, state: RunState) {
  try {
    if (!state.recovery) return { status: "missing" as const };
    return { status: "present" as const, history: trace(checkRecovery(dir, state)) };
  } catch {
    return { status: "invalid" as const };
  }
}

export interface TaskRow {
  pipeline?: {
    rounds: number | null;
    stopReason: string;
    needsHumanReview: boolean | null;
    currentHead: "reviewed" | "unreviewed" | "unknown";
    reviewsUsed: number | null;
    budgetScope: "delivery" | "legacy-run";
    changesRequested: number | null;
    historicalVerdicts: Verdict[];
  };
  delivery: ReturnType<typeof delivery>;
  /** Cost from launch to the last review, for the product baseline (#274). */
  totals: TaskTotals;
  classification: { playbook: string; fallback: string | null; model: string | null } | null;
  stages: { stage: string; ok?: boolean | null; runtime?: string | null; round: number; attempt: string | null; head: string | null; durationMs: number | null; tokens: TokensByRuntime }[];
  recovery?: "present" | "missing" | "invalid";
  id: string;
  name?: string;
  mode: "solo" | "team";
  runtimes: string[];
  modelCoverageComplete: boolean;
  conflictingReviewIds: string[];
  startedAt?: string;
  endedAt?: string;
  elapsedMs: number | null;
  /** A reopened run's elapsed time includes the wait between follow-ups. */
  elapsedIncludesIdle: boolean;
  outcome: string;
  endReason: string;
  /** `limit` is the round the run stops at (0 = none); `source` says whether the project or a `--max-rounds` set it. `overrides`: every one given. */
  roundLimit: { rounds: number; limit: number; source: "project" | "run"; overrides: RoundOverride[] };
  attempts: number;
  failedAttempts: number;
  fallbacks: number;
  interrupted: number;
  /** `count` is null when there are no metrics rows; otherwise it covers `rows` of `attempts`. */
  retries: { count: number | null; rows: number };
  reopens: number;
  verifyFailures: number;
  changesRequested: number;
  /** Times work was sent back: rejected `done` reports in the run log plus `changes_requested`; null without a log. */
  sentBack: number | null;
  doneRejections: number;
  verification: VerificationStatus;
  review: ReviewStatus;
  historical: {
    verification: VerificationStatus;
    review: ReviewStatus;
    pipeline: NonNullable<RunState["review"]> | "unknown";
    checks: Checks | null;
  };
  gate: GateStatus;
  gateDetail?: string;
  gateReason?: GateOutcomeReason;
  tokens: TokensByRuntime;
  /** Usage of this run's `review submit` reviews, by reviewer runtime; never added to `tokens`. */
  reviewTokens: TokensByRuntime;
  /** Set when the ledger has reviews of this run: refused, failed and fallback attempts are not recorded there. */
  reviewCost?: "partial";
}

export interface OutputRank {
  id: string;
  output: number;
  /** `n` of this runtime's `attempts` reported output tokens. */
  n: number;
  attempts: number;
}

/** What the metrics reader set aside, so that a short total can be explained. */
export interface MetricsDiagnostics {
  orphanRows: number;
  duplicateRows: number;
  badLines: number;
  truncatedReads: number;
  unreadableFiles: number;
  /** 1 when the review ledger has a line that does not parse. */
  ledgerCorrupt: number;
}

export type ReviewRunRow = TaskRow & { link: "unlinked" };

interface PassCount {
  passed: number;
  /** Tasks with a final result; `total - determined` are pending or unknown. */
  determined: number;
  total: number;
}

export interface TaskReport {
  comparison: ReturnType<typeof comparisons>;
  learning?: ReturnType<typeof learning>;
  tasks: TaskRow[];
  /** Review-only runs. Nothing records which implementation run they reviewed, so they stay separate. */
  reviewRuns: ReviewRunRow[];
  tidyRuns: number;
  skipped: number;
  inFlight: number;
  /** Why the review ledger could not be read (an error code); every review is `unknown` then. */
  ledgerError?: string;
  period: { from: string; to: string } | null;
  diagnostics: MetricsDiagnostics;
  summary: {
    tasks: number;
    delivery: ReturnType<typeof deliverySummary>;
    outcomes: Record<string, number>;
    verification: Record<VerificationStatus, number>;
    review: Record<ReviewStatus, number>;
    gate: Record<GateStatus, number>;
    gateRejections: { reason: GateOutcomeReason; detail: string; count: number }[];
    historical: {
      verification: Record<VerificationStatus, number>;
      review: Record<ReviewStatus, number>;
      pipeline: Record<TaskRow["historical"]["pipeline"], number>;
    };
    verificationPass: PassCount;
    reviewPass: PassCount;
    tokens: TokensByRuntime;
    reviewRunTokens: TokensByRuntime;
    ledgerReviewTokens: TokensByRuntime;
    look: { highestOutput: Record<string, OutputRank[]>; mostReturned: string[]; failedOrInterrupted: string[] };
  };
}

function emptyTokens(): RuntimeTokens {
  const out = { attempts: 0 } as RuntimeTokens;
  for (const f of TOKEN_FIELDS) out[f] = { total: null, n: 0 };
  return out;
}

function addSum(into: TokenSum, total: number, n: number): void {
  into.total = (into.total ?? 0) + total;
  into.n += n;
}

const STATE_FIELD: Partial<Record<TokenField, "output_tokens" | "cache_read_tokens" | "cache_write_tokens">> = {
  outputTokens: "output_tokens",
  cacheReadTokens: "cache_read_tokens",
  cacheWriteTokens: "cache_write_tokens",
};

function sumsFor(tokens: TokensByRuntime, runtime: string): RuntimeTokens {
  const found = tokens[runtime];
  if (found) return found;
  const made = emptyTokens();
  tokens[runtime] = made;
  return made;
}

/** One attempt per round: the metrics row when it has the value, else the wake record (which has no input tokens). */
export function attemptTokens(wakes: RunState["wakes"], rowBy: Map<number, WakeMetricRow>): TokensByRuntime {
  const out: TokensByRuntime = {};
  for (const w of wakes) {
    const r = rowBy.get(w.round);
    const sums = sumsFor(out, r?.runtime ?? w.runtime ?? "unknown");
    sums.attempts++;
    for (const f of TOKEN_FIELDS) {
      const stateField = STATE_FIELD[f];
      const v = r?.[f] ?? (stateField ? w[stateField] : undefined);
      if (typeof v === "number") addSum(sums[f], v, 1);
    }
  }
  return out;
}

function mergeTokens(all: TokensByRuntime[]): TokensByRuntime {
  const out: TokensByRuntime = {};
  for (const tokens of all) {
    for (const [runtime, t] of Object.entries(tokens)) {
      const sums = sumsFor(out, runtime);
      sums.attempts += t.attempts;
      for (const f of TOKEN_FIELDS) if (t[f].total !== null) addSum(sums[f], t[f].total, t[f].n);
    }
  }
  return out;
}

/**
 * Whether a reviewer's verdict is known to be an independent one: files were integrated by someone, and the
 * reviewer ran on a runtime none of those authors ran on. Anything not recorded makes it unconfirmed.
 */
function independentReviewer(s: RunState, since: string, runtimeOf: (w: RunState["wakes"][number]) => string | undefined): (reviewer: string) => boolean {
  const runtimes = (agent: string): (string | undefined)[] => (s.wakes ?? []).filter((w) => w.agent === agent && w.at >= since && w.error !== "interrupted").map(runtimeOf);
  const authors = (s.implementers ?? []).filter((i) => !since || (i.at !== undefined && i.at >= since)).map((i) => runtimes(i.agent));
  const known = authors.length > 0 && authors.every((a) => a.length > 0 && a.every((r) => r !== undefined));
  const used = new Set(authors.flat());
  return (reviewer) => {
    const mine = runtimes(reviewer);
    return known && mine.length > 0 && mine.every((r) => r !== undefined && !used.has(r));
  };
}

const delivered = (s: RunState): boolean => s.outcome === "completed" && s.end_reason === "done";

/**
 * The last verify result, and the latest verdict per reviewer, since the last reopen. Only verdicts of a confirmed
 * independent reviewer count (for the pinned head, when there is one), a `pass` only on a delivery that completed,
 * and a review the gate left pending is never turned into a pass.
 */
function statuses(s: RunState, runtimeOf: (w: RunState["wakes"][number]) => string | undefined): { verification: VerificationStatus; review: ReviewStatus } {
  const since = s.reopened?.at(-1)?.at ?? "";
  const lastVerify = (s.verify ?? []).filter((v) => v.at >= since).at(-1);
  const independent = independentReviewer(s, since, runtimeOf);
  const applicable = (s.reviews ?? []).filter((r) => r.at >= since && (!s.review_target || r.head === s.review_target.head) && independent(r.reviewer));
  const latest = new Map(applicable.map((r) => [r.reviewer, r.verdict]));
  const verdicts = new Set<string>(latest.values());
  const verdict = (["fail", "changes_requested", "pass"] as const).find((v) => verdicts.has(v) && (v !== "pass" || delivered(s)));
  const pending = REVIEW_PENDING_MARKERS.some((m) => s.outcome_note?.includes(m));
  return {
    verification: lastVerify ? (lastVerify.passed ? "pass" : "fail") : "unknown",
    review: pending && (verdict === undefined || verdict === "pass") ? "pending" : (verdict ?? "unknown"),
  };
}

export function independentReviews(
  reviews: readonly LedgerEntry[],
  wakes: RunState["wakes"],
  runtimeOf: (w: RunState["wakes"][number]) => string | undefined,
  soloAgent?: string,
): boolean {
  const writers = wakes.filter(w => w.ok && !w.read_only);
  return reviews.every(entry => {
    if (entry.v !== 2) return true;
    const declared = entry.impl_runtime.split(",").map(r => r.trim());
    if (!independentSoloReviewer(entry, { solo_agent: soloAgent, wakes })) return false;
    const prior = writers.filter(w => !w.at || !entry.at || !(Date.parse(w.at) > Date.parse(entry.at)));
    return prior.length > 0 && prior.every(w => {
      const rt = runtimeOf(w);
      return rt && (!w.runtime || w.runtime === rt) && declared.includes(rt);
    });
  });
}

/** Count exact repeats once. No row wins when a review ID has conflicting evidence. */
export function ledgerEntriesFor(entries: readonly LedgerEntry[], runId: string) {
  const unique = new Map<string, LedgerEntry>();
  const conflicts = new Set<string>();
  for (const entry of entries) {
    if (entry.impl_run_id !== runId) continue;
    const prior = unique.get(entry.review_id);
    if (!prior) unique.set(entry.review_id, entry);
    else if (!isDeepStrictEqual(prior, entry)) conflicts.add(entry.review_id);
  }
  for (const id of conflicts) unique.delete(id);
  return { entries: [...unique.values()], conflicts: [...conflicts].sort() };
}

/** The digest a review submitted now would see (spec 35 G-04); undefined when it cannot be computed. */
function currentDigest(runDir: string, repoDir: string, head: string): string | undefined {
  try {
    return inputDigest(collectRequirements(runDir, repoDir, head).parts);
  } catch {
    return undefined;
  }
}

/**
 * The newest review of the delivered head since the last reopen, counted only when it saw the requirements as they
 * are now and the reviewer was independent. The ledger's `impl_runtime` can hold a
 * runtime configured later, so every writing wake must also show what it ran on. The run's outcome does not matter:
 * a run waiting for this review stays `partial` after it passes (spec 35 G-11).
 */
function ledgerVerdict(
  s: RunState,
  entries: LedgerEntry[],
  runtimeOf: (w: RunState["wakes"][number]) => string | undefined,
  digest: (head: string) => string | undefined,
): Verdict | undefined {
  const rb = s.result_branch;
  if (!rb || (s.review_target && s.review_target.head !== rb.head)) return undefined;
  const since = s.reopened?.at(-1)?.at ?? "";
  const last = entries.filter((e) => e.base === rb.base && e.head === rb.head && e.at >= since).at(-1);
  if (!last?.impl_runtime || !last.reviewer_runtime) return undefined;
  const written = (s.wakes ?? []).filter((w) => w.ok && !w.read_only).map(runtimeOf);
  if (written.length === 0 || written.some((r) => r === undefined)) return undefined;
  if ([...last.impl_runtime.split(","), ...written].includes(last.reviewer_runtime) &&
      !(last.v === 2 && last.reviewer_agent && independentSoloReviewer(last, s))) return undefined;
  return digest(rb.head) === last.input_digest ? last.verdict : undefined;
}

function ledgerTokens(entries: LedgerEntry[]): TokensByRuntime {
  const out: TokensByRuntime = {};
  for (const e of entries) {
    const sums = sumsFor(out, e.reviewer_runtime || "unknown");
    sums.attempts++;
    for (const f of TOKEN_FIELDS) {
      const v = e.usage?.[f];
      if (typeof v === "number") addSum(sums[f], v, 1);
    }
  }
  return out;
}

type Gate = (runId: string) => GateOutcome & { checks?: Checks };

/** The delivery gate's answer as of now, so a result branch deleted since shows as rejected. */
function gateStatus(gate: Gate | undefined, ledger: Ledger, runId: string, reviewed: boolean): { gate: GateStatus; gateReason?: GateOutcomeReason; gateDetail?: string; approvedReview?: string; checks?: Checks } {
  if (ledger.corrupt || ledger.error) return { gate: "unknown" };
  if (!reviewed) return { gate: "n/a" };
  try {
    const res = gate?.(runId);
    if (!res) return { gate: "unknown" };
    return res.ok ? { gate: "passed", approvedReview: res.entry.review_id, checks: res.checks }
      : { gate: "rejected", gateReason: res.reason,
          gateDetail: res.detail.replace(/\p{Cc}/gu, " ").slice(0, 512), checks: res.checks };
  } catch {
    return { gate: "unknown" };
  }
}

/** The recorded wakes, plus those still marked active: a killed run keeps them there until a resume records them. */
export function allWakes(s: RunState): RunState["wakes"] {
  const unrecorded = Object.entries(s.active ?? {}).map(([agent, a]) => ({ round: a.round, agent, at: a.since, duration_ms: 0, ok: false, handling: a.handling, error: "interrupted" }));
  const byRound = new Map([...unrecorded, ...(s.wakes ?? [])].map(w => [w.round, w]));
  return [...byRound.values()].sort((a, b) => a.round - b.round);
}

type FixWindow = { start: number; reopen?: number; ordinal?: number; ambiguous: boolean };
type Reopens = NonNullable<RunState["reopened"]>;

// Older Solo pipelines logged the fix stage but did not persist review_fix.
// Require one unambiguous reopen and all its wakes inside a successful stage.
function markLegacyFix(state: RunState, reopened: Reopens, fix: FixWindow, end: number) {
  const { start, reopen, ambiguous } = fix;
  if (ambiguous || reopen === undefined || !(start <= reopen && reopen <= end)) return;
  const index = reopened.findIndex(r => Date.parse(r.at) >= start);
  // The log stores the one-based position in state.reopened when available.
  if (fix.ordinal !== undefined && fix.ordinal !== index + 1) return;
  const segment = reopened[index];
  const next = reopened[index + 1];
  if (!segment || segment.review_fix !== undefined || Date.parse(segment.at) > reopen) return;
  if (next && !(Date.parse(next.at) > end)) return;

  const wakes = allWakes(state).filter(w => w.at >= segment.at && (!next || w.at < next.at));
  if (wakes.length && wakes.every(w => {
    const at = Date.parse(w.at);
    return reopen <= at && at <= end;
  })) {
    reopened[index] = { ...segment, review_fix: true };
    return index + 1;
  }
}

// Keep the inference local until both log segments have parsed successfully.
export function evalLog(runDir: string, state: RunState, resumes?: number[]) {
  const reopened = [...(state.reopened ?? [])];
  const unavailable = { count: null, pipelineRounds: null, reopened: state.reopened };
  const ordinalCounts = new Map<number, number>();
  function countOrdinal(n: number) {
    ordinalCounts.set(n, (ordinalCounts.get(n) ?? 0) + 1);
  }
  let fix: FixWindow | undefined;
  let pipelineRounds: number | null = null;
  let count: number | null = null;
  let pendingResume: number | undefined;
  const boundaries: number[] = [];
  for (const name of ["log.1.jsonl", "log.jsonl"]) {
    const read = readRegularFileCappedNoFollow(path.join(runDir, name), LOG_LIMIT);
    if (!read.ok && read.reason === "open_error:ENOENT") continue;
    if (!read.ok || read.truncated) return unavailable;
    for (const line of read.buf.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (typeof row?.event !== "string" || !row.event.trim()) return unavailable;
        if (row.event === "resume" && (!Number.isSafeInteger(row.rounds) || row.rounds < 0)) return unavailable;
        if (state.solo_agent && !state.recovery && reopened.length) {
          if (row.event === "reopen" && Number.isSafeInteger(row.n) && row.n > 0 && row.n <= reopened.length) {
            countOrdinal(row.n);
          }
          if (row.stage === "fix" && row.event === "stage-start") {
            fix = { start: Date.parse(row.ts), ambiguous: !!fix };
          } else if (fix && row.event === "reopen") {
            if (fix.reopen !== undefined) fix.ambiguous = true;
            fix.reopen = Date.parse(row.ts);
            fix.ordinal = row.n;
          } else if (fix && row.stage === "fix" && row.event === "stage-end") {
            if (row.ok === true) {
              const ordinal = markLegacyFix(state, reopened, fix, Date.parse(row.ts));
              // A timestamp-only match claims its state position just like an explicit n.
              if (ordinal !== undefined && fix.ordinal === undefined) countOrdinal(ordinal);
            }
            fix = undefined;
          }
        }
        count ??= 0;
        if (SENT_BACK_EVENTS.has(row.event)) count++;
        if (pendingResume !== undefined && row.event !== "reopen") boundaries.push(pendingResume);
        pendingResume = row.event === "resume" ? row.rounds : undefined;
        if (row.event === "resume" || row.event === "reopen" || row.event === "end") pipelineRounds = null;
        if (row.event === "stage-end" && row.stage === "pipeline" && Number.isSafeInteger(row.rounds) && row.rounds >= 0) pipelineRounds = row.rounds;
      } catch {
        return unavailable;
      }
    }
  }
  if (pendingResume !== undefined) boundaries.push(pendingResume);
  // Publish only after both log segments have parsed successfully.
  // A later follow-up may reuse a fix ordinal. Discard only that inference,
  // preserving explicit state flags and any unrelated fixes.
  for (const [n, count] of ordinalCounts) {
    if (count > 1) reopened[n - 1] = state.reopened![n - 1]!;
  }
  if (resumes) for (const round of boundaries) resumes.push(round);
  return { count, pipelineRounds, reopened };
}

/**
 * A retry calls the same model again within one wake; a fallback moves to a backup. Without a metrics row there is
 * no attempt number, so a repeat is told by the same agent's previous wake having failed on the same model.
 */
function retriesAndFallbacks(wakes: RunState["wakes"], rowBy: Map<number, WakeMetricRow>): { retries: number; fallbacks: number } {
  const previous = new Map<string, RunState["wakes"][number]>();
  let retries = 0;
  let fallbacks = 0;
  for (const w of wakes) {
    const prev = previous.get(w.agent);
    previous.set(w.agent, w);
    const row = rowBy.get(w.round);
    const same = prev !== undefined && prev.runtime === w.runtime && prev.model === w.model;
    const repeat = same && (row ? row.attempt > 0 : !prev.ok);
    if (repeat && row) retries++;
    if (w.fallback_from && !repeat) fallbacks++;
  }
  return { retries, fallbacks };
}

export type Ledger = { entries: readonly LedgerEntry[]; corrupt: boolean; error?: string };

/** The ledger as far as it can be read: a report never fails on it, it only stops trusting reviews. */
export function loadTaskLedger(file: string): Ledger {
  try {
    return readLedger(file);
  } catch (e) {
    return { entries: [], corrupt: false, error: (e as NodeJS.ErrnoException).code ?? (e as Error).message };
  }
}

function toRow(run: EvalRun, s: RunState, diagnostics: MetricsDiagnostics, ledger: Ledger, repoDir: string | undefined, gate: Gate | undefined): TaskRow {
  const wakes = allWakes(s);
  // As `eval wakes` does: a row whose round the run never recorded is an orphan and counts for nothing.
  const read = run.runDir ? readWakeMetricsForRun(run.runDir, { knownRounds: new Set(wakes.map((w) => w.round)), runId: run.id }) : undefined;
  if (read) addDiagnostics(diagnostics, read.diagnostics);
  const rowBy = new Map((read?.rows ?? []).map((r) => [roundFromWakeId(r.wakeId, run.id)!, r]));
  const runtimeOf = (w: RunState["wakes"][number]): string | undefined => rowBy.get(w.round)?.runtime ?? w.runtime;
  const { retries, fallbacks } = retriesAndFallbacks(wakes, rowBy);
  const { entries: reviews, conflicts } = ledgerEntriesFor(ledger.entries, run.id);
  const reviewed = reviews.length > 0 || conflicts.length > 0;
  const trustworthy = !ledger.corrupt && !ledger.error && !conflicts.length;
  const independent = independentReviews(reviews, wakes, runtimeOf, s.solo_agent);
  const deliveryId = s.deliveries?.at(-1);
  const current = deliveryEntries(reviews, run.id, deliveryId);
  const changesRequested = [...(s.reviews ?? []), ...reviews].filter((r) => r.verdict === "changes_requested").length;
  const recorded = statuses(s, runtimeOf);
  const digest = (head: string): string | undefined => (repoDir && run.runDir ? currentDigest(run.runDir, repoDir, head) : undefined);
  // What could not be read may hold a newer verdict, so no review result can be trusted then (the gate refuses too).
  const review = !trustworthy ? "unknown" : (ledgerVerdict(s, current, runtimeOf, digest) ?? recorded.review);
  const historical: TaskRow["historical"] = { verification: "unknown", review: "unknown",
    pipeline: s.review ?? "unknown", checks: null };
  if (!s.solo_agent) Object.assign(historical, { verification: recorded.verification, review });
  else if (run.runDir && repoDir) {
    Object.assign(historical, historicalSoloEvidence(s, run.runDir, repoDir,
      trustworthy && independent ? current : []));
  }
  const resumes: number[] = [];
  const log = run.runDir ? evalLog(run.runDir, s, resumes) : undefined;
  const sentBack = log?.count ?? null;
  const pipeline: TaskRow["pipeline"] = s.solo_agent && s.review ? {
    rounds: s.review_rounds ?? log?.pipelineRounds ?? null,
    stopReason: s.review_reason ?? s.review,
    needsHumanReview: s.needs_human_review ?? null,
    currentHead: !trustworthy || !s.result_branch ? "unknown" : current.some(e => e.head === s.result_branch?.head) ? "reviewed" : "unreviewed",
    reviewsUsed: trustworthy ? current.length : null,
    budgetScope: deliveryId ? "delivery" : "legacy-run",
    changesRequested: trustworthy ? current.filter(e => e.verdict === "changes_requested").length : null,
    historicalVerdicts: reviews.map(e => e.verdict),
  } : undefined;
  const recovery = s.solo_agent && run.runDir ? recoveryStatus(run.runDir, s) : undefined;
  const history = recovery?.history ?? trace([]);
  const { approvedReview, checks, ...status } = gateStatus(gate, ledger, run.id, reviewed);
  const reopened = log?.reopened ?? s.reopened;
  const progress = delivery({ ...s, reopened }, reviews, trustworthy && independent, status.gate, status.gateReason,
    approvedReview, trustworthy && independent ? checks : undefined, history, resumes, sentBack !== null);
  // One successful call may be accounted for by a ledger entry. Preserve failed
  // retries and unsubmitted calls separately, with no inferred token values.
  const unlinked = new Set(history.reviewCalls);
  const reviewStages = reviews.map(e => {
    const call = [...history.reviewCalls].reverse().find(c => c.ok !== false && c.attempt?.startsWith(e.review_id + "/"));
    if (call) unlinked.delete(call);
    return { stage: "review", round: e.attempt_no, attempt: e.review_id, head: e.head, tokens: ledgerTokens([e]),
      durationMs: call?.durationMs ?? null, ok: call?.ok ?? null, runtime: e.reviewer_runtime };
  });
  const classifier = run.plan?.common_agent;
  const classifyTokens: TokensByRuntime = Object.create(null);
  if (classifier) {
    const row = emptyTokens();
    row.attempts = 1;
    for (const f of TOKEN_FIELDS) {
      const value = classifier.usage[f];
      if (value !== undefined) addSum(row[f], value, 1);
    }
    classifyTokens[classifier.runtime] = row;
  }
  const segments = [...(reopened ?? [])].reverse();
  const elapsed = Date.parse(s.ended_at ?? "") - Date.parse(s.started_at);
  const stages: TaskRow["stages"] = [
    ...(run.plan ? [{ stage: "classify", round: 0, attempt: null, head: null,
      durationMs: classifier?.duration_ms ?? null, tokens: classifyTokens }] : []),
    ...wakes.map(w => {
      const input = history.inputs.find(i => i.round === w.round);
      const fix = input?.fix ?? segments.find(r => r.at <= w.at)?.review_fix;
      return { stage: fix ? "fix" : "implement", round: w.round, attempt: input?.attempt ?? null, head: input?.head ?? null,
        durationMs: w.error === "interrupted" && !w.duration_ms ? null : w.duration_ms ?? null, tokens: attemptTokens([w], rowBy) };
    }),
    ...reviewStages,
    ...[...unlinked].map(c => ({stage: "review", round: c.round, attempt: c.attempt ?? null, head: c.head ?? null,
      durationMs: c.durationMs, ok: c.ok, runtime: c.runtime, tokens: {}})),
  ];
  return {
    id: run.id,
    ...(pipeline ? { pipeline } : {}),
    ...(recovery ? { recovery: recovery.status } : {}),
    delivery: progress,
    conflictingReviewIds: conflicts,
    modelCoverageComplete: wakes.length > 0 && wakes.every(w => {
      const rt = runtimeOf(w);
      return !!rt && !!w.model?.trim() && (!w.runtime || w.runtime === rt);
    }),
    classification: run.plan ? { playbook: run.plan.playbook, fallback: run.plan.fallback_reason, model: classifier?.model ?? null } : null,
    stages,
    totals: taskTotals({
      runDir: run.runDir,
      solo: !!s.solo_agent,
      plan: run.plan,
      version: run.runDir ? readEvalSnapshot(run.runDir)?.lyceum_version : undefined,
      startedAt: s.started_at,
      stages,
      reviews,
      reviewed: reviewed || s.review !== undefined || history.reviewCalls.length > 0,
      reviewsKnown: trustworthy && recovery?.status === "present",
    }),
    ...(s.name ? { name: s.name } : {}),
    mode: s.solo_agent ? "solo" : "team",
    runtimes: [...new Set(wakes.flatMap((w) => (runtimeOf(w) ? [w.model ? `${runtimeOf(w)}/${w.model}` : runtimeOf(w)!] : [])))].sort(),
    ...(s.started_at ? { startedAt: s.started_at } : {}),
    ...(s.ended_at ? { endedAt: s.ended_at } : {}),
    elapsedMs: Number.isFinite(elapsed) ? elapsed : null,
    elapsedIncludesIdle: (s.reopened?.length ?? 0) > 0,
    outcome: outcomeOf(s)?.outcome ?? "unknown",
    // In-flight runs never get here, so no `ended_at` means the run was killed or crashed.
    endReason: s.end_reason ?? "interrupted",
    roundLimit: { rounds: s.rounds, limit: s.max_rounds, source: activeRoundOverride(s) ? "run" : "project", overrides: s.max_rounds_overrides ?? [] },
    attempts: wakes.length,
    failedAttempts: wakes.filter((w) => w.ok === false).length,
    fallbacks,
    interrupted: wakes.filter((w) => w.error === "interrupted").length,
    retries: { count: rowBy.size ? retries : null, rows: rowBy.size },
    reopens: s.reopened?.length ?? 0,
    verifyFailures: (s.verify ?? []).filter((v) => !v.passed).length,
    changesRequested,
    sentBack: sentBack === null ? null : sentBack + changesRequested,
    doneRejections: s.done_rejections ?? 0,
    verification: recorded.verification,
    review,
    historical,
    ...status,
    tokens: attemptTokens(wakes, rowBy),
    reviewTokens: ledgerTokens(reviews),
    ...(reviewed || unlinked.size ? { reviewCost: "partial" as const } : {}),
  };
}

function addDiagnostics(into: MetricsDiagnostics, d: WakeMetricsReadDiagnostics): void {
  into.orphanRows += d.orphanRows;
  into.duplicateRows += d.duplicateWakeIds;
  into.badLines += d.malformedLines + d.invalidRows + d.tornTail + d.overLongLines;
  if (d.truncatedRead) into.truncatedReads++;
  if (d.unreadable) into.unreadableFiles++;
}

/**
 * A run that only reviewed: it was given a commit range and never had a wake that could write. A wake a resume
 * records as interrupted carries no `read_only`, so it says nothing either way.
 */
function isReviewRun(s: RunState): boolean {
  return s.review_target !== undefined && (s.wakes ?? []).every((w) => w.read_only === true || w.error === "interrupted");
}

export function taskKind(state: RunState) {
  return state.tidy ? "tidy" : isReviewRun(state) ? "review" : "task";
}

function countBy<K extends string>(keys: readonly K[], values: K[]): Record<K, number> {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

const returnsOf = (t: TaskRow): number => t.sentBack ?? 0;

/** Runtimes count tokens differently, so each one has a ranking of its own. */
function highestOutput(tasks: TaskRow[]): Record<string, OutputRank[]> {
  const out: Record<string, OutputRank[]> = {};
  const all = tasks.map((t) => ({ id: t.id, tokens: mergeTokens([t.tokens, t.reviewTokens]) }));
  for (const runtime of [...new Set(all.flatMap((t) => Object.keys(t.tokens)))].sort()) {
    const ranked = all
      .flatMap((t) => {
        const sums = t.tokens[runtime];
        return sums?.outputTokens.total ? [{ id: t.id, output: sums.outputTokens.total, n: sums.outputTokens.n, attempts: sums.attempts }] : [];
      })
      .sort((a, b) => b.output - a.output)
      .slice(0, LOOK_LIMIT);
    if (ranked.length) out[runtime] = ranked;
  }
  return out;
}

function top(rows: TaskRow[], score: (t: TaskRow) => number): string[] {
  return rows
    .filter((t) => score(t) > 0)
    .sort((a, b) => score(b) - score(a))
    .slice(0, LOOK_LIMIT)
    .map((t) => t.id);
}

function summarize(tasks: TaskRow[], reviewRuns: ReviewRunRow[]): TaskReport["summary"] {
  const rejections = new Map<string, TaskReport["summary"]["gateRejections"][number]>();
  for (const { gateReason: reason, gateDetail: detail } of tasks) {
    if (!reason || detail === undefined) continue;
    const key = JSON.stringify([reason, detail]);
    const item = rejections.get(key) ?? { reason, detail, count: 0 };
    item.count++;
    rejections.set(key, item);
  }
  const verification = countBy<VerificationStatus>(["pass", "fail", "unknown"], tasks.map((t) => t.verification));
  const review = countBy<ReviewStatus>(["pass", "changes_requested", "fail", "pending", "unknown"], tasks.map((t) => t.review));
  return {
    tasks: tasks.length,
    delivery: deliverySummary(tasks),
    outcomes: countBy<string>(["completed", "partial", "blocked", "failed", "waiting", "cancelled", "unknown"], tasks.map((t) => t.outcome)),
    verification,
    review,
    historical: {
      verification: countBy<VerificationStatus>(["pass", "fail", "unknown"], tasks.map(t => t.historical.verification)),
      review: countBy<ReviewStatus>(["pass", "changes_requested", "fail", "pending", "unknown"], tasks.map(t => t.historical.review)),
      pipeline: countBy(["pass", "fail", "exhausted", "skipped", "unknown"], tasks.map(t => t.historical.pipeline)),
    },
    gateRejections: [...rejections.values()],
    gate: countBy<GateStatus>(["passed", "rejected", "unknown", "n/a"], tasks.map((t) => t.gate)),
    verificationPass: { passed: verification.pass, determined: verification.pass + verification.fail, total: tasks.length },
    reviewPass: { passed: review.pass, determined: review.pass + review.changes_requested + review.fail, total: tasks.length },
    tokens: mergeTokens(tasks.map((t) => t.tokens)),
    reviewRunTokens: mergeTokens(reviewRuns.map((t) => t.tokens)),
    ledgerReviewTokens: mergeTokens(tasks.map((t) => t.reviewTokens)),
    look: {
      highestOutput: highestOutput(tasks),
      mostReturned: top(tasks, returnsOf),
      failedOrInterrupted: tasks.filter((t) => ["failed", "blocked", "cancelled"].includes(t.outcome) || t.endReason === "interrupted" || t.interrupted > 0).map((t) => t.id),
    },
  };
}

/**
 * `runs` is what `loadEvalRuns` returned (oldest first). `window` keeps the n most recent tasks, and the review and
 * tidy runs started since the first of them; `run` keeps exactly that run.
 */
export function buildTaskReport(input: { project?: ResolvedProject; observations?: Observations; runs: EvalRun[]; skipped: number; inFlight: number; window?: number; run?: string; ledger?: Ledger; repoDir?: string; gate?: Gate }): TaskReport {
  const ledger = input.ledger ?? { entries: [], corrupt: false };
  const selected = input.run !== undefined ? [pickEvalRunById(input, input.run)] : input.runs;
  let skipped = input.skipped;
  let loaded: { run: EvalRun; state: RunState; kind: "task" | "review" | "tidy" }[] = [];
  for (const run of selected) {
    if (!run.runDir) continue;
    try {
      const state = loadRunState(run.runDir);
      loaded.push({ run, state, kind: taskKind(state) });
    } catch {
      skipped++;
    }
  }
  if (input.window !== undefined) {
    const taskAt = loaded.flatMap((l, i) => (l.kind === "task" ? [i] : []));
    if (taskAt.length > input.window) loaded = loaded.slice(taskAt[taskAt.length - input.window]);
  }
  const diagnostics: MetricsDiagnostics = { orphanRows: 0, duplicateRows: 0, badLines: 0, truncatedReads: 0, unreadableFiles: 0, ledgerCorrupt: ledger.corrupt ? 1 : 0 };
  const tasks = loaded.filter((l) => l.kind === "task").map((l) => toRow(l.run, l.state, diagnostics, ledger, input.repoDir, input.gate));
  const reviewRuns = loaded.filter((l) => l.kind === "review").map((l): ReviewRunRow => ({ ...toRow(l.run, l.state, diagnostics, ledger, input.repoDir, input.gate), link: "unlinked" }));
  const comparison = comparisons(tasks, input.observations?.cases ?? []);
  const starts = loaded.flatMap((l) => (l.run.startedAt ? [l.run.startedAt] : []));
  return {
    tasks,
    comparison,
    learning: input.project ? learning(input.project, tasks, new Map(loaded.map(l => [l.run.id, l.run.runDir!])), input.observations?.learning ?? [], comparison.pairs) : undefined,
    reviewRuns,
    tidyRuns: loaded.filter((l) => l.kind === "tidy").length,
    skipped,
    inFlight: input.inFlight,
    ...(ledger.error ? { ledgerError: ledger.error } : {}),
    period: starts.length ? { from: starts[0]!, to: starts[starts.length - 1]! } : null,
    diagnostics,
    summary: summarize(tasks, reviewRuns),
  };
}

const num = (s: TokenSum, attempts: number): string => (s.total === null ? "n/a" : `${s.total}${s.n < attempts ? ` (${s.n}/${attempts})` : ""}`);

function tokenLines(prefix: string, tokens: TokensByRuntime): string[] {
  return Object.keys(tokens)
    .sort()
    .map((r) => {
      const t = tokens[r]!;
      const fields = TOKEN_FIELDS.map((f) => `${f.replace("Tokens", "")}=${num(t[f], t.attempts)}`).join("  ");
      return `${prefix}tokens[${r}]  ${fields}  attempts=${t.attempts}`;
    });
}

const duration = (ms: number | null): string => (ms === null ? "n/a" : `${Math.round(ms / 1000)}s`);
const spreadText = (s: Spread, text: (v: number) => string): string =>
  `${s.median === null || s.p90 === null ? `n/a (0/${s.unknown})` : `${text(s.median)} p90=${text(s.p90)} (${s.n}/${s.n + s.unknown})`}${s.insufficient ? " 樣本不足" : ""}`;
const ratioText = (v: number): string => String(Number(v.toPrecision(3)));
const counts = (c: Record<string, number>): string =>
  Object.entries(c)
    .map(([k, v]) => `${k}=${v}`)
    .join("  ");
const ids = (xs: string[]): string => (xs.length ? xs.join(", ") : "無");
const rate = (p: PassCount): string =>
  `${p.determined ? `${p.passed}/${p.determined} (${Math.round((p.passed / p.determined) * 100)}%)` : "n/a"}，可判定 ${p.determined}/${p.total}`;

/** Shown only for a run that was given a `--max-rounds`; the project's limit is the normal case. */
function roundLimitLines({ rounds, limit, source, overrides }: TaskRow["roundLimit"]): string[] {
  const last = overrides.at(-1);
  if (!last) return [];
  return [
    `  rounds=${roundsLabel(rounds, limit)}  maxRounds=${limit} (${source === "run" ? `run override; project ${last.project_max_rounds}` : "project; an earlier request was overridden"})`,
    ...overrides.map((o) => `    --max-rounds ${o.value} (limit ${o.limit}, project ${o.project_max_rounds}) at ${o.at}: ${o.reason ?? "no reason given"}`),
  ];
}

function rowLines(t: TaskRow): string[] {
  return [
    `${t.id}${t.name ? `  ${t.name}` : ""}`,
    `  ${t.mode}  ${t.runtimes.join(", ") || "runtime n/a"}  outcome=${t.outcome}  end=${t.endReason}  elapsed=${duration(t.elapsedMs)}${t.elapsedIncludesIdle ? "（含 follow-up 間閒置）" : ""}`,
    `  attempts=${t.attempts}  failed=${t.failedAttempts}  retries=${t.retries.count === null ? "n/a" : `${t.retries.count} (${t.retries.rows}/${t.attempts})`}  fallbacks=${t.fallbacks}  interrupted=${t.interrupted}  reopens=${t.reopens}`,
    ...roundLimitLines(t.roundLimit),
    `  ${t.recovery ? "recovery=" + t.recovery + "  " : ""}verification=${t.verification}  review=${t.review}  gate=${t.gate}${t.gateReason ? `(${t.gateReason})` : ""}  verifyFailures=${t.verifyFailures}  changesRequested=${t.changesRequested}  sentBack=${t.sentBack ?? "n/a"}  doneRejections=${t.doneRejections}`,
    `  historical verification=${t.historical.verification} review=${t.historical.review} pipeline=${t.historical.pipeline} checks=${t.historical.checks ? t.historical.checks.passed + "/" + t.historical.checks.required : "unknown"}`,
    ...(t.gateDetail ? [`  current gate detail=${t.gateDetail}`] : []),
    ...(t.pipeline ? [`  pipeline rounds=${t.pipeline.rounds ?? "unknown"} stop=${t.pipeline.stopReason} human=${t.pipeline.needsHumanReview ?? "unknown"} head=${t.pipeline.currentHead} budget=${t.pipeline.budgetScope} used=${t.pipeline.reviewsUsed ?? "unknown"} changesRequested=${t.pipeline.changesRequested ?? "unknown"} history=${t.pipeline.historicalVerdicts.join(",") || "none"}`] : []),
    `  first=${t.delivery.first} pipeline=${t.delivery.pipeline} humanRequired=${t.delivery.needsHuman ?? "unknown"} stale=${t.delivery.stale} classifyFallback=${t.classification?.fallback ?? "n/a"}`,
    `  total tokens=${t.totals.tokens ?? `n/a (${t.totals.missing.join(", ")})`}  wall=${duration(t.totals.wallMs)}  active=${duration(t.totals.activeMs)}  stopped=${duration(t.totals.stoppedMs)}  logicalWakes=${t.totals.logicalWakes ?? "n/a"}  version=${t.totals.version ?? "unknown"}`,
    ...tokenLines("  ", t.tokens),
    ...tokenLines("  review tokens (partial) ", t.reviewTokens),
  ];
}

export const TASKS_NOTE =
  "Tokens are what each runtime reported, listed per runtime and never converted to money. (n/m) means only n of m attempts reported the value. Review tokens cover only the reviews recorded in the ledger. Review pass is not correctness, and differences between tasks are not causes.";

export function formatTasks(r: TaskReport): string {
  const lines: string[] = [];
  if (r.tasks.length === 0 && r.reviewRuns.length === 0) lines.push("無資料");
  else {
    const s = r.summary;
    lines.push(`tasks ${s.tasks}  review runs ${r.reviewRuns.length}  tidy runs ${r.tidyRuns}  期間 ${r.period ? `${r.period.from} .. ${r.period.to}` : "n/a"}`);
    for (const t of r.tasks) lines.push("", ...rowLines(t));
    if (r.reviewRuns.length) {
      lines.push("", "Review runs（unlinked：沒有紀錄可對應到實作任務，不計入任務分母）");
      for (const t of r.reviewRuns) lines.push(...rowLines(t));
    }
    lines.push("", `outcome  ${counts(s.outcomes)}`);
    lines.push(`verification  ${counts(s.verification)}  通過 ${rate(s.verificationPass)}`);
    lines.push(`review  ${counts(s.review)}  通過 ${rate(s.reviewPass)}`);
    for (const [kind, values] of Object.entries(s.historical)) lines.push(`historical ${kind}  ${counts(values)}`);
    lines.push(`delivery gate  ${counts(s.gate)} (current)`);
    for (const { reason, detail, count } of s.gateRejections) lines.push(`  ${reason} x${count}  ${detail}`);
    for (const [label, metric] of Object.entries(s.delivery)) {
      if (typeof metric === "object" && "passed" in metric)
        lines.push(`  ${label} ${metric.passed}/${metric.total}${metric.insufficient ? " 樣本不足" : ""}`);
    }
    lines.push(`  unknown first=${s.delivery.unknownFirst} delivery=${s.delivery.unknownDelivery} AC tasks=${s.delivery.requiredAC.unknownTasks} session=${s.delivery.unknownSession} rework=${s.delivery.reworkRounds}`);
    for (const row of s.delivery.noRetry) lines.push(`  未再審 ${row.run} ${row.reason}`);
    lines.push(`  pairs=${r.comparison.n}${r.comparison.insufficient ? " 樣本不足" : ""} unmatched=${r.comparison.unmatched.length} falseAccept=${r.comparison.falseAccept.passed}/${r.comparison.falseAccept.total} falseReject=${r.comparison.falseReject.passed}/${r.comparison.falseReject.total}`);
    const { arms, performance: perf } = r.comparison;
    if (arms.baseline.runs || arms.candidate.runs) {
      for (const [arm, a] of Object.entries(arms))
        lines.push(`  ${arm} accepted=${a.accepted}/${a.runs} tokens=${spreadText(a.tokens, String)} wall=${spreadText(a.wallMs, duration)} active=${spreadText(a.activeMs, duration)} version=${a.versions.join(",") || "n/a"} conditions=${a.conditions.join(",") || "n/a"}`);
      for (const { case: name, baseline, candidate, performance: p } of r.comparison.pairs) {
        const both = <T>(values: T[], text: (v: T) => string): string => values.map(text).join("/");
        const ratio = (v: number | null): string => (v === null ? "n/a" : ratioText(v));
        lines.push(`  pair ${name} ${baseline}/${candidate} wall=${both(p.wallMs, duration)} active=${both(p.activeMs, duration)} tokens=${both(p.tokens, (v) => String(v ?? "n/a"))} version=${both(p.versions, (v) => v ?? "unknown")} conditions=${both(p.conditions, (v) => v ?? "unknown")} tokenRatio=${ratio(p.tokenRatio)} timeRatio=${ratio(p.timeRatio)} activeRatio=${ratio(p.activeRatio)}${p.excluded.length ? ` excluded=${p.excluded.join(",")}` : ""}${p.sameRuntimes ? "" : " runtimes differ"}`);
      }
      lines.push(`  equalQuality=${perf.equalQuality}/${r.comparison.n} comparable=${perf.comparable}/${r.comparison.n} tokenRatio=${spreadText(perf.tokenRatio, ratioText)} timeRatio=${spreadText(perf.timeRatio, ratioText)} activeRatio=${spreadText(perf.activeRatio, ratioText)}`);
    }
    if (r.learning) {
      lines.push(`  proposals=${r.learning.proposals.length} updates=${r.learning.updates.length} provided=${r.learning.loads.filter(l => l.provided).length} unreadable=${r.learning.unreadable}`);
      for (const g of r.learning.recurrence)
        lines.push(`  ${g.update} ${g.trigger} repeated=${g.repeated.passed}/${g.repeated.total}${g.repeated.insufficient ? " 樣本不足" : ""} unknown=${g.unknown} notLoaded=${g.notLoaded} behaviorEvidence=${g.behaviorEvidence}`);
    }
    lines.push(...tokenLines("", s.tokens), ...tokenLines("review runs ", s.reviewRunTokens), ...tokenLines("review tokens (partial) ", s.ledgerReviewTokens));
    const ranks = Object.entries(s.look.highestOutput);
    if (!ranks.length) lines.push("待查  output 最高: 無");
    for (const [runtime, top3] of ranks) lines.push(`待查  output 最高[${runtime}]: ${top3.map((t) => `${t.id} ${t.output} (${t.n}/${t.attempts})`).join(", ")}`);
    lines.push(`待查  退回最多: ${ids(s.look.mostReturned)}`);
    lines.push(`待查  失敗／中斷: ${ids(s.look.failedOrInterrupted)}`);
    lines.push(`metrics diagnostics  ${counts({ ...r.diagnostics })}`);
  }
  if (r.ledgerError) lines.push(`review ledger 讀取失敗（${r.ledgerError}），所有 review 為 unknown`);
  if (r.skipped > 0) lines.push(`略過 ${r.skipped} 個無法讀取的 run`);
  if (r.inFlight > 0) lines.push(`${r.inFlight} 個進行中，未計入`);
  lines.push(TASKS_NOTE);
  return lines.join("\n");
}
