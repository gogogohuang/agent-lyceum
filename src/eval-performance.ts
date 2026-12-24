/**
 * The product baseline of issue #274: what one task cost from launch to its last review, and how a candidate compares with it.
 * Everything comes from recorded evidence. A total with one unknown part is unknown, never a smaller number, and a ratio
 * exists only when both deliveries passed the same independent check and the delivery gate, under the same attested conditions
 * and with both versions recorded.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import type { TaskRow } from "./eval-tasks.js";
import type { LedgerEntry } from "./review-ledger.js";
import type { Plan } from "./plan.js";
import { TOKEN_FIELDS } from "./wake-metrics.js";

const LOG_LIMIT = 16 * 1024 * 1024;
const RECORD_LIMIT = 1024 * 1024;
/** Fewer known values than this say too little about the usual case. */
const MIN_SAMPLE = 5;

export interface TaskTotals {
  /** agent-lyceum version the run started with. */
  version: string | null;
  /** All four token fields of every classify, implement, fix and review call; null when any of them is unknown. */
  tokens: number | null;
  /** Stages whose usage is incomplete. */
  missing: string[];
  /** First start to the end of the last stage, the independent review included (`elapsedMs` stops before that review). */
  wallMs: number | null;
  /** Time a stopped run waited for a resume or follow-up; null when the log cannot show when it stopped. */
  stoppedMs: number | null;
  /** `wallMs` without `stoppedMs`. */
  activeMs: number | null;
  /** Dispatches handled, however often each was tried; `attempts` has the real calls. Null unless every recorded wake has its mail records. */
  logicalWakes: number | null;
}

type LogRow = { ts?: unknown; event?: unknown; stage?: unknown };

function logRows(runDir: string): LogRow[] | undefined {
  const rows: LogRow[] = [];
  for (const name of ["log.1.jsonl", "log.jsonl"]) {
    const read = readRegularFileCappedNoFollow(path.join(runDir, name), LOG_LIMIT);
    if (!read.ok && read.reason === "open_error:ENOENT") continue;
    if (!read.ok || read.truncated) return undefined;
    try {
      for (const line of read.buf.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const row: unknown = JSON.parse(line);
        if (typeof row !== "object" || row === null) return undefined;
        rows.push(row);
      }
    } catch {
      return undefined;
    }
  }
  return rows;
}

const unknownTime = { wallMs: null, stoppedMs: null, activeMs: null };

function timing(rows: LogRow[] | undefined, startedAt: string | undefined, reviewTimes: number[]) {
  const begin = Date.parse(startedAt ?? "");
  if (!rows?.some((r) => r.event === "start") || !Number.isFinite(begin)) return unknownTime;
  // When work last ended. Undefined while a session or a stage is open, also when a kill left it open.
  let stoppedAt: number | undefined;
  let fixing = false;
  let stopped: number | null = 0;
  for (const r of rows) {
    const ts = Date.parse(String(r.ts));
    if (r.event === "stage-start") {
      stoppedAt = undefined;
      fixing = r.stage === "fix";
    } else if (r.event === "end" || (r.event === "stage-end" && (r.stage === "review" || r.stage === "fix" || r.stage === "pipeline"))) {
      if (!Number.isFinite(ts)) return unknownTime;
      stoppedAt = ts;
      fixing = false;
    } else if (r.event === "resume") {
      // An automatic fix resumes the run itself. Any other resume without a recorded stop follows a killed process.
      if (!fixing) {
        const from = stoppedAt;
        // A review sent by hand is not in the log, so the wait around it cannot be told from its own duration.
        if (from === undefined || !Number.isFinite(ts) || reviewTimes.some((at) => at > from && at <= ts)) stopped = null;
        else if (stopped !== null) stopped += Math.max(0, ts - from);
      }
      stoppedAt = undefined;
      fixing = false;
    }
  }
  if (stoppedAt === undefined) return unknownTime;
  const lastReviewAt = Math.max(0, ...reviewTimes);
  if (lastReviewAt > stoppedAt) {
    stoppedAt = lastReviewAt;
    stopped = null;
  }
  const wallMs = stoppedAt - begin;
  if (wallMs < 0) return unknownTime;
  return { wallMs, stoppedMs: stopped, activeMs: stopped === null ? null : wallMs - stopped };
}

