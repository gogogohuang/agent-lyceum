import { currentPlan, type Plan } from "./solo-plan.js";
import { quotaReviewAction, reviewRecovery } from "./review-quota.js";
import { collectFacts } from "./review-facts.js";
import { reviewPreflight, runtimeSkipFor, supplementFor } from "./review-preflight.js";
import { ledgerPath } from "./review-ledger.js";
import { pauseRequested } from "./run-pause.js";
import { sessionHistory } from "./session-history.js";
import { wokenDispatches, type SessionHandoff, type WakeException } from "./session-continuity.js";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { type Delivery, deliveryCollector } from "./delivery-status.js";
import path from "node:path";
import { askReplyPath, readAskReply } from "./ask-reply.js";
import { RESULT_FILE } from "./dispatcher.js";
import { activeRoundOverride, type RoundOverride } from "./round-limit.js";
import { bindRunProject, loadRunState, outcomeOf, roundsLabel, runLabel, type ActiveWake, type EndReason, type InstanceTable, type RunFailure, type RunState, type VerifyRecord, type WakeRecord, type WakeTopic } from "./run-store.js";
import type { RunOutcome } from "./schema.js";
import type { ResolvedProject } from "./config.js";
import { candidatesFor } from "./fallback.js";
import { briefOf, digestOf, type DigestSection, type Step } from "./format.js";
import { PENDING_DIR, listUnread, readMessageNoFollow } from "./mailbox.js";
import { parseSlotName } from "./instances.js";
import { inboxDir } from "./policy.js";
import { tidyAdvice } from "./memory-tidy.js";
import { listWorkspaceAgents } from "./worktree.js";
import { inspectRunLock, lockHolderAlive } from "./project-lock.js";
import { oldestPending, pendingProposals } from "./proposals.js";
import { reviewStampOf, type SoloReviewCache, type SoloReviewStatus, soloReviewStatus } from "./solo-review-status.js";

/** The run to show: the newest one still running (a resumed run keeps its old id, so newer runs may sit above it), else the newest run. */
export function currentRun(project: ResolvedProject): { dir: string; state: RunState } | undefined {
  const running = listRuns(project, Infinity).find((r) => !r.state.end_reason && runIsAlive(r.state, project));
  return running ?? latestRun(project);
}

export function latestRun(project: ResolvedProject): { dir: string; state: RunState } | undefined {
  const root = project.paths.runs;
  if (!fs.existsSync(root)) return undefined;
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
  for (const d of dirs) {
    if (!fs.existsSync(path.join(root, d, "state.json"))) continue;
    try {
      return { dir: path.join(root, d), state: loadRunState(path.join(root, d)) };
    } catch {
      /* skip unreadable */
    }
  }
  return undefined;
}

/** Newest run that can still be resumed: not done and not currently running. */
export function latestUnfinishedRun(project: ResolvedProject): { dir: string; state: RunState } | undefined {
  return listRuns(project, Infinity).find((r) => r.state.end_reason !== "done" && (r.state.end_reason || !runIsAlive(r.state, project)));
}

/** Runs a follow-up text can reopen: the finished ones (end_reason "done"). Newest first. */
export function reopenCandidates(project: ResolvedProject): { dir: string; state: RunState }[] {
  return listRuns(project, Infinity).filter((r) => r.state.end_reason === "done");
}

