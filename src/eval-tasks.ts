/**
 * `eval tasks` (issue #274): cost and delivery quality per task, from what finished runs already recorded.
 * Read-only and deterministic. One run is one task (a follow-up reopens the same run). Nothing is inferred
 * from names: a value the run did not record is `unknown` or n/a, never 0 or a success.
 */
import { runtimeSet } from "./delivery-gate.js";
import { manifests, reviewMs } from "./eval-stages.js";
import { observations, type Annotation } from "./eval-evidence.js";
import path from "node:path";
import type { Verdict } from "./attribution.js";
import { pickEvalRunById } from "./eval-wakes.js";
import type { EvalRun } from "./eval-metrics.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { REVIEW_PENDING_MARKERS } from "./review-gate.js";
import type { GateOutcome, GateOutcomeReason } from "./review-facts.js";
import { collectRequirements, inputDigest } from "./review-input.js";
import { type LedgerEntry, readLedger } from "./review-ledger.js";
import { loadRunState, outcomeOf, type RunState } from "./run-store.js";
import { readWakeMetricsForRun, roundFromWakeId, type WakeMetricsReadDiagnostics } from "./wake-metrics-read.js";
import { isTokenCount, TOKEN_FIELDS, type TokenField, type WakeMetricRow } from "./wake-metrics.js";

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

export interface TaskRow {
  trace: ReturnType<typeof taskTrace>;
  id: string;
  name?: string;
  mode: "solo" | "team";
  runtimes: string[];
  startedAt?: string;
  endedAt?: string;
  elapsedMs: number | null;
  /** A reopened run's elapsed time includes the wait between follow-ups. */
  elapsedIncludesIdle: boolean;
  outcome: string;
  endReason: string;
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
  gate: GateStatus;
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
  observations: ReturnType<typeof observations>;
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
    outcomes: Record<string, number>;
    verification: Record<VerificationStatus, number>;
    review: Record<ReviewStatus, number>;
    gate: Record<GateStatus, number>;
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
  const found = Object.hasOwn(tokens, runtime) ? tokens[runtime] : undefined;
  if (found) return found;
  const made = emptyTokens();
  Object.defineProperty(tokens, runtime, { value: made, enumerable: true, configurable: true, writable: true });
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
      if (isTokenCount(v)) addSum(sums[f], v, 1);
    }
  }
  return out;
}