const recordId = z.string().regex(/^[\w-][\w.-]*$/);
const attemptRecord = z.object({ claim_id: recordId, agent: z.string().min(1) });
const claimRecord = z.object({ message_ids: z.array(z.string().min(1)).nonempty() });

function readRecord<T>(file: string, schema: z.ZodType<T>): T {
  const read = readRegularFileCappedNoFollow(file, RECORD_LIMIT);
  if (!read.ok || read.truncated) throw new Error("Unreadable record");
  return schema.parse(JSON.parse(read.buf.toString("utf8")));
}

/**
 * Counts as `wokenDispatches` does: per agent, by the first message of each claim. That one serves a live run and skips or
 * trusts a damaged record. Here one damaged or missing record makes the count unknown. Every recorded wake left one attempt
 * record, so any other number of attempts than `recorded` means that the evidence is incomplete.
 */
function logicalWakes(runDir: string, recorded: number): number | null {
  const mail = path.join(runDir, "mail");
  const attempts = path.join(mail, "attempts");
  const claims = path.join(mail, "claims");
  if (![mail, attempts, claims].every(isRealDir)) return null;
  try {
    const woken = new Set<string>();
    let read = 0;
    for (const file of fs.readdirSync(attempts)) {
      if (!file.endsWith(".json")) continue;
      const { agent, claim_id } = readRecord(path.join(attempts, file), attemptRecord);
      read++;
      woken.add(JSON.stringify([agent, readRecord(path.join(claims, `${claim_id}.json`), claimRecord).message_ids[0]]));
    }
    return read === recorded && read > 0 ? woken.size : null;
  } catch {
    return null;
  }
}

/** Reasons `classify` gives before it reaches the model. Any other reason without a recorded call leaves the call unknown. */
const LOCAL_CLASSIFICATION: ReadonlySet<string | null> = new Set(["no-common-agent", "missing-guideline", "unsupported-runtime"]);

/** Whether the run may have paid for a classification call that its stages do not show. */
function classificationUnknown(runDir: string | undefined, plan: Plan | undefined, rows: LogRow[] | undefined): boolean {
  if (plan) return !plan.common_agent && !(plan.source === "deterministic" && LOCAL_CLASSIFICATION.has(plan.fallback_reason));
  // Without a usable plan, only a complete log can show that nothing was classified.
  if (!runDir || !rows?.some((r) => r.event === "start") || rows.some((r) => r.stage === "classify")) return true;
  return fs.lstatSync(path.join(runDir, "plan.json"), { throwIfNoEntry: false }) !== undefined;
}

/** `reviewsKnown`: the ledger is trustworthy and the recovery journal shows every review call that was made. */
export function taskTotals(o: {
  runDir: string | undefined;
  /** Only Solo runs classify their task. */
  solo: boolean;
  plan: Plan | undefined;
  version: string | undefined;
  startedAt: string | undefined;
  stages: TaskRow["stages"];
  reviews: readonly LedgerEntry[];
  reviewed: boolean;
  reviewsKnown: boolean;
}): TaskTotals {
  const missing = new Set<string>();
  let tokens = 0;
  for (const s of o.stages) {
    const sums = Object.values(s.tokens);
    // A classification without usage is judged below: it can be decided without a model call.
    if (!sums.length && s.stage !== "classify") missing.add(s.stage);
    for (const t of sums)
      for (const f of TOKEN_FIELDS) {
        if (t[f].n < t.attempts) missing.add(s.stage);
        tokens += t[f].total ?? 0;
      }
  }
  const recordedWakes = o.stages.filter((s) => s.stage === "implement" || s.stage === "fix").length;
  if (!recordedWakes) missing.add("implement");
  if (o.reviewed && !o.reviewsKnown) missing.add("review");
  const rows = o.runDir ? logRows(o.runDir) : undefined;
  if (o.solo && classificationUnknown(o.runDir, o.plan, rows)) missing.add("classify");
  return {
    version: o.version && o.version !== "unknown" ? o.version : null,
    tokens: missing.size ? null : tokens,
    missing: [...missing].sort(),
    ...timing(rows, o.startedAt, o.reviews.map((e) => Date.parse(e.at)).filter(Number.isFinite)),
    logicalWakes: o.runDir ? logicalWakes(o.runDir, recordedWakes) : null,
  };
}