export function listRuns(project: ResolvedProject, limit: number): { dir: string; state: RunState }[] {
  const root = project.paths.runs;
  if (!fs.existsSync(root)) return [];
  const out: { dir: string; state: RunState }[] = [];
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
  for (const d of dirs) {
    if (out.length >= limit) break;
    try {
      out.push({ dir: path.join(root, d), state: loadRunState(path.join(root, d)) });
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}

/**
 * Is this run's dispatcher running now? Runs with a lock (schema 2) are judged by the lock holder of that run;
 * the recorded pid is only the fallback for older runs and runs started without a lock.
 */
export function runIsAlive(s: RunState, project?: ResolvedProject): boolean {
  if (project && s.schema_version >= 2) {
    const l = inspectRunLock(project.paths.root, s.run_id);
    if (l) return lockHolderAlive(l);
  }
  return alive(s.pid);
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const OUTCOME_ZH = { completed: "完成", partial: "部分完成", blocked: "受阻", failed: "失敗", waiting: "等待回答", cancelled: "已取消" } as const;

export function runStateLabel(s: Pick<RunState, "outcome" | "end_reason" | "needs_human_review"> & { pid?: number; review_status?: SoloReviewStatus }, live = alive(s.pid)): string {
  if (s.end_reason === "paused") return s.outcome === "blocked" ? "受阻（已暫停）" : "已暫停";
  if (s.end_reason === "waiting") return "等待回答";
  if (s.review_status) return s.review_status === "passed" ? "已完成" : "待審查";
  if (s.end_reason) {
    const o = outcomeOf(s)!;
    // Runs from before outcomes existed: keep what they recorded, but never present it as a checked success.
    if (!o.verified) return s.end_reason === "done" ? "已結束：完成（未驗證）" : `已結束：${s.end_reason}`;
    return o.outcome === "completed" ? (s.needs_human_review ? "已結束：完成（待人工審查）" : "已結束：完成") : `已結束：${OUTCOME_ZH[o.outcome]}${s.end_reason === "done" ? "" : `（${s.end_reason}）`}`;
  }
  return live ? "執行中" : "已中斷";
}

/** ANSI styling; `paint(false)` returns identity functions so output stays plain for pipes and tests. */
export interface Paint {
  bold: (t: string) => string;
  dim: (t: string) => string;
  red: (t: string) => string;
  green: (t: string) => string;
  yellow: (t: string) => string;
  cyan: (t: string) => string;
}

export function paint(on: boolean): Paint {
  const wrap = (code: string) => (t: string) => (on ? `\x1b[${code}m${t}\x1b[0m` : t);
  return { bold: wrap("1"), dim: wrap("2"), red: wrap("31"), green: wrap("32"), yellow: wrap("33"), cyan: wrap("36") };
}

/** Color a run-state label: running green, interrupted yellow, ended done green / otherwise red. */
function stateColor(c: Paint, label: string): string {
  if (label === "執行中" || label === "已結束：完成" || label === "已完成") return c.green(label);
  if (label === "已中斷" || label === "待審查" || label.startsWith("已結束：完成（未驗證") || label.startsWith("已結束：部分完成") || label.startsWith("已結束：受阻")) return c.yellow(label);
  return c.red(label);
}

const okText = (c: Paint, ok: boolean) => (ok ? c.green("成功") : c.red("失敗"));

/** Terminal columns: CJK characters take two. */
const cols = (t: string) => [...t].reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1), 0);
const padCols = (t: string, n: number) => t + " ".repeat(Math.max(0, n - cols(t)));

const clip = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
const tokens = (n: number | undefined) => (n ? n.toLocaleString("en-US") : "0");

/** "快取 讀 288,124 寫 21,364 命中 93%": the share of cached input that was read, not written. Empty when nothing was recorded. */
export function cacheText(read: number | undefined, write: number | undefined): string {
  const [r, w] = [read ?? 0, write ?? 0];
  return r + w > 0 ? `快取 讀 ${tokens(r)} 寫 ${tokens(w)} 命中 ${Math.round((100 * r) / (r + w))}%` : "";
}

function since(iso: string, now: number): string {
  const sec = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, "0")}s`;
}

function handlingText(h: WakeTopic[]): string {
  if (!h.length) return "（無訊息）";
  return h
    .map((m) => `來自 ${m.from} 的 ${m.type}：「${clip(m.subject, 60)}」${m.brief ? ` — ${clip(m.brief, 80)}` : ""}`)
    .join("; ");
}

const sentText = (sent: { to: string; type: string; subject: string }[] | undefined): string =>
  sent?.length
    ? sent.map((m) => (m.to === "(done)" ? `完成：「${clip(m.subject, 50)}」` : `${m.to} ← ${m.type}「${clip(m.subject, 50)}」`)).join("; ")
    : "未寄出信件";

export function progressBar(done: number, total: number, width = 10, c: Paint = paint(false)): string {
  const n = total ? Math.round((done / total) * width) : 0;
  return c.green("█".repeat(n)) + c.dim("░".repeat(width - n));
}

function stepsLine(steps: Step[] | undefined, c: Paint, finished = false): string | undefined {
  if (!steps?.length) return undefined;
  const cur = steps.find((x) => !x.done);
  if (!cur) return "全部完成";
  if (finished) return c.yellow(`⚠ lead 宣告完成，但步驟「${clip(cur.text, 60)}」尚未勾選`);
  return `目前：${clip(cur.text, 60)}`;
}

// ---- the report: everything `status` shows, computed once; the text pages and --json are both made from it ----

export interface QueueItem {
  agent: string;
  /** Mail waiting for a free instance of the role in `agent` (spec 23.7): not woken yet, placed by the dispatcher. Only for roles with instances. */
  held?: true;
  from: string;
  type: string;
  subject: string;
  brief?: string;
  digest?: DigestSection[];
}

export interface RunReport {
  delivery?: Delivery;
  solo_agent?: string;
  run_id: string;
  /** Absent on runs from older versions. */
  name?: string;
  /** Started with `run --tidy`. */
  tidy?: boolean;
  dir: string;
  /** running: its dispatcher is alive; interrupted: it died mid-run; ended: it stopped (see end_reason). */
  state: "running" | "interrupted" | "ended" | "waiting";
  live: boolean;
  pause_requested?: boolean;
  end_reason?: EndReason;
  outcome?: RunOutcome;
  /** False for runs that ended before outcomes were recorded: `outcome` is then only a cautious reading. */
  outcome_verified: boolean;
  outcome_note?: string;
  skill_issue?: string;
  quota_due_at?: string;
  /** Solo pipeline: a person has to review this delivery before it is merged. */
  needs_human_review?: boolean;
  plan_review?: { status: Plan["status"]; attempts: number };
  /** A proven pre-call conflict or provider rejection eligible for same-run recovery. */
  review_failure?: "auth" | "rate_limit" | "busy";
  review_recovery_blocked?: string;
  review_retryable?: boolean;
  review_recovery?: "retry" | "reconcile";
  review?: "pass" | "exhausted" | "fail" | "skipped";
  /** For display: a Solo run that is `partial` only because of its cross-runtime review. `outcome` keeps what was recorded. */
  review_status?: SoloReviewStatus;
  review_policy?: NonNullable<ReturnType<typeof collectFacts>["runtimePolicy"]> & { writers: string[]; runtime_skip?: string; supplement?: string };
  pr_number?: string;
  verification?: string;
  started_at: string;
  ended_at?: string;
  rounds: number;
  /** 0 = no limit. */
  max_rounds: number;
  /** Sessions replaced by a new one with a handoff, and approved wake-ups past the per-agent limit (#376); absent when there are none. */
  session_history?: ReturnType<typeof sessionHistory>;
  session_handoffs?: SessionHandoff[];
  wake_exceptions?: WakeException[];
  /** Set when an agent kept failing and the run stopped: `resume` after fixing the cause. */
  failure?: RunFailure;
  output_tokens: number;
  /** Prompt-cache input tokens read / written over the run (claude only; 0 when unknown). */
  cache_read_tokens: number;
  cache_write_tokens: number;
  task_source: "text" | "file";
  task_path?: string;
  task_summary: string;
  steps?: Step[];
  current_step: string | null;
  active: Record<string, ActiveWake>;
  /** Who is woken next, in order (empty once the run ended). */
  queue: QueueItem[];
  wakes: WakeRecord[];
  notes: string[];
  blocked_integrations: { agent: string; branch: string; reason: string; report: string }[];
  result_path?: string;
  /** First lines of the result, for the summary page. */
  result_head: string[];
  mail_layout: "run" | "legacy";
  workspace_mode?: "shared" | "worktree" | "checkout";
  last_wake: Record<string, { at: string; ok: boolean; error?: string }>;
  /** Only when the run has same-role instances: each role's open instances, the role itself first. */
  instances?: Record<string, string[]>;
  /** Present while the run waits for the user: the file to fill in and how many questions are still open. */
  ask?: { path: string; total: number; unanswered: number };
}

export interface AgentReport {
  name: string;
  runtime?: string;
  lead: boolean;
  /** Only for the rows of a role that has instances (the role itself is instance 1): the role and the instance number. */
  role?: string;
  instance?: number;
  unread: number;
  /** Who this agent may send mail to (`all` expanded, itself left out). */
  can_message: string[];
  last_wake?: { at: string; ok: boolean; error?: string };
  /** Only for an agent with a fallback chain: the model it last ran on (or its own, before any wake). */
  model?: string;
  /** Only when the agent's latest wake ran on a backup: what it replaced and why. */
  fallback?: { from: string; kind: string };
  /** Only for an agent with a fallback chain: its models that are cooling down now (`model` is `<runtime>/<model>`). */
  cooldowns?: { model: string; kind: string; remaining_sec: number }[];
}

export interface StatusReport {
  schema_version: 1;
  project: { name: string; dir: string; lead: string };
  agents: AgentReport[];
  run?: RunReport;
  /** Hints that a `tidy` might help. Only a suggestion; nothing runs it. */
  memory_advice?: string[];
  /** Hints that `clear --merged` might free disk. Only a suggestion; nothing runs it. */
  cleanup_advice?: string[];
}

export interface TaskListReport {
  schema_version: 1;
  project: { name: string; dir: string; lead: string };
  runs: RunReport[];
}

/** Order the dispatcher will wake agents: the lead first, otherwise the oldest mail. */
function queueOf(project: ResolvedProject, instances?: InstanceTable): QueueItem[] {
  const rows = Object.values(project.agents)
    .map((a) => ({ agent: a.name, msg: listUnread(project, a.name)[0] }))
    .flatMap((r) => (r.msg ? [{ agent: r.agent, msg: r.msg }] : []));
  rows.sort((x, y) => {
    if ((x.agent === project.lead) !== (y.agent === project.lead)) return x.agent === project.lead ? -1 : 1;
    return path.basename(x.msg.file).localeCompare(path.basename(y.msg.file));
  });
  const items: QueueItem[] = rows.map((r) => ({
    agent: r.agent,
    from: r.msg.meta.from,
    type: r.msg.meta.type,
    subject: r.msg.meta.subject,
    brief: briefOf(r.msg.body),
    digest: digestOf(r.msg.meta.type, r.msg.body),
  }));
  return [...items, ...heldQueue(project, instances)];
}

/** Mail the assigner still holds for roles with instances, oldest first per role. Unreadable files are skipped. */
function heldQueue(project: ResolvedProject, instances?: InstanceTable): QueueItem[] {
  const out: QueueItem[] = [];
  for (const role of Object.keys(instances?.roles ?? {}).sort()) {
    const dir = path.join(inboxDir(project, role), PENDING_DIR);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && !f.startsWith(".")).sort();
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const m = readMessageNoFollow(path.join(dir, f));
        out.push({ agent: role, held: true, from: m.meta.from, type: m.meta.type, subject: m.meta.subject, brief: briefOf(m.body), digest: digestOf(m.meta.type, m.body) });
      } catch {
        /* a half-written file: the next poll sees it */
      }
    }
  }
  return out;
}

/** How an agent is named on the text pages: an instance of a role shows as `role #k`. */
const shownName = (name: string, slots?: Record<string, string[]>): string => {
  const i = parseSlotName(name);
  return i && slots?.[i.role]?.[i.k - 1] === name ? `${i.role} #${i.k}` : name;
};