export function mergeTokens(all: TokensByRuntime[]): TokensByRuntime {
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
function independentReviewer(
  s: RunState,
  since: string,
  runtimeOf: (w: RunState["wakes"][number]) => string | undefined,
): (reviewer: string) => boolean {
  const runtimes = (agent: string): (string | undefined)[] =>
    (s.wakes ?? []).filter((w) => w.agent === agent && w.at >= since && w.error !== "interrupted").map(runtimeOf);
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
function statuses(
  s: RunState,
  runtimeOf: (w: RunState["wakes"][number]) => string | undefined,
): { verification: VerificationStatus; review: ReviewStatus } {
  const since = s.reopened?.at(-1)?.at ?? "";
  const lastVerify = (s.verify ?? []).filter((v) => v.at >= since).at(-1);
  const independent = independentReviewer(s, since, runtimeOf);
  const applicable = (s.reviews ?? []).filter(
    (r) => r.at >= since && (!s.review_target || r.head === s.review_target.head) && independent(r.reviewer),
  );
  const latest = new Map(applicable.map((r) => [r.reviewer, r.verdict]));
  const verdicts = new Set<string>(latest.values());
  const verdict = (["fail", "changes_requested", "pass"] as const).find((v) => verdicts.has(v) && (v !== "pass" || delivered(s)));
  const pending = REVIEW_PENDING_MARKERS.some((m) => s.outcome_note?.includes(m));
  return {
    verification: lastVerify ? (lastVerify.passed ? "pass" : "fail") : "unknown",
    review: pending && (verdict === undefined || verdict === "pass") ? "pending" : (verdict ?? "unknown"),
  };
}

/** This run's entries in the review ledger (spec 35.4), once per `review_id`, in the order they were written. */
export function ledgerEntriesFor(entries: readonly LedgerEntry[], runId: string): LedgerEntry[] {
  return [...new Map(entries.filter((e) => e.impl_run_id === runId).map((e) => [e.review_id, e])).values()];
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
 * are now and the reviewer's runtime is none the run's code was written on. The ledger's `impl_runtime` can hold a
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
  if ([...last.impl_runtime.split(","), ...written].includes(last.reviewer_runtime)) return undefined;
  return digest(rb.head) === last.input_digest ? last.verdict : undefined;
}

export function usageTokens(runtime: string, usage?: Record<string, unknown>): TokensByRuntime {
  const sums = emptyTokens();
  sums.attempts = 1;
  for (const f of TOKEN_FIELDS) {
    const v = usage?.[f];
    if (isTokenCount(v)) addSum(sums[f], v, 1);
  }
  return { [runtime || "unknown"]: sums };
}

function ledgerTokens(entries: LedgerEntry[]) {
  return mergeTokens(entries.map((e) => usageTokens(e.reviewer_runtime, e.usage)));
}

type Gate = (runId: string) => GateOutcome;

/** The delivery gate's answer as of now, so a result branch deleted since shows as rejected. */
function gateStatus(
  gate: Gate | undefined,
  ledger: Ledger,
  runId: string,
  reviewed: boolean,
): { gate: GateStatus; gateReason?: GateOutcomeReason } {
  if (ledger.corrupt || ledger.error) return { gate: "unknown" };
  if (!reviewed) return { gate: "n/a" };
  try {
    const res = gate?.(runId);
    if (!res) return { gate: "unknown" };
    return res.ok ? { gate: "passed" } : { gate: "rejected", gateReason: res.reason };
  } catch {
    return { gate: "unknown" };
  }
}

/** The recorded wakes, plus those still marked active: a killed run keeps them there until a resume records them. */
export function allWakes(s: RunState): RunState["wakes"] {
  const unrecorded = Object.entries(s.active ?? {}).map(([agent, a]) => ({
    round: a.round,
    agent,
    at: a.since,
    duration_ms: 0,
    ok: false,
    handling: a.handling,
    error: "interrupted",
  }));
  return [...new Map([...unrecorded, ...(s.wakes ?? [])].map((w) => [w.round, w])).values()].sort((a, b) => a.round - b.round);
}

/** How often the run log says a `done` was sent back; null when there is no readable log to say. */
export function loggedSendBacks(runDir: string): number | null {
  let count: number | null = null;
  for (const name of ["log.1.jsonl", "log.jsonl"]) {
    const read = readRegularFileCappedNoFollow(path.join(runDir, name), LOG_LIMIT);
    if (!read.ok) continue;
    if (read.truncated) return null;
    count ??= 0;
    for (const line of read.buf.toString("utf8").split("\n")) {
      try {
        if (SENT_BACK_EVENTS.has((JSON.parse(line) as { event?: string }).event ?? "")) count++;
      } catch {
        // a torn or empty line says nothing
      }
    }
  }
  return count;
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
    const same = prev !== undefined && (rowBy.get(prev.round)?.runtime ?? prev.runtime) === (row?.runtime ?? w.runtime) && prev.model === w.model;
    const repeat = same && (row ? row.attempt > 0 : !prev.ok);
    if (repeat && row) retries++;
    if ((w.fallback_from || row?.reason === "fallback") && !repeat) fallbacks++;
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

function taskTrace(
  run: EvalRun,
  s: RunState,
  wakes: RunState["wakes"],
  byRound: Map<number, WakeMetricRow>,
  reviews: LedgerEntry[],
  ledger: Ledger,
  gate: ReturnType<typeof gateStatus>,
  verdict: ReviewStatus,
  annotation?: Annotation,
) {
  const head = s.result_branch?.head ?? null;
  const evidence = annotation?.head === head ? annotation : undefined;
  const annotatedAttempts = new Map(evidence?.attempts?.map((a) => [a.round, a]));
  const manifestsByRound = new Map(manifests(run.runDir!).map((m) => [m.round, m]));
  const segments = [...(s.reopened ?? [])].reverse();
  const attempts = wakes.map((w) => {
    const metric = byRound.get(w.round);
    const m = manifestsByRound.get(w.round);
    const ref = annotatedAttempts.get(w.round);
    const segment = segments.find((r) => r.at <= w.at);
    return {
      stage: segment?.review_fix ? "fix" : "implement",
      round: w.round,
      attempt: metric?.attempt ?? ref?.attempt ?? null,
      head: ref && (!metric || metric.attempt === ref.attempt) ? ref.head : null,
      model: w.model ?? null,
      runtime: metric?.runtime ?? w.runtime ?? null,
      ok: w.ok ?? null,
      fallback: !!w.fallback_from || metric?.reason === "fallback",
      reason: metric?.reason ?? (w.error === "interrupted" ? "interrupted" : null),
      durationMs: w.error === "interrupted" && !w.duration_ms ? null : (w.duration_ms ?? null),
      snapshot: !!m?.context_sha256 && /^[a-f0-9]{64}$/.test(m.context_sha256),
      tokens: attemptTokens([w], byRound),
    };
  });
  const learning = (evidence?.learning ?? []).map((l) => {
    const matches = wakes.flatMap(
      (w) => manifestsByRound.get(w.round)?.items.filter((i) => i.kind === l.kind && i.sha256 === l.digest) ?? [],
    );
    const provided = matches.some((i) => i.shown === true)
      ? true
      : !attempts.length || attempts.some((a) => !a.snapshot) || matches.some((i) => i.shown === null)
        ? null
        : false;
    return { ...l, provided };
  });
  const first = reviews[0];
  // Keep a historical first verdict independent of subsequent fixes and the current gate.
  const independent = (e: LedgerEntry) =>
    wakes.some((w) => w.ok && !w.read_only && w.at <= e.at) &&
    runtimeSet(e.impl_runtime).length > 0 &&
    !!e.reviewer_runtime &&
    !runtimeSet(e.impl_runtime).includes(e.reviewer_runtime) &&
    wakes
      .filter((w) => w.ok && !w.read_only && w.at <= e.at)
      .every((w) => {
        const runtime = byRound.get(w.round)?.runtime ?? w.runtime;
        return !!runtime && runtime !== e.reviewer_runtime;
      });
  const trustworthy = !ledger.corrupt && !ledger.error &&
    reviews.every((e, i) => e.attempt_no === i + 1 && (i === 0 || e.at >= reviews[i - 1]!.at));
  const firstVerdict = trustworthy && first?.attempt_no === 1 && independent(first) ? first.verdict : null;
  const returned = firstVerdict === "changes_requested";
  const again = reviews.slice(1).filter((e) => e.head !== first?.head && independent(e));
  const delivery = gate.gate === "passed" ? true : gate.gate === "rejected" ? false : null;
  const latest = again.at(-1);
  function missingReviewReason() {
    if (!returned || latest) return null;
    if (s.review_reason) return s.review_reason;
    if (s.review === "exhausted") return "exhausted";
    if (reviews.some(e => e.head !== first?.head)) return "unqualified-review";
    if (reviews.length > 1) return "same-head";
    return head === first?.head ? "no-new-head" : s.end_reason ?? "unknown";
  }
  function fixResult() {
    if (!returned) return null;
    if (!latest || latest.head !== head || latest.verdict !== "pass") return false;
    if (delivery === null || verdict === "unknown") return null;
    return delivery && verdict === "pass";
  }
  const classifier = run.plan?.common_agent;
  const stage = (name: string) => {
    const rows = attempts.filter((a) => a.stage === name);
    return { durationMs: sumMs(rows.map((a) => a.durationMs)), tokens: mergeTokens(rows.map((a) => a.tokens)) };
  };
  const stages = {
    classify: { durationMs: classifier?.duration_ms ?? null, tokens: classifier ? usageTokens(classifier.runtime, classifier.usage) : {} },
    implement: stage("implement"),
    fix: stage("fix"),
    verify: { durationMs: sumMs((s.verify ?? []).flatMap((v) => (v.commands ?? []).map((c) => c.ms))), tokens: {} },
    review: { durationMs: reviewMs(run.runDir!) ?? null, tokens: ledgerTokens(reviews) },
  };
  return {
    run: run.id,
    head,
    duplicateLedgerRows: ledger.entries.filter((e) => e.impl_run_id === run.id).length - reviews.length,
    playbook: run.playbook,
    planId: run.plan?.plan_id ?? null,
    attempts,
    stages,
    cost: mergeTokens(Object.values(stages).map((x) => x.tokens)),
    costCoverage: "partial",
    reviews: reviews.map((e) => ({
      id: e.review_id,
      stage: "review",
      attempt: e.attempt_no,
      head: e.head,
      version: e.v,
      independent: trustworthy ? independent(e) : null,
      verdict: e.verdict,
      runtime: e.reviewer_runtime,
      model: e.reviewer_model,
      findings: e.v === 2 ? (e.findings ?? null) : null,
      tokens: ledgerTokens([e]),
    })),
    pipeline: s.review ?? "unknown",
    skipReason: s.review_reason ?? null,
    needsHumanReview: s.needs_human_review ?? null,
    classifierFallback: run.plan ? !!run.plan.fallback_reason : null,
    stale:
      ["head-moved", "wrong-version", "stale-input", "verify-stale"].includes(gate.gateReason ?? "") ||
      !!(reviews.length && reviews.at(-1)?.head !== head),
    firstVerdict,
    firstPass: firstVerdict === null ? null : firstVerdict === "pass",
    delivery,
    fixed: fixResult(),
    noReReview: missingReviewReason(),
    rework: segments.filter((r) => r.review_fix).length,
    evidence: !annotation ? "missing" : evidence ? "matched" : "stale",
    requiredAC: evidence?.requiredAC ?? null,
    recovery: evidence?.recoveryWithoutSession,
    humanIntervention: evidence?.humanIntervention ?? null,
    acceptance: evidence?.acceptance,
    control: evidence?.control,
    learning,
  };
}

function sumMs(values: (number | null)[]) {
  return values.length && values.every((n) => n !== null && Number.isFinite(n)) ? values.reduce<number>((a, b) => a + b!, 0) : null;
}

function toRow(
  run: EvalRun,
  s: RunState,
  diagnostics: MetricsDiagnostics,
  ledger: Ledger,
  repoDir: string | undefined,
  gate: Gate | undefined,
  annotation?: Annotation,
): TaskRow {
  const wakes = allWakes(s);
  // As `eval wakes` does: a row whose round the run never recorded is an orphan and counts for nothing.
  const read = run.runDir ? readWakeMetricsForRun(run.runDir, { knownRounds: new Set(wakes.map((w) => w.round)), runId: run.id }) : undefined;
  if (read) addDiagnostics(diagnostics, read.diagnostics);
  const rowBy = new Map((read?.rows ?? []).map((r) => [roundFromWakeId(r.wakeId, run.id)!, r]));
  const runtimeOf = (w: RunState["wakes"][number]): string | undefined => rowBy.get(w.round)?.runtime ?? w.runtime;
  const { retries, fallbacks } = retriesAndFallbacks(wakes, rowBy);
  const reviews = ledgerEntriesFor(ledger.entries, run.id);
  const changesRequested = [...(s.reviews ?? []), ...reviews].filter((r) => r.verdict === "changes_requested").length;
  const recorded = statuses(s, runtimeOf);
  const digest = (head: string): string | undefined => (repoDir && run.runDir ? currentDigest(run.runDir, repoDir, head) : undefined);
  // What could not be read may hold a newer verdict, so no review result can be trusted then (the gate refuses too).
  const review = ledger.corrupt || ledger.error ? "unknown" : (ledgerVerdict(s, reviews, runtimeOf, digest) ?? recorded.review);
  const sentBack = run.runDir ? loggedSendBacks(run.runDir) : null;
  const status = gateStatus(gate, ledger, run.id, reviews.length > 0);
  const elapsed = Date.parse(s.ended_at ?? "") - Date.parse(s.started_at);
  return {
    id: run.id,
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
    ...status,
    trace: taskTrace(run, s, wakes, rowBy, reviews, ledger, status, review, annotation),
    tokens: attemptTokens(wakes, rowBy),
    reviewTokens: ledgerTokens(reviews),
    ...(reviews.length ? { reviewCost: "partial" as const } : {}),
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
  const verification = countBy<VerificationStatus>(
    ["pass", "fail", "unknown"],
    tasks.map((t) => t.verification),
  );
  const review = countBy<ReviewStatus>(
    ["pass", "changes_requested", "fail", "pending", "unknown"],
    tasks.map((t) => t.review),
  );
  return {
    tasks: tasks.length,
    outcomes: countBy<string>(
      ["completed", "partial", "blocked", "failed", "waiting", "cancelled", "unknown"],
      tasks.map((t) => t.outcome),
    ),
    verification,
    review,
    gate: countBy<GateStatus>(
      ["passed", "rejected", "unknown", "n/a"],
      tasks.map((t) => t.gate),
    ),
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
export function buildTaskReport(input: {
  runs: EvalRun[];
  skipped: number;
  inFlight: number;
  window?: number;
  run?: string;
  ledger?: Ledger;
  repoDir?: string;
  gate?: Gate;
  evidence?: Map<string, Annotation>;
}): TaskReport {
  const ledger = input.ledger ?? { entries: [], corrupt: false };
  const selected = input.run !== undefined ? [pickEvalRunById(input, input.run)] : input.runs;
  let skipped = input.skipped;
  let loaded: { run: EvalRun; state: RunState; kind: "task" | "review" | "tidy" }[] = [];
  for (const run of new Map(selected.map((r) => [r.id, r])).values()) {
    if (!run.runDir) continue;
    try {
      const state = loadRunState(run.runDir);
      loaded.push({ run, state, kind: state.tidy ? "tidy" : isReviewRun(state) ? "review" : "task" });
    } catch {
      skipped++;
    }
  }
  if (input.window !== undefined) {
    const taskAt = loaded.flatMap((l, i) => (l.kind === "task" ? [i] : []));
    if (taskAt.length > input.window) loaded = loaded.slice(taskAt[taskAt.length - input.window]);
  }
  const diagnostics: MetricsDiagnostics = {
    orphanRows: 0,
    duplicateRows: 0,
    badLines: 0,
    truncatedReads: 0,
    unreadableFiles: 0,
    ledgerCorrupt: ledger.corrupt ? 1 : 0,
  };
  const tasks = loaded
    .filter((l) => l.kind === "task")
    .map((l) => toRow(l.run, l.state, diagnostics, ledger, input.repoDir, input.gate, input.evidence?.get(l.run.id)));
  const reviewRuns = loaded
    .filter((l) => l.kind === "review")
    .map((l): ReviewRunRow => ({ ...toRow(l.run, l.state, diagnostics, ledger, input.repoDir, input.gate), link: "unlinked" }));
  const starts = loaded.flatMap((l) => (l.run.startedAt ? [l.run.startedAt] : []));
  return {
    tasks,
    reviewRuns,
    tidyRuns: loaded.filter((l) => l.kind === "tidy").length,
    skipped,
    inFlight: input.inFlight,
    ...(ledger.error ? { ledgerError: ledger.error } : {}),
    period: starts.length ? { from: starts[0]!, to: starts[starts.length - 1]! } : null,
    diagnostics,
    observations: observations(tasks),
    summary: summarize(tasks, reviewRuns),
  };
}

const num = (s: TokenSum, attempts: number): string =>
  s.total === null ? "n/a" : `${s.total}${s.n < attempts ? ` (${s.n}/${attempts})` : ""}`;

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
const counts = (c: Record<string, number>): string =>
  Object.entries(c)
    .map(([k, v]) => `${k}=${v}`)
    .join("  ");
const ids = (xs: string[]): string => (xs.length ? xs.join(", ") : "無");
const rate = (p: PassCount): string =>
  `${p.determined ? `${p.passed}/${p.determined} (${Math.round((p.passed / p.determined) * 100)}%)` : "n/a"}，可判定 ${p.determined}/${p.total}`;

function rowLines(t: TaskRow): string[] {
  return [
    `${t.id}${t.name ? `  ${t.name}` : ""}`,
    `  ${t.mode}  ${t.runtimes.join(", ") || "runtime n/a"}  outcome=${t.outcome}  end=${t.endReason}  elapsed=${duration(t.elapsedMs)}${t.elapsedIncludesIdle ? "（含 follow-up 間閒置）" : ""}`,
    `  attempts=${t.attempts}  failed=${t.failedAttempts}  retries=${t.retries.count === null ? "n/a" : `${t.retries.count} (${t.retries.rows}/${t.attempts})`}  fallbacks=${t.fallbacks}  interrupted=${t.interrupted}  reopens=${t.reopens}`,
    `  verification=${t.verification}  review=${t.review}  gate=${t.gate}${t.gateReason ? `(${t.gateReason})` : ""}  verifyFailures=${t.verifyFailures}  changesRequested=${t.changesRequested}  sentBack=${t.sentBack ?? "n/a"}  doneRejections=${t.doneRejections}`,
    `  pipeline=${t.trace.pipeline} stale=${t.trace.stale} first=${t.trace.firstVerdict ?? "unknown"} rework=${t.trace.rework} needsHumanReview=${t.trace.needsHumanReview ?? "unknown"} noReReview=${t.trace.noReReview ?? "n/a"}`,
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
    lines.push(
      `tasks ${s.tasks}  review runs ${r.reviewRuns.length}  tidy runs ${r.tidyRuns}  期間 ${r.period ? `${r.period.from} .. ${r.period.to}` : "n/a"}`,
    );
    for (const t of r.tasks) lines.push("", ...rowLines(t));
    if (r.reviewRuns.length) {
      lines.push("", "Review runs（unlinked：沒有紀錄可對應到實作任務，不計入任務分母）");
      for (const t of r.reviewRuns) lines.push(...rowLines(t));
    }
    lines.push("", `outcome  ${counts(s.outcomes)}`);
    lines.push(`verification  ${counts(s.verification)}  通過 ${rate(s.verificationPass)}`);
    lines.push(`review  ${counts(s.review)}  通過 ${rate(s.reviewPass)}`);
    lines.push(`delivery gate  ${counts(s.gate)}`);
    const o = r.observations;
    for (const [key, m] of Object.entries({
      firstPass: o.firstPass,
      fix: o.fix,
      delivery: o.delivery,
      requiredAC: o.requiredAC,
      recoveryWithoutSession: o.recoveryWithoutSession,
      contextCoverage: o.contextCoverage,
    }))
      lines.push(key + " " + m.passed + "/" + m.n + " missing=" + m.missing + (m.insufficient ? " 樣本不足" : ""));
    lines.push("rework=" + o.rework + " no-re-review=" + o.notReReviewed.length + " " + o.comparison.mode + " pairs=" + o.comparison.n);
    for (const l of o.learning)
      lines.push("recurrence " + l.id + " " + l.recurrence.passed + "/" + l.recurrence.n + " missing=" + l.recurrence.missing);
    lines.push(
      ...tokenLines("", s.tokens),
      ...tokenLines("review runs ", s.reviewRunTokens),
      ...tokenLines("review tokens (partial) ", s.ledgerReviewTokens),
    );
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