const noTotals: TaskTotals = { version: null, tokens: null, missing: [], ...unknownTime, logicalWakes: null };
/** A report saved by an older version has no totals. They are unknown then. */
const totalsOf = (t: TaskRow): TaskTotals => t.totals ?? noTotals;

type Label = { truth?: "pass" | "fail"; conditions?: "cold" | "warm" };
const accepted = (t: TaskRow, c: Label) => c.truth === "pass" && t.gate === "passed";
const ratio = (before: number | null, after: number | null) => (before && after !== null ? after / before : null);

/** Runtimes of the calls in any stage. They may count tokens differently. A row saved by an older version may have none. */
const usedRuntimes = (t: TaskRow): string => [...new Set((t.stages ?? []).flatMap((s) => Object.keys(s.tokens ?? {})))].sort().join();

/** Candidate divided by baseline. Raw values stay visible for a pair that is not comparable, but it gets no ratio. */
export function pairPerformance(before: TaskRow, after: TaskRow, a: Label, b: Label) {
  const both = <T>(pick: (t: TaskRow) => T): [T, T] => [pick(before), pick(after)];
  const equalQuality = accepted(before, a) && accepted(after, b);
  const versions = both((t) => totalsOf(t).version);
  const excluded = [
    ...(equalQuality ? [] : ["quality" as const]),
    ...(a.conditions && a.conditions === b.conditions ? [] : ["conditions" as const]),
    ...(versions.every((v) => v !== null) ? [] : ["version" as const]),
  ];
  const comparable = excluded.length === 0;
  const sameRuntimes = usedRuntimes(before) === usedRuntimes(after);
  const tokens = both((t) => totalsOf(t).tokens);
  const wallMs = both((t) => totalsOf(t).wallMs);
  const activeMs = both((t) => totalsOf(t).activeMs);
  return {
    equalQuality,
    comparable,
    /** Why there is no ratio. */
    excluded,
    conditions: [a.conditions ?? null, b.conditions ?? null],
    versions,
    sameRuntimes,
    tokens,
    tokenRatio: comparable && sameRuntimes ? ratio(...tokens) : null,
    /** Elapsed time, waits included. */
    wallMs,
    timeRatio: comparable ? ratio(...wallMs) : null,
    activeMs,
    activeRatio: comparable ? ratio(...activeMs) : null,
    stoppedMs: both((t) => totalsOf(t).stoppedMs),
    logicalWakes: both((t) => totalsOf(t).logicalWakes),
    attempts: both((t) => t.attempts),
  };
}

/** Nearest rank, so every reported value was observed. The median of an even count is the mean of the middle two. */
function spread(values: (number | null)[]) {
  const known = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  const n = known.length;
  const mid = n >> 1;
  return {
    n,
    unknown: values.length - n,
    insufficient: n < MIN_SAMPLE,
    median: n ? (n % 2 ? known[mid]! : (known[mid - 1]! + known[mid]!) / 2) : null,
    p90: n ? known[Math.ceil(n * 0.9) - 1]! : null,
  };
}
export type Spread = ReturnType<typeof spread>;

/** Each ratio has a sample size of its own: a pair can have a known time and unknown tokens. */
export function performanceSummary(pairs: { performance: ReturnType<typeof pairPerformance> }[]) {
  const equal = pairs.filter((p) => p.performance.equalQuality).map((p) => p.performance);
  return {
    equalQuality: equal.length,
    comparable: equal.filter((p) => p.comparable).length,
    tokenRatio: spread(equal.map((p) => p.tokenRatio)),
    timeRatio: spread(equal.map((p) => p.timeRatio)),
    activeRatio: spread(equal.map((p) => p.activeRatio)),
  };
}

/** Every run of one arm that matches its label, failures included, so an expensive failure cannot disappear from the cost. */
export function armSummary(rows: { task: TaskRow; label: Label }[]) {
  return {
    runs: rows.length,
    accepted: rows.filter((r) => accepted(r.task, r.label)).length,
    versions: [...new Set(rows.map((r) => totalsOf(r.task).version ?? "unknown"))].sort(),
    conditions: [...new Set(rows.map((r) => r.label.conditions ?? "unknown"))].sort(),
    tokens: spread(rows.map((r) => totalsOf(r.task).tokens)),
    wallMs: spread(rows.map((r) => totalsOf(r.task).wallMs)),
    activeMs: spread(rows.map((r) => totalsOf(r.task).activeMs)),
  };
}