/** One run as `status` sees it. Without `project`, liveness falls back to the recorded pid and there is no queue. */
export function buildRunReport(run: { dir: string; state: RunState }, project?: ResolvedProject, opts: { summary?: RunReport; collect?: ReturnType<typeof deliveryCollector>; detail?: boolean; reviews?: { cache: SoloReviewCache; stamp: string } } = {}): RunReport {
  const s = run.state;
  const detail = opts.detail ?? true;
  const live = runIsAlive(s, project) && !s.end_reason;
  const o = outcomeOf(s);
  const bound = project ? bindRunProject(project, run.dir, s.mail_layout, s.instances) : undefined;
  const result = path.join(run.dir, RESULT_FILE);
  const hasResult = detail && s.end_reason === "done" && fs.existsSync(result);
  const cur = s.steps?.find((x) => !x.done);
  const recovery = project && eligibleReviewRecovery(project, s, run.dir);
  const plan = currentPlan(s);
  const reviewStatus = opts.summary ? opts.summary.review_status : project && soloReviewStatus(project, s, opts.reviews);
  let ask: RunReport["ask"];
  if (s.end_reason === "waiting") {
    try {
      const r = readAskReply(run.dir);
      if (r) {
        const open = r.questions.filter((q) => !q.delivered);
        ask = { path: askReplyPath(run.dir), total: open.length, unanswered: open.filter((q) => !q.answer?.value.trim()).length };
      }
    } catch {
      ask = { path: askReplyPath(run.dir), total: 0, unanswered: 0 };
    }
  }
  const prNumber = typeof s.pr_url === "string" && /^https:\/\/github\.com\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+\/pull\/([1-9]\d*)$/.exec(s.pr_url)?.[1];
  const report: RunReport = {
    ...(prNumber ? { pr_number: prNumber } : {}),
    run_id: s.run_id,
    ...(s.solo_agent ? { solo_agent: s.solo_agent } : {}),
    name: s.name,
    ...(s.tidy ? { tidy: true } : {}),
    dir: run.dir,
    state: s.end_reason === "waiting" ? "waiting" : s.end_reason ? "ended" : live ? "running" : "interrupted",
    live,
    ...(live && pauseRequested(run.dir, s) ? { pause_requested: true } : {}),
    end_reason: s.end_reason,
    outcome: o?.outcome,
    outcome_verified: o?.verified ?? false,
    outcome_note: s.outcome_note,
    ...(s.skill_issue && s.review !== "fail" && s.review !== "exhausted" ? { skill_issue: s.skill_issue } : {}),
    ...(s.quota_resume?.status === "pending" ? { quota_due_at: s.quota_resume.dueAt } : {}),
    ...(plan ? { plan_review: { status: plan.status, attempts: plan.attempts.length } } : {}),
    ...(s.needs_human_review ? { needs_human_review: true } : {}),
    ...(s.review ? { review: s.review } : {}),
    ...(recovery ? { review_retryable: true, review_recovery: recovery.action, review_failure: recovery.cause }
      : s.review_reason === "call-failed" ? { review_recovery_blocked: "Cannot establish a safe retry. Check the matching review start, lock refusal and pipeline summary, reviewer settings, base, head, verification and remaining review budget." } : {}),
    ...(reviewStatus ? { review_status: reviewStatus } : {}),
    verification: s.verification,
    started_at: s.started_at,
    ended_at: s.ended_at,
    rounds: s.rounds,
    max_rounds: s.max_rounds,
    ...(s.failure ? { failure: s.failure } : {}),
    output_tokens: s.output_tokens,
    cache_read_tokens: s.cache_read_tokens ?? 0,
    cache_write_tokens: s.cache_write_tokens ?? 0,
    task_source: s.task_source,
    task_path: s.task_path,
    task_summary: s.task_summary,
    steps: s.steps,
    current_step: cur?.text ?? null,
    active: s.active,
    // mail still waiting is what `resume` will pick up, so it is shown for every run that did not finish with a done
    queue: detail && bound && s.end_reason !== "done" ? queueOf(bound, s.instances) : [],
    wakes: s.wakes,
    notes: s.notes ?? [],
    blocked_integrations: s.blocked_integrations ?? [],
    result_path: fs.existsSync(result) ? result : undefined,
    result_head: hasResult ? fs.readFileSync(result, "utf8").split("\n").filter((l) => l.trim()).slice(0, 4) : [],
    mail_layout: s.mail_layout,
    workspace_mode: s.workspace_mode,
    last_wake: s.last_wake,
    ...(s.instances ? { instances: s.instances.roles } : {}),
    ...(ask ? { ask } : {}),
    ...(detail ? {session_history:sessionHistory(run.dir)} : {}),
    ...(s.session_handoffs?.length ? { session_handoffs: s.session_handoffs } : {}),
    ...(s.wake_exceptions?.length ? { wake_exceptions: s.wake_exceptions } : {}),
  };
  const lastVerify = s.verify?.at(-1);
  if (lastVerify) lastVerifyOf.set(report, lastVerify); // human output only: `status --json` stays as it was
  const override = activeRoundOverride(s);
  if (override) roundOverrideOf.set(report, override);
  if (detail && !opts.summary && project && s.solo_agent && s.result_branch && s.end_reason === "done") {
    try {
      const c = collectFacts({ home: project.home, project: project.name, implRunId: s.run_id });
      if (c.runtimePolicy) report.review_policy = { ...c.runtimePolicy, writers: c.implRuntimes, runtime_skip: runtimeSkipFor(c), supplement: supplementFor(c) };
    } catch { /* An unreadable ledger also blocks delivery below. */ }
  }
  if (project) report.delivery = opts.summary?.delivery ?? (opts.collect ?? deliveryCollector(project))(report, s);
  if (s.runtime_skip && report.review === "skipped" && report.delivery?.evidence.gate === "passed") {
    report.review = "pass";
    delete report.needs_human_review;
  }
  return report;
}

