/**
 * `eval tasks` (issue #274): cost and delivery quality per task, from what finished runs already recorded.
 * Read-only and deterministic. One run is one task (a follow-up reopens the same run). Nothing is inferred
 * from names: a value the run did not record is `unknown` or n/a, never 0 or a success.
 */
import type { Verdict } from "./attribution.js";
import { pickEvalRunById } from "./eval-wakes.js";
import type { EvalRun } from "./eval-metrics.js";
import { REVIEW_PENDING_MARKERS } from "./review-gate.js";
import { loadRunState, outcomeOf, type RunState } from "./run-store.js";
import { readWakeMetricsForRun } from "./wake-metrics-read.js";
import { TOKEN_FIELDS, type TokenField, type WakeMetricRow } from "./wake-metrics.js";

/** How many run ids each "look at these" list holds. */
const LOOK_LIMIT = 3;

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

export interface TaskRow {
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
  doneRejections: number;
  verification: VerificationStatus;
  review: ReviewStatus;
  tokens: TokensByRuntime;
}

export type ReviewRunRow = TaskRow & { link: "unlinked" };

interface PassCount {
  passed: number;
  /** Tasks with a final result; `total - determined` are pending or unknown. */
  determined: number;
  total: number;
}

export interface TaskReport {
  tasks: TaskRow[];
  /** Independent review runs. Nothing records which implementation run they reviewed, so they stay separate. */
  reviewRuns: ReviewRunRow[];
  tidyRuns: number;
  skipped: number;
  inFlight: number;
  period: { from: string; to: string } | null;
  summary: {
    tasks: number;
    outcomes: Record<string, number>;
    verification: Record<VerificationStatus, number>;
    review: Record<ReviewStatus, number>;
    verificationPass: PassCount;
    reviewPass: PassCount;
    tokens: TokensByRuntime;
    reviewRunTokens: TokensByRuntime;
    look: { highestOutput: string[]; mostReturned: string[]; failedOrInterrupted: string[] };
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
function attemptTokens(wakes: RunState["wakes"], rows: WakeMetricRow[], rowRound: (r: WakeMetricRow) => number): TokensByRuntime {
  const wakeBy = new Map(wakes.map((w) => [w.round, w]));
  const rowBy = new Map(rows.map((r) => [rowRound(r), r]));
  const out: TokensByRuntime = {};
  for (const round of new Set([...wakeBy.keys(), ...rowBy.keys()])) {
    const w = wakeBy.get(round);
    const r = rowBy.get(round);
    const sums = sumsFor(out, r?.runtime ?? w?.runtime ?? "unknown");
    sums.attempts++;
    for (const f of TOKEN_FIELDS) {
      const stateField = STATE_FIELD[f];
      const v = r?.[f] ?? (stateField ? w?.[stateField] : undefined);
      if (typeof v === "number") addSum(sums[f], v, 1);
    }
  }
  return out;
}

function mergeTokens(rows: TaskRow[]): TokensByRuntime {
  const out: TokensByRuntime = {};
  for (const row of rows) {
    for (const [runtime, t] of Object.entries(row.tokens)) {
      const sums = sumsFor(out, runtime);
      sums.attempts += t.attempts;
      for (const f of TOKEN_FIELDS) if (t[f].total !== null) addSum(sums[f], t[f].total, t[f].n);
    }
  }
  return out;
}

/**
 * The last verify result, and the latest verdict per reviewer, since the last reopen. With a pinned review head only
 * verdicts for that head count. A review the gate left pending is never turned into a pass by some verdict.
 */
function statuses(s: RunState): { verification: VerificationStatus; review: ReviewStatus } {
  const since = s.reopened?.at(-1)?.at ?? "";
  const lastVerify = (s.verify ?? []).filter((v) => v.at >= since).at(-1);
  const applicable = (s.reviews ?? []).filter((r) => r.at >= since && (!s.review_target || r.head === s.review_target.head));
  const latest = new Map(applicable.map((r) => [r.reviewer, r.verdict]));
  const verdicts = new Set<string>(latest.values());
  const verdict = (["fail", "changes_requested", "pass"] as const).find((v) => verdicts.has(v));
  const pending = REVIEW_PENDING_MARKERS.some((m) => s.outcome_note?.includes(m));
  return {
    verification: lastVerify ? (lastVerify.passed ? "pass" : "fail") : "unknown",
    review: pending && (verdict === undefined || verdict === "pass") ? "pending" : (verdict ?? "unknown"),
  };
}

function toRow(run: EvalRun, s: RunState): TaskRow {
  const wakes = s.wakes ?? [];
  const rows = run.runDir ? readWakeMetricsForRun(run.runDir, { runId: run.id }).rows : [];
  const roundOf = (r: WakeMetricRow): number => Number(r.wakeId.slice(r.wakeId.lastIndexOf(":") + 1));
  const elapsed = Date.parse(s.ended_at ?? "") - Date.parse(s.started_at);
  return {
    id: run.id,
    ...(s.name ? { name: s.name } : {}),
    mode: s.solo_agent ? "solo" : "team",
    runtimes: [...new Set(wakes.filter((w) => w.runtime).map((w) => (w.model ? `${w.runtime}/${w.model}` : w.runtime!)))].sort(),
    ...(s.started_at ? { startedAt: s.started_at } : {}),
    ...(s.ended_at ? { endedAt: s.ended_at } : {}),
    elapsedMs: Number.isFinite(elapsed) ? elapsed : null,
    elapsedIncludesIdle: (s.reopened?.length ?? 0) > 0,
    outcome: outcomeOf(s)?.outcome ?? "unknown",
    // In-flight runs never get here, so no `ended_at` means the run was killed or crashed.
    endReason: s.end_reason ?? "interrupted",
    attempts: wakes.length,
    failedAttempts: wakes.filter((w) => w.ok === false).length,
    fallbacks: wakes.filter((w) => w.fallback_from).length,
    interrupted: wakes.filter((w) => w.error === "interrupted").length,
    retries: { count: rows.length ? rows.filter((r) => r.attempt > 0).length : null, rows: rows.length },
    reopens: s.reopened?.length ?? 0,
    verifyFailures: (s.verify ?? []).filter((v) => !v.passed).length,
    changesRequested: (s.reviews ?? []).filter((r) => r.verdict === "changes_requested").length,
    doneRejections: s.done_rejections ?? 0,
    ...statuses(s),
    tokens: attemptTokens(wakes, rows, roundOf),
  };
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

const outputOf = (t: TaskRow): number => Object.values(t.tokens).reduce((n, v) => n + (v.outputTokens.total ?? 0), 0);
const returnsOf = (t: TaskRow): number => t.verifyFailures + t.changesRequested;

function top(rows: TaskRow[], score: (t: TaskRow) => number): string[] {
  return rows
    .filter((t) => score(t) > 0)
    .sort((a, b) => score(b) - score(a))
    .slice(0, LOOK_LIMIT)
    .map((t) => t.id);
}

function summarize(tasks: TaskRow[], reviewRuns: ReviewRunRow[]): TaskReport["summary"] {
  const verification = countBy<VerificationStatus>(["pass", "fail", "unknown"], tasks.map((t) => t.verification));
  const review = countBy<ReviewStatus>(["pass", "changes_requested", "fail", "pending", "unknown"], tasks.map((t) => t.review));
  return {
    tasks: tasks.length,
    outcomes: countBy<string>(["completed", "partial", "blocked", "failed", "waiting", "cancelled", "unknown"], tasks.map((t) => t.outcome)),
    verification,
    review,
    verificationPass: { passed: verification.pass, determined: verification.pass + verification.fail, total: tasks.length },
    reviewPass: { passed: review.pass, determined: review.pass + review.changes_requested + review.fail, total: tasks.length },
    tokens: mergeTokens(tasks),
    reviewRunTokens: mergeTokens(reviewRuns),
    look: {
      highestOutput: top(tasks, outputOf),
      mostReturned: top(tasks, returnsOf),
      failedOrInterrupted: tasks.filter((t) => ["failed", "blocked", "cancelled"].includes(t.outcome) || t.endReason === "interrupted").map((t) => t.id),
    },
  };
}

/**
 * `runs` is what `loadEvalRuns` returned (oldest first). `window` keeps the n most recent tasks, and the review and
 * tidy runs started since the first of them; `run` keeps exactly that run.
 */
export function buildTaskReport(input: { runs: EvalRun[]; skipped: number; inFlight: number; window?: number; run?: string }): TaskReport {
  const selected = input.run !== undefined ? [pickEvalRunById(input, input.run)] : input.runs;
  let skipped = input.skipped;
  let loaded: { run: EvalRun; state: RunState; kind: "task" | "review" | "tidy" }[] = [];
  for (const run of selected) {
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
  const tasks = loaded.filter((l) => l.kind === "task").map((l) => toRow(l.run, l.state));
  const reviewRuns = loaded.filter((l) => l.kind === "review").map((l): ReviewRunRow => ({ ...toRow(l.run, l.state), link: "unlinked" }));
  const starts = loaded.flatMap((l) => (l.run.startedAt ? [l.run.startedAt] : []));
  return {
    tasks,
    reviewRuns,
    tidyRuns: loaded.filter((l) => l.kind === "tidy").length,
    skipped,
    inFlight: input.inFlight,
    period: starts.length ? { from: starts[0]!, to: starts[starts.length - 1]! } : null,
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
    `  verification=${t.verification}  review=${t.review}  verifyFailures=${t.verifyFailures}  changesRequested=${t.changesRequested}  doneRejections=${t.doneRejections}`,
    ...tokenLines("  ", t.tokens),
  ];
}

export const TASKS_NOTE =
  "Tokens are what each runtime reported, listed per runtime and never converted to money. (n/m) means only n of m attempts reported the value. Review pass is not correctness, and differences between tasks are not causes.";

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
    lines.push(...tokenLines("", s.tokens), ...tokenLines("review runs ", s.reviewRunTokens));
    lines.push(`待查  output 最高: ${ids(s.look.highestOutput)}`);
    lines.push(`待查  退回最多: ${ids(s.look.mostReturned)}`);
    lines.push(`待查  失敗／中斷: ${ids(s.look.failedOrInterrupted)}`);
  }
  if (r.skipped > 0) lines.push(`略過 ${r.skipped} 個無法讀取的 run`);
  if (r.inFlight > 0) lines.push(`${r.inFlight} 個進行中，未計入`);
  lines.push(TASKS_NOTE);
  return lines.join("\n");
}