/** The `--max-rounds` in force, kept off the report like the verification below. */
const roundOverrideOf = new WeakMap<RunReport, RoundOverride>();
const roundsText = (r: RunReport): string => `${roundsLabel(r.rounds, r.max_rounds)}${roundOverrideOf.has(r) ? "（run 覆寫）" : ""}`;

/** The latest dispatcher verification (spec 27), kept off the report so `status --json` is unchanged. */
const lastVerifyOf = new WeakMap<RunReport, VerifyRecord>();

/** A run that ended with a `completed` or `partial` outcome: the only kinds the monitor stops listing (blocked, failed and cancelled stay). */
export const isFinishedRun = (r: Pick<RunReport, "state" | "outcome" | "skill_issue">): boolean => !r.skill_issue && r.state === "ended" && (r.outcome === "completed" || r.outcome === "partial");

/** An ended run whose pipeline review did not settle on a pass (or that is flagged for a person): the monitor keeps listing it as needing a human. */
export const awaitsReview = (r: Pick<RunReport, "state" | "review" | "needs_human_review">): boolean =>
  r.state === "ended" && (r.needs_human_review === true || r.review === "exhausted" || r.review === "fail" || r.review === "skipped");

export function eligibleReviewRecovery(project: ResolvedProject, s: RunState, dir: string) {
  if (!project.pipeline.enabled || !project.pipeline.reviewer) return;
  const candidate = reviewRecovery(s, dir, project.pipeline.reviewer, project.home);
  if (candidate?.action !== "retry") return candidate;
  try {
    const c = collectFacts({ home: project.home, project: project.name, implRunId: s.run_id });
    if (!candidate.reviewerRuntime || c.implAgents.includes(project.pipeline.reviewer) || (c.policy.crossRuntimeRequired && c.implRuntimes.includes(candidate.reviewerRuntime))) return;
    if (c.facts.run && reviewPreflight(c, c.facts.run, ledgerPath(project.home, project.name), candidate.cause === "busy").ok) return candidate;
  } catch {
    // Unreadable delivery evidence cannot authorize a retry.
    return;
  }
}

export function retryableQuotaReview(s: RunState, dir: string): boolean {
  return quotaReviewAction(s, dir) !== undefined;
}

/** The `reason` the pipeline recorded when it ended, from the run's log; empty when there is none. */
function pipelineReason(dir: string): string {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, "log.jsonl"), "utf8");
  } catch {
    return "";
  }
  let reason = "";
  for (const line of text.split("\n")) {
    if (!line.includes("pipeline")) continue;
    try {
      const o = JSON.parse(line) as { event?: string; stage?: string; reason?: unknown };
      if ((o.event === "pipeline-end" || (o.event === "stage-end" && o.stage === "pipeline")) && typeof o.reason === "string") reason = o.reason;
    } catch {
      // a torn line is skipped
    }
  }
  return reason;
}

const projectInfo = (p: ResolvedProject) => ({ name: p.name, dir: p.dir, lead: p.lead });

/** The fallback part of an agent's report: nothing at all for an agent without a chain. */
function fallbackView(a: ResolvedProject["agents"][string], state: RunState | undefined, now: number): Pick<AgentReport, "runtime" | "model" | "fallback" | "cooldowns"> {
  if (!a.fallback.length || !a.runtime) return {};
  const lw = state?.last_wake[a.name];
  const ran = lw?.runtime ? lw : undefined;
  const model = ran ? ran.model : a.model;
  const mine = (state?.wakes ?? []).filter((w) => w.agent === a.name);
  const last = mine.at(-1);
  let fallback: AgentReport["fallback"];
  if (last?.fallback_from) {
    // The reason is on the failed wake just before: the nearest earlier wake of this agent that has a kind.
    let kind: string = "unknown";
    for (let i = mine.length - 2; i >= 0; i--) {
      const k = mine[i]!.kind;
      if (k) {
        kind = k;
        break;
      }
    }
    fallback = { from: last.fallback_from, kind };
  }
  const keys = new Set(candidatesFor(a).map((c) => c.key));
  const cooldowns = Object.entries(state?.cooldowns ?? {})
    .filter(([k]) => keys.has(k))
    .map(([k, v]) => ({ model: k, kind: v.kind, remaining_sec: Math.ceil((Date.parse(v.until) - now) / 1000) }))
    .filter((c) => Number.isFinite(c.remaining_sec) && c.remaining_sec > 0);
  return { runtime: ran?.runtime ?? a.runtime, ...(model ? { model } : {}), ...(fallback ? { fallback } : {}), ...(cooldowns.length ? { cooldowns } : {}) };
}

/** Hint: ended runs that still hold worktrees (the disk cost of old runs). State files and one readdir per run; a failure is an empty list. Only a suggestion; nothing runs `clear`. */
export function cleanupAdviceLines(project: ResolvedProject, minAgeDays = 7, now = Date.now()): string[] {
  try {
    const cutoff = minAgeDays * 86_400_000;
    const n = listRuns(project, Infinity).filter((r) => {
      const at = Date.parse(r.state.ended_at ?? "");
      return !!r.state.end_reason && Number.isFinite(at) && now - at >= cutoff && listWorkspaceAgents(project, r.state.run_id).length > 0;
    }).length;
    return n ? [`${n} 個已結束超過 ${minAgeDays} 天的任務仍留著 worktree`] : [];
  } catch {
    return [];
  }
}

/** Tidy hints for a status report. A failure is an empty list: a hint must not break status. */
export function memoryAdviceLines(project: ResolvedProject): string[] {
  try {
    return tidyAdvice(project).map((a) => `${a.agent}: ${a.reason}`);
  } catch {
    return [];
  }
}

/** The status of a project: its agents and one run (the newest running one, else the newest, or the one named by `runId`). */
/** Private to one watch frame. Only reuse the gate decisions for exactly the state we listed. */
export type WatchSnapshot = { state: RunState; summary: RunReport };

export function buildStatusReport(base: ResolvedProject, runId?: string, now = Date.now(), memoryAdvice?: string[], snapshot?: WatchSnapshot): StatusReport {
  let run: { dir: string; state: RunState } | undefined;
  if (runId) {
    const dir = path.join(base.paths.runs, runId);
    if (!fs.existsSync(path.join(dir, "state.json"))) throw new Error(`Run "${runId}" not found in ${base.paths.runs}. List ids with: agent-lyceum status --task-list`);
    run = { dir, state: loadRunState(dir) };
  } else run = currentRun(base);
  // Mail is per run: count the unread mail of the run being shown.
  const project = run ? bindRunProject(base, run.dir, run.state.mail_layout, run.state.instances) : base;
  const summary = snapshot && run?.state.end_reason && isDeepStrictEqual(run.state, snapshot.state) ? snapshot.summary : undefined;
  const report = run ? buildRunReport(run, base, { summary }) : undefined;
  const advice = memoryAdvice ?? memoryAdviceLines(base);
  const cleanup = cleanupAdviceLines(base, 7, now);
  const wakes = run?.state.wakes ?? [];
  const below = new Set<string>();
  for (const a of Object.values(project.agents)) {
    const last = wakes.filter((w) => w.agent === a.name).at(-1);
    if (last?.tier && !last.fallback_from && last.runtime === a.runtime && !candidatesFor(a).some((c) => c.primary && c.key === `${last.runtime}/${(last.model ?? "").trim().toLowerCase()}`)) below.add(a.name);
  }
  const out: StatusReport = {
    schema_version: 1,
    project: projectInfo(base),
    agents: Object.values(project.agents).map((a) => ({
      name: a.name,
      runtime: a.runtime,
      lead: a.name === project.lead,
      ...(a.instance ? { role: a.instance.role, instance: a.instance.k } : {}),
      unread: listUnread(project, a.name).length,
      can_message: (a.canMessage === "all" ? Object.keys(project.agents) : a.canMessage).filter((n) => n !== a.name),
      last_wake: run?.state.last_wake[a.name],
      ...fallbackView(a, run?.state, now),
    })),
    run: report,
    ...(advice.length ? { memory_advice: advice } : {}),
    ...(cleanup.length ? { cleanup_advice: cleanup } : {}),
  };
  belowCeiling.set(out, below);
  const needReview = listRuns(base, Infinity)
    .filter(r => !r.state.runtime_skip ||
      (r.state.run_id === report?.run_id ? report : buildRunReport(r, base, { detail: false })).review !== "pass")
    .filter((r) => awaitsReview({ state: r.state.end_reason && r.state.end_reason !== "waiting" ? "ended" : "running", review: r.state.review, needs_human_review: r.state.needs_human_review }))
    .map((r) => ({ run_id: r.state.run_id, review: r.state.review ?? "needs_human_review", reason: pipelineReason(r.dir) }));
  if (needReview.length) reviewQueueOf.set(out, needReview);
  const waiting = pendingProposals(project);
  if (waiting.length) pendingOf.set(out, { count: waiting.length, ...(oldestPending(waiting) ? { oldest: oldestPending(waiting) } : {}) });
  return out;
}

/** Every run of the project, newest first. `cache` lets a watcher skip gate checks whose inputs did not change. */
export function buildTaskListReport(project: ResolvedProject, cache?: SoloReviewCache, snapshots?: Map<string, WatchSnapshot>): TaskListReport {
  const stamp = cache && reviewStampOf(project);
  const reviews = cache && stamp !== undefined ? { cache, stamp } : undefined;
  const collect = deliveryCollector(project, stamp);
  const runs = listRuns(project, Infinity).map(run => {
    const summary = buildRunReport(run, project, { detail: false, reviews, collect });
    snapshots?.set(summary.run_id, { state: run.state, summary });
    return summary;
  });
  return { schema_version: 1, project: projectInfo(project), runs };
}

// ---- text pages ----

/** Agents in wake order, newest last; the ones working now are bracketed. */
function flowLine(r: RunReport, c: Paint): string {
  const names = (r.wakes ?? []).map((w) => shownName(w.agent, r.instances));
  const shown = names.slice(-7);
  const parts = shown.map((n) => c.cyan(n));
  const activeNames = r.live ? Object.keys(r.active ?? {}).map((n) => shownName(n, r.instances)) : [];
  const out = (names.length > shown.length ? "… → " : "") + parts.join(" → ");
  if (!activeNames.length) return out || "（尚無）";
  return `${out}${out ? " → " : ""}${c.green(`[${activeNames.join(", ")}]`)}`;
}

/** The state label of a report: an outcome that was only inferred (old runs) is not shown as a checked result. */
function reportLabel(r: RunReport) {
  if (r.skill_issue) return "交付暫停 · " + r.skill_issue;
  if (r.review_recovery) {
    const hint = r.review_recovery === "reconcile" ? "核對既有獨審" : r.review_failure === "busy" ? "審查者忙碌，釋放後重試" : r.review_failure === "auth" ? "恢復審查登入後重試" : "額度恢復後重試";
    return `${hint} · 經同意後 resume ${r.run_id}（不附任務）`;
  }
  return r.quota_due_at ? `額度續跑待處理 ${r.quota_due_at}` : runStateLabel({ end_reason: r.end_reason, outcome: r.outcome_verified ? r.outcome : undefined, needs_human_review: r.needs_human_review, review_status: r.review_status }, r.live);
}
const mailText = (m: QueueItem, slots?: Record<string, string[]>) => `來自 ${shownName(m.from, slots)} 的 ${m.type}：「${clip(m.subject, 60)}」${m.held ? "（保留中，等待空閒實例）" : ""}`;
const taskText = (s: RunReport) => s.task_summary ?? (s.task_source === "file" ? `檔案 ${s.task_path}` : "文字");

/** Same words as `deliveryLabels` in `web/src/client/view.ts` (`web/` and `src/` cannot import each other); a test compares the two. */
const DELIVERY_LABELS: Record<Delivery["state"], string> = { running: "執行中", waiting: "等待中", blocked: "受阻", in_review: "待審查", deliverable: "可交付", stopped: "已停止" };
const deliveryLines = (r: RunReport, indent = "") => (r.delivery ? [`${indent}交付：${r.delivery.report ? "" : DELIVERY_LABELS[r.delivery.state] + " · "}${r.delivery.detail}${r.delivery.report?.head ? " · " + r.delivery.report.head : ""}`,
  ...(r.delivery.reason === "skill_unavailable" ? r.delivery.next.map(n => indent + "下一步：" + n.text) : [])] : []);

/** The readable top block: what is happening, what is next, how far along the task is. */
function summaryBlock(run: RunReport | undefined, now: number, c: Paint): string[] {
  const L = (label: string) => c.bold(c.cyan(label)) + " ".repeat(Math.max(1, 10 - cols(label)));
  if (!run) return [`${L("現在：")}${c.dim("閒置（尚無執行紀錄）")}`];
  const s = run;
  const live = s.live;
  const lines = [
    `${c.bold("執行 " + runLabel(s))}  [${stateColor(c, reportLabel(s))}]  第 ${roundsText(s)} 輪`,
    `${L("任務：")}${taskText(s)}`,
    ...deliveryLines(s),
  ];

  const steps = stepsLine(s.steps, c, s.end_reason === "done");
  lines.push(`${L("進度：")}${steps ?? `無清單；已用 ${roundsText(s)} 輪（lead 可在信中加入 "## Steps" 清單）`}`);

  const active = Object.entries(s.active ?? {});
  if (active.length) {
    for (const [i, [agent, a]] of active.entries()) {
      lines.push(
        `${i === 0 ? L("現在：") : "          "}${c.cyan(shownName(agent, s.instances))} ${live ? c.green(`工作中 ${since(a.since, now)}`) : c.yellow("曾在工作（已中斷）")}，處理 ${handlingText(a.handling)}`,
      );
    }
  } else lines.push(`${L("現在：")}${c.dim(`閒置${s.end_reason ? `（執行已結束：${s.end_reason}）` : live ? "" : "（執行未在運作）"}`)}`);

  const queue = s.queue;
  if (queue.length) {
    for (const [i, q] of queue.slice(0, 3).entries()) lines.push(`${i === 0 ? L("下一個：") : "          "}${c.cyan(q.agent)} ← ${mailText(q, s.instances)}`);
    if (queue.length > 3) lines.push(c.dim(`          … 還有 ${queue.length - 3} 筆`));
  } else if (active.length && live) lines.push(`${L("下一個：")}${c.dim("等工作中的 agent 完成後，再轉送其信件")}`);
  else lines.push(`${L("下一個：")}${c.dim(s.end_reason === "done" ? "無 — lead 已完成任務" : "無待處理")}`);

  if (s.end_reason === "done" && s.result_path && s.result_head.length) {
    lines.push(`${L("結果：")}${s.result_path}`, ...s.result_head.map((l) => c.dim("          " + clip(l, 80))));
  }
  const dv = lastVerifyOf.get(s);
  if (dv) lines.push(`${L("dispatcher 驗證：")}${dv.passed ? c.green("通過") : c.red("未通過")}（${dv.commands.map((x) => `${x.name} ${x.timed_out ? "逾時" : x.error ? "無法執行" : `exit ${x.exit}`}`).join("、")}；${dv.at}）`);
  const lastWake = (s.wakes ?? []).at(-1);
  if (lastWake) lines.push(`${L("上一次：")}#${lastWake.round} ${c.cyan(lastWake.agent)} ${okText(c, lastWake.ok)} → ${sentText(lastWake.sent)}`);
  if (s.failure) {
    lines.push(
      `${L("需要處理：")}${c.red(`${s.failure.agent} 呼叫 ${s.failure.attempts} 次都失敗`)}（${clip(s.failure.error ?? "未知錯誤", 80)}）`,
      c.dim(`          查 log 找原因並修正後，執行 agent-lyceum resume ${s.run_id} 從同一封信繼續（或 agent-lyceum clear ${s.run_id} 放棄）`),
    );
  }
  if (s.ask) lines.push(`${L("等你回答：")}${s.ask.unanswered}/${s.ask.total} 題未答 → ${s.ask.path}`, c.dim(`          填完後執行 agent-lyceum resume ${s.run_id} --answer`));
  lines.push(`${L("流程：")}${flowLine(s, c)}`);
  return lines;
}

/**
 * Logical wake-ups (one per dispatch, however often it was tried) next to the real attempts, so neither hides the other. Shown once an
 * agent continued a session, handed one over or was allowed past its limit.
 */
function wakeCountLines(s: RunReport): string[] {
  if (!s.wakes.some((w) => w.session) && !s.session_handoffs && !s.wake_exceptions && s.end_reason !== "wake_limit") return [];
  const out = [...new Set(s.wakes.map((w) => w.agent))].map((agent) => {
    const attempts = s.wakes.filter((w) => w.agent === agent);
    const handoffs = (s.session_handoffs ?? []).filter((h) => h.agent === agent);
    const detail = [`嘗試 ${attempts.length}`, `接回 ${attempts.filter((w) => w.session).length}`, `交接 ${handoffs.length}`];
    const why = handoffs.map((h) => `${h.reason}${h.context_tokens && h.context_window ? ` ${tokens(h.context_tokens)}/${tokens(h.context_window)}` : ""}`);
    return `  喚醒：${shownName(agent, s.instances)} ${wokenDispatches(s.dir, agent).size} 次（${detail.join("、")}${why.length ? `：${why.join("、")}` : ""}）`;
  });
  return [...out, ...(s.wake_exceptions ?? []).map((e) => `  超過上限（人工核准）：${shownName(e.agent, s.instances)} +${e.extra}，${clip(e.reason, 200)}`)];
}

/** What a run is doing / did, one line per wake. */
function describeRun(s: RunReport, now: number, c: Paint, limit = Infinity): string[] {
  const lines = [
    `${c.bold("執行 " + runLabel(s))}  [${stateColor(c, reportLabel(s))}]  輪次 ${roundsText(s)}  輸出 tokens ${tokens(s.output_tokens)}${cacheText(s.cache_read_tokens, s.cache_write_tokens) ? `  ${cacheText(s.cache_read_tokens, s.cache_write_tokens)}` : ""}`,
    `  任務：${taskText(s)}`,
    ...(s.pause_requested ? ["  已要求暫停，等待安全點"] : []),
    ...deliveryLines(s, "  "),
  ];
  const steps = stepsLine(s.steps, c);
  if (steps) lines.push(`  進度：${steps}`);
  if (s.outcome_note) lines.push(`  結果說明：${s.outcome === "blocked" && s.end_reason === "paused" ? s.outcome_note : clip(s.outcome_note, 200)}`);
  if (s.verification) lines.push(`  驗證：${clip(s.verification, 200)}`);
  for (const n of s.notes ?? []) lines.push(`  ${c.yellow("⚠ " + clip(n, 200))}`);
  lines.push(...wakeCountLines(s));
  const override = roundOverrideOf.get(s);
  if (override) lines.push(`  輪數上限（run 覆寫）：${override.limit || "不限"}（專案 ${override.project_max_rounds || "不限"}）${override.reason ? `，${clip(override.reason, 200)}` : ""}`);
  const wakes = s.wakes ?? [];
  if (wakes.length > limit) lines.push(c.dim(`  … 省略較早的 ${wakes.length - limit} 筆（不帶 --monitor 可看完整紀錄）`));
  for (const w of limit < wakes.length ? wakes.slice(-limit) : wakes) {
    lines.push(
      `  #${w.round} ${c.cyan(shownName(w.agent, s.instances))} ${okText(c, w.ok)} (${Math.round(w.duration_ms / 1000)}s, ${w.output_tokens === undefined ? "n/a" : tokens(w.output_tokens)} tok) — ${handlingText(w.handling)}`,
      `      → ${sentText(w.sent)}`,
    );
  }
  for (const [agent, a] of Object.entries(s.active ?? {})) {
    lines.push(`  #${a.round} ${c.cyan(shownName(agent, s.instances))} ${c.green(`工作中 ${since(a.since, now)}`)} — ${handlingText(a.handling)}`);
  }
  return lines;
}

const MONITOR_WAKES = 3;

/** Live view: summary and agent table, plus the latest run and any run still going, wake by wake. */
export function formatMonitor(project: ResolvedProject, now = Date.now(), color = false): string {
  const c = paint(color);
  const runs = listRuns(project, 50).filter((r, i) => i === 0 || (!r.state.end_reason && runIsAlive(r.state, project)));
  const out = [formatStatus(project, now, color), "", c.bold("執行紀錄（最新／執行中）：")];
  if (runs.length === 0) out.push("  無");
  for (const r of runs) out.push("", ...describeRun(buildRunReport(r, project, { detail: false }), now, c, MONITOR_WAKES));
  return out.join("\n");
}

/** Plain `status`: the status page followed by the full wake-by-wake record of the latest run. */
export function formatStatusWithLog(project: ResolvedProject, now = Date.now(), color = false): string {
  const c = paint(color);
  const report = buildStatusReport(project);
  const out = [formatStatusReport(report, now, color)];
  if (report.run) out.push("", c.bold("執行紀錄："), ...describeRun(report.run, now, c, Infinity));
  return out.join("\n");
}

/** One run in full: header, every wake, the final result, and where its logs live. */
export function formatRunDetail(run: { dir: string; state: RunState }, now = Date.now(), color = false, project?: ResolvedProject): string {
  return formatRunReport(buildRunReport(run, project, { detail: false }), now, color);
}

export function formatRunReport(r: RunReport, now = Date.now(), color = false): string {
  const c = paint(color);
  const out = [...describeRun(r, now, c, Infinity)];
  if (r.result_path) out.push("", c.bold("結果（" + r.result_path + "）："), fs.readFileSync(r.result_path, "utf8").trimEnd());
  out.push("", c.dim(`目錄：${r.dir}`));
  return out.join("\n");
}

/** Every run of the project, newest first: id, state, rounds, progress and task. */
export function formatTaskList(project: ResolvedProject, color = false): string {
  return formatTaskListReport(buildTaskListReport(project), color);
}

export function formatTaskListReport(report: TaskListReport, color = false): string {
  const c = paint(color);
  const runs = report.runs;
  const head = `${c.bold("專案：")}${report.project.name}  ${c.dim(`（共 ${runs.length} 個任務）`)}`;
  if (!runs.length) return `${head}\n\n無執行紀錄。`;
  const named = runs.some((s) => s.name);
  const header = [...(named ? ["名稱"] : []), "ID", "狀態", "輪次", "目前步驟", "任務"];
  const rows = [header];
  for (const s of runs) {
    rows.push([
      ...(named ? [s.name ?? ""] : []),
      s.run_id,
      reportLabel(s),
      roundsText(s),
      s.steps?.length ? (s.current_step ? clip(s.current_step, 30) : "全部完成") : "-",
      clip(taskText(s), 60),
    ]);
  }
  const w = header.map((_, i) => Math.max(...rows.map((r) => cols(r[i] ?? ""))));
  const line = (r: string[], ri: number) =>
    r
      .map((t, i) => {
        const p = i === r.length - 1 ? t : padCols(t, w[i] ?? 0);
        return ri === 0 ? c.bold(p) : i === (named ? 2 : 1) ? stateColor(c, t) + " ".repeat(Math.max(0, (w[i] ?? 0) - cols(t))) : p;
      })
      .join("  ")
      .trimEnd();
  const table = rows.map(line);
  table.splice(1, 0, c.dim(w.map((n) => "-".repeat(n)).join("  ")));
  return [head, "", ...table, "", c.dim("接續中斷的任務：agent-lyceum resume <ID> -p " + report.project.name)].join("\n");
}

export function formatStatus(base: ResolvedProject, now = Date.now(), color = false): string {
  return formatStatusReport(buildStatusReport(base), now, color);
}

const shortSec = (sec: number) => (sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, "0")}s`);
/** `runtime/model`, or the runtime alone for its default model (cooldown keys end in `/` then). */
const modelName = (key: string) => key.replace(/\/$/, "");

/** Agents running on a backup and models cooling down; empty for a run without fallback. */
function fallbackLines(agents: AgentReport[], c: Paint): string[] {
  const out: string[] = [];
  for (const a of agents) {
    if (a.fallback) out.push(`  ${c.cyan(a.name)} ${c.yellow(`備援中 fallback: ${a.fallback.kind}`)} (${modelName(`${a.runtime ?? "?"}/${a.model ?? ""}`)})`);
    for (const k of a.cooldowns ?? []) out.push(`  ${c.cyan(a.name)} ${c.yellow(`冷卻中：${modelName(k.model)} 剩 ${shortSec(k.remaining_sec)}`)}（${k.kind}）`);
  }
  return out;
}

/** Proposals waiting for the lead (spec 30), for the human page only: `status --json` stays as it was (it carries `schema_version: 1` for the web monitor). */
const pendingOf = new WeakMap<StatusReport, { count: number; oldest?: string }>();
/** Runs of the project that await a human review, kept off the report so `status --json` only gains `run.review`. */
const reviewQueueOf = new WeakMap<StatusReport, { run_id: string; review: string; reason: string }[]>();

/** Agents whose latest wake ran on a tiered model below the ceiling; kept off the report so `status --json` is unchanged. */
const belowCeiling = new WeakMap<StatusReport, Set<string>>();

/** An agent whose latest wake ran on a model below its ceiling (spec 24.9): one line each, in agent order. */
function tierLines(report: StatusReport, c: Paint): string[] {
  const out: string[] = [];
  const wakes = report.run?.wakes ?? [];
  for (const a of report.agents) {
    const last = wakes.filter((w) => w.agent === a.name).at(-1);
    if (last?.tier && last.runtime && belowCeiling.get(report)?.has(a.name)) out.push(`  ${c.cyan(a.name)} ${c.yellow(`tier ${last.tier}`)}（${modelName(`${last.runtime}/${last.model ?? ""}`)}）`);
  }
  return out;
}

export function formatStatusReport(report: StatusReport, now = Date.now(), color = false): string {
  const c = paint(color);
  const run = report.run;
  const header = ["成員", "執行環境", "未讀", "上次喚醒"];
  const rows = [header];
  for (const a of report.agents) {
    const lw = a.last_wake;
    rows.push([(a.instance && a.instance >= 2 && a.role ? `${a.role} #${a.instance}` : a.name) + (a.lead ? " (lead)" : ""), a.runtime ?? "?", String(a.unread), lw ? `${lw.ok ? "成功" : "失敗"} ${lw.at}` : "-"]);
  }
  const w = header.map((_, i) => Math.max(...rows.map((r) => cols(r[i] ?? ""))));
  // Pad on the plain text first so ANSI codes never skew the column widths.
  const cell = (r: string[], ri: number, i: number): string => {
    const text = r[i] ?? "";
    const t = i === r.length - 1 ? text : padCols(text, w[i] ?? 0); // no trailing padding, as in plain output
    if (ri === 0) return c.bold(t);
    if (i === 0) return text.endsWith("(lead)") ? c.cyan(t) : t;
    if (i === 2) return text === "0" ? c.dim(t) : c.yellow(t);
    if (i === 3) return text.startsWith("失敗") ? c.red(t) : text.startsWith("成功") ? c.green(t) : c.dim(t);
    return t;
  };
  const table = rows.map((r, ri) => r.map((_, i) => cell(r, ri, i)).join("  ").trimEnd());
  table.splice(1, 0, c.dim(w.map((n) => "-".repeat(n)).join("  ")));

  const lines = [`${c.bold("專案：")}${report.project.name}  ${c.dim(`（repo：${report.project.dir}）`)}`, "", ...summaryBlock(run, now, c), "", ...table];
  const fb = fallbackLines(report.agents, c);
  if (fb.length) lines.push("", ...fb);
  const tl = tierLines(report, c);
  if (tl.length) lines.push(...(fb.length ? [] : [""]), ...tl);
  if (run) lines.push("", `輸出 tokens：${tokens(run.output_tokens)}${cacheText(run.cache_read_tokens, run.cache_write_tokens) ? `　${cacheText(run.cache_read_tokens, run.cache_write_tokens)}` : ""}`);
  if (report.memory_advice?.length) lines.push("", `記憶：${report.memory_advice.join("；")}（建議執行 agent-lyceum tidy -p ${report.project.name}；status 只提示，不會自動整理）`);
  if (report.cleanup_advice?.length) lines.push("", `清理：${report.cleanup_advice.join("；")}（建議先執行 agent-lyceum clear --merged --dry-run -p ${report.project.name}；status 只提示，不會自動刪除）`);
  const queue = reviewQueueOf.get(report);
  if (queue) lines.push("", "Needs review:", ...queue.map((q) => `  ${q.run_id}  ${q.review}  ${q.reason}`.trimEnd()));
  const waiting = pendingOf.get(report);
  if (waiting) lines.push("", `提案：${waiting.count} 筆待審${waiting.oldest ? `（最舊 ${waiting.oldest}）` : ""}（agent-lyceum proposals review -p ${report.project.name}；status 只提示，不會自動審）`);
  return lines.join("\n");
}
