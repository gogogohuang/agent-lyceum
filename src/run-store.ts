import { PlanRecord, type Plan } from "./solo-plan.js";
import type { InstanceChoice } from "./instance-choice.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ResolvedProject } from "./config.js";
import { synthesizeSlots } from "./instances.js";
import type { DigestSection, Step } from "./format.js";
import { atomicWrite } from "./fs-util.js";
import { EFFORTS, type Effort, ERROR_KINDS, RUNTIMES, type ErrorKind, type Runtime, type RunOutcome, type Tier } from "./schema.js";
import type { ResultBranch } from "./worktree.js";
import type { ReviewRecord, WorkerRef } from "./attribution.js";
import type { MailSession, SessionHandoff, WakeException } from "./session-continuity.js";
import type { RoundOverride } from "./round-limit.js";
import type { UsageBaseline } from "./usage-normalize.js";
import { EvidenceMarker } from "./solo-evidence-stage.js";
import { WorkflowState } from "./solo-workflow.js";

export const STATE_FILE = "state.json";
/** The newest state format this version reads. */
export const STATE_SCHEMA_VERSION = 5;
/** What a new run is written as: v3 only appears when the first parallel task opens instances (spec 23.6); v4 only on a run that works in the project checkout on its own branch. */
export const NEW_RUN_SCHEMA_VERSION = 2;
/** What a run that works in the project checkout on its own branch is written as; opening instances never lowers it. */
export const CHECKOUT_SCHEMA_VERSION = 4;

/** Refuse a state newer than `supported`, before anything is written (the failure an older binary gives a v3 run). */
export function assertSupportedVersion(version: number | undefined, supported: number, file: string): void {
  if ((version ?? 1) > supported) {
    throw new Error(`Run state ${file} uses schema_version ${version}, newer than this agent-lyceum understands (${supported}). Upgrade agent-lyceum.`);
  }
}

export type EndReason = "done" | "idle" | "max_rounds" | "lead_failed" | "agent_failed" | "cancelled" | "waiting" | "paused" | "wake_limit";
export type MailLayout = "run" | "legacy";

export interface WakeTopic {
  from: string;
  type: string;
  subject: string;
  /** What the message is about, in one line. */
  brief?: string;
  /** The same, as short readable sections by message type (see `digestOf`). */
  digest?: DigestSection[];
}

export interface SentTopic {
  to: string;
  type: string;
  subject: string;
}

export interface ActiveWake {
  /** Actual Solo attempt, retained if resume converts it to an interrupted wake. */
  runtime?: Runtime;
  read_only?: true;
  round: number;
  since: string;
  handling: WakeTopic[];
}

export interface WakeRecord {
  round: number;
  agent: string;
  at: string;
  duration_ms: number;
  ok: boolean;
  output_tokens?: number;
  /** Prompt-cache input tokens read / written by this wake (claude only). */
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  handling: WakeTopic[];
  /** Mail this wake handed to others; `to` is "(done)" for the lead's final message. */
  sent?: SentTopic[];
  error?: string;
  /** With a fallback chain only: the runtime and model this call ran on. */
  runtime?: Runtime;
  model?: string;
  /** With a fallback chain only: the `runtime/model` this call replaced (set on a backup's calls). */
  fallback_from?: string;
  /** With a fallback chain only: why the call failed. */
  kind?: ErrorKind;
  /** The tier this wake ran at (spec 24): set only when every mail it handled carried a valid one. */
  tier?: Tier;
  /** The wake was not allowed to edit the repo. */
  read_only?: true;
  workspace_check?: "clean" | "changed" | "unknown";
  /** A verification-only wake for a reconciled timeout, bound to its saved head. */
  timeout_result?: string;
  /** The wake continued the agent's session from earlier mail (#376). */
  session?: "resumed";
  /** The session's context after the last model call, and that model's window, when the runtime reports them. */
  context_tokens?: number;
  context_window?: number;
}

/** A model given up on during a wake with a fallback chain, for `failure.tried`. */
export interface TriedModel {
  runtime: Runtime;
  model?: string;
  kind?: ErrorKind;
  error?: string;
}

/** The run stopped because an agent kept failing: who, the last error, how many times it was called; `tried` only with a fallback chain. */
export interface RunFailure {
  agent: string;
  error?: string;
  attempts: number;
  tried?: TriedModel[];
}

/** What one verify command did (spec 27.7). `log` is relative to the run dir. */
export interface VerifyCommandRecord {
  /** Solo command identity, including the configured timeout. */
  command_digest?: string;
  name: string;
  exit: number | null;
  ms: number;
  timed_out: boolean;
  log: string;
  /** Set when the command could not be started (for example no shell). */
  error?: string;
  /** spec 28: hash of the failure (name, status, normalised last lines); only on a failed command. */
  fingerprint?: string;
}

/** One verification of a lead's `done` (spec 27.7). `diff_hash` is the git tree of the lead's workspace when it started; absent outside a git repo. */
export interface VerifyRecord {
  selection_key?: string;
  selection_signal?: "compiler" | "assertion" | "permission" | "missing_dependency";
  at: string;
  passed: boolean;
  /** The `done` mail's source id. */
  source: string;
  diff_hash?: string;
  /** Solo verification snapshot. Command definitions are hashed to avoid copying secrets. */
  input_digest?: string;
  response_digest?: string;
  commands_digest?: string;
  head?: string;
  /** spec 28: this done was stopped as a repeat, in this segment (state.reopened length). */
  repeat_stop_segment?: number;
  commands: VerifyCommandRecord[];
}

export interface RunState {
  /** 1 for runs written before versioning; 2 for runs with their own mailboxes. */
  schema_version: number;
  /** "run": mail lives under the run dir. "legacy": the shared project mailboxes of older versions. */
  mail_layout: MailLayout;
  run_id: string;
  project: string;
  task_source: "text" | "file";
  task_path?: string;
  /** Explicit references from the latest user follow-up. */
  task_epoch?: number;
  followup_references?: string[];
  started_at: string;
  ended_at?: string;
  rounds: number;
  max_rounds: number;
  end_reason?: EndReason;
  /** How the work turned out; absent on runs that ended before outcomes existed. */
  outcome?: RunOutcome;
  /** Why the outcome is not what the lead declared (completion contract not met, legacy done, ...). */
  outcome_note?: string;
  /** First lines of the lead's `## Verification`, for display. */
  verification?: string;
  /** How many `done` mails were sent back because they broke the completion contract. */
  done_rejections?: number;
  /** Solo: source id of the `done` sent back because it mentioned a refused Git write (once per segment, reset at reopen). */
  commit_block?: string;
  /** Solo pipeline: how the independent review ended. Absent when the pipeline did not run. `completed` alone does not mean reviewed. */
  review?: "pass" | "exhausted" | "fail" | "skipped";
  /** Solo pipeline: a person has to look at this delivery before it is merged. */
  needs_human_review?: boolean;
  /** Current selection or delivery failure shown in status. */
  skill_issue?: string;
  selection_block?: string;
  /** Missed deliveries keyed by member and sorted task IDs. */
  skill_delivery_issues?: Record<string, string>;
  /** Why `review` is `skipped` (spec 36 D-11). Absent otherwise and on older runs. */
  review_reason?: string;
  runtime_skip?: string;
  solo_plans?: Plan[];
  review_rounds?: number;
  workflow?: WorkflowState;
  verify_done?: z.infer<typeof EvidenceMarker>;
  solo_project_cross?: true;
  solo_task_cross?: true;
  solo_pin?: { runtime: Runtime; model?: string; effort?: Effort };
  /** Original task followed by distinct explicit requests. Absent on legacy runs. */
  deliveries?: string[];
  /** Spec 27: one record per verification the dispatcher ran, oldest first (kept across reopens). */
  verify?: VerifyRecord[];
  /** Spec 27: `done` reports sent back because a verify command failed, in the current segment (reset at reopen). */
  verify_rejections?: number;
  /** Spec 27: source ids of the `done` files already counted in `verify_rejections`, so a replay does not count twice. */
  verify_rejected?: string[];
  /** How many malformed `ask` mails each agent had sent back (the limit is MAX_ASK_REJECTIONS). */
  ask_rejections?: Record<string, number>;
  /** Recovery remarks (interrupted attempts whose side effects may have happened). */
  notes?: string[];
  /** "worktree": non-lead agents work in their own git worktrees. */
  workspace_mode?: "shared" | "worktree" | "checkout";
  /** Checkout runs (schema 4): the branch the lead works on, fixed when the run started; never recomputed from the lead's current name. */
  task_branch?: string;
  /** Checkout runs: the remote ref (`origin/main`) the run was cut from, the commit it pointed at, and the `origin` URL then. */
  base_ref?: string;
  base_sha?: string;
  local_approval?: string;
  origin_url?: string;
  /** Checkout runs (schema 4): written by whoever starts the run; this session only keeps it. */
  checkout_from?: string;
  /** Checkout runs: the task mail reached the lead's inbox. A checkout run without it is never resumed (nothing says what was sent). */
  task_sent?: true;
  /** Set when the run was started with `run --agent <name>`: that member works alone (a resumed run keeps it). */
  solo_agent?: string;
  /** Pin OS isolation across retries, resume, review and delivery checks. */
  isolated?: true;
  recovery?: string;
  /** Agents whose finished work could not be brought into the repo yet; their work is kept on their branch. */
  blocked_integrations?: { agent: string; branch: string; reason: string; report: string }[];
  /** Snapshots of the repo taken so far (`refs/agent-lyceum/<run>/base-<n>`). */
  snapshots?: number;
  /** Concurrent runs: where the lead's work ended up (`git merge <branch>`). Set when the run ends. */
  result_branch?: ResultBranch;
  /** Set when the run started with the lead in its own worktree (isolation mode); its resumes keep that, whatever the config says later. */
  lead_workspace?: true;
  /** Reviews given in this run (a reply's `verdict:`), oldest first; written into the lead's commit as `Reviewed-by`. */
  reviews?: ReviewRecord[];
  /** Ignored-file metadata before the first borrowed read-only wake. */
  ignored_baseline?: string;
  /** Consecutive verified read-only Host documents, starting at the original task. */
  readonly_epochs?: number;
  write_authorized?: boolean;
  review_url?: string;
  review_version?: "current" | "changed" | "unknown";
  review_target?: import("./attribution.js").ReviewTarget;
  /** Members whose files were brought into the repo, with the model they last ran on; written into the lead's commit as `Implemented-by`. */
  implementers?: WorkerRef[];
  /** The pull request the dispatcher opened for this run (when the lead asked for one and it worked). */
  pr_url?: string;
  sessions: Record<string, string>;
  /**
   * Which mail each `sessions` entry belongs to (`mailTag` of the message ids).
   * Absent on runs saved before a session was tied to its mail. A redo resumes an entry only when this matches.
   */
  session_mail?: Record<string, string>;
  /** Per agent, the session its next mail continues (`resume_across_mail`). Independent of `sessions`. */
  mail_sessions?: Record<string, MailSession>;
  /** Sessions replaced by a new one that got a handoff. Not wake-ups of their own. */
  session_handoffs?: SessionHandoff[];
  /** Wake-ups past the per-agent limit that a person approved, with the reason. */
  wake_exceptions?: WakeException[];
  output_tokens: number;
  /** Run totals of the wakes' prompt-cache input tokens (0 for runs before this was recorded, and for codex). */
  cache_read_tokens: number;
  cache_write_tokens: number;
  /**
   * Codex reports thread-cumulative usage; per session key, the counts after the last finished attempt, so the next
   * resume can subtract them (see `normalizeUsage`). Absent on runs saved before, and for other runtimes.
   */
  usage_baselines?: Record<string, UsageBaseline>;
  /**
   * `wakes.length` this version has accounted for in `usage_baselines`. A resume that finds a different count knows an older
   * binary added wakes without moving the baselines, and marks them all stale. Absent (or malformed) counts as unknown.
   */
  usage_wakes?: number;
  /** `runtime`/`model` only for agents with a fallback chain. */
  last_wake: Record<string, { at: string; ok: boolean; error?: string; runtime?: Runtime; model?: string; tier?: Tier }>;
  /** Process running this dispatcher, so a monitor can tell "running" from "interrupted". */
  pid: number;
  /** Changes on every dispatch, including resumes within the same process. */
  pause_epoch?: string;
  /** One line describing the run's task. */
  task_summary: string;
  /** Agents being woken right now and what they were asked to handle. */
  active: Record<string, ActiveWake>;
  /** Finished wakes, oldest first. */
  wakes: WakeRecord[];
  quota_resume?: { runId: string; dueAt: string; limit: 1; status: "pending" | "consumed" | "cancelled" };
  /** Set when the run stopped because an agent kept failing: who, the last error, how many times it was called. */
  failure?: RunFailure;
  /** Models cooling down after `rate_limit`/`quota` (`<runtime>/<model>` → until when); absent until one is. */
  cooldowns?: Record<string, { until: string; kind: ErrorKind }>;
  /** Checklist progress: seeded from the task, then replaced by the lead's latest `## Steps` (after a reopen, added to `step_base`). */
  steps?: Step[];
  /** The checklist as it stood at the last reopen: the follow-up's steps are shown after it, and its open steps do not hold up the follow-up's done. */
  step_base?: Step[];
  /** Readable name; lets `resume`, `clear` and `status` find the run without its id. Absent on runs from older versions. */
  name?: string;
  /** Set by `run --tidy`: this run only tidies existing commits. The web console marks it and disables its controls. */
  tidy?: boolean;
  /** One entry per time a finished run was reopened with a follow-up. */
  reopened?: { at: string; review_fix?: boolean }[];
  /** `rounds` at the last human follow-up; the round limit counts from here. */
  round_floor?: number;
  /** Every `--max-rounds` given for this run, oldest first; see `activeRoundOverride` for the one in force. Absent without one. */
  max_rounds_overrides?: RoundOverride[];
  /** Dispatcher-owned question batch for a pending project instance choice. */
  instance_question?: string;
  /** Same-role instances opened in this run (spec 23.6); present only from the first parallel task on, together with `schema_version` 3. */
  instances?: InstanceTable;
}

/** `roles[<role>]`: the role's open instances in number order, `[0]` is the role itself. Only grows. */
export interface InstanceTable {
  roles: Record<string, string[]>;
}

/** `20261006T010203456Z-<128 random bits>`: sorts by start time and cannot collide, even for two starts in one millisecond. */
export function newRunId(d = new Date()): string {
  const t = d.toISOString().replace(/[-:]/g, "").replace(/\.(\d+)Z$/, "$1Z");
  return `${t}-${crypto.randomBytes(16).toString("hex")}`;
}

const nonNeg = z.number().finite();
const CooldownEntry = z.object({ until: z.string(), kind: z.enum(ERROR_KINDS) });

/** `state.cooldowns` is advisory: keep the entries that parse and drop the rest, so one bad entry never makes the run unreadable. */
function lenientCooldowns(raw: unknown): RunState["cooldowns"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: NonNullable<RunState["cooldowns"]> = {};
  for (const [k, v] of Object.entries(raw)) {
    const e = CooldownEntry.safeParse(v);
    if (e.success) out[k] = e.data;
  }
  return out;
}
const count = z.number().finite().nonnegative().optional();
const BaselineEntry = z.object({
  thread_id: z.string().min(1),
  input_tokens: count,
  output_tokens: count,
  cache_read_tokens: count,
  cache_write_tokens: count,
  stale: z.literal(true).optional(),
});

/** `state.usage_baselines` is advisory too: a malformed entry is dropped (the next resume then reports usage as n/a). */
function lenientBaselines(raw: unknown): RunState["usage_baselines"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: NonNullable<RunState["usage_baselines"]> = {};
  for (const [k, v] of Object.entries(raw)) {
    const e = BaselineEntry.safeParse(v);
    if (e.success) out[k] = e.data;
  }
  return out;
}
const wholeNumber = z.number().int().nonnegative();
export const RoundOverrideEntry = z.object({
  value: wholeNumber,
  limit: wholeNumber,
  project_max_rounds: wholeNumber,
  segment: wholeNumber,
  reason: z.string().optional(),
  at: z.string(),
});
const WireState = z
  .object({
    schema_version: z.number().int().optional(),
    mail_layout: z.enum(["run", "legacy"]).optional(),
    run_id: z.string().min(1),
    project: z.string().optional(),
    task_source: z.enum(["text", "file"]).optional(),
    task_path: z.string().optional(),
    ignored_baseline: z.string().optional(),
    readonly_epochs: z.number().int().positive().optional(),
    write_authorized: z.boolean().optional(),
    review_url: z.string().min(1).optional(),
    review_version: z.enum(["current", "changed", "unknown"]).optional(),
    task_epoch: z.number().int().nonnegative().optional(),
    followup_references: z.array(z.string()).optional(),
    started_at: z.string().optional(),
    ended_at: z.string().optional(),
    rounds: nonNeg.optional(),
    max_rounds: nonNeg.optional(),
    end_reason: z.enum(["done", "idle", "max_rounds", "lead_failed", "agent_failed", "cancelled", "waiting", "paused", "wake_limit"]).optional(),
    outcome: z.enum(["completed", "partial", "blocked", "failed", "waiting", "cancelled"]).optional(),
    outcome_note: z.string().optional(),
    verification: z.string().optional(),
    done_rejections: nonNeg.optional(),
    commit_block: z.string().optional(),
    review: z.enum(["pass", "exhausted", "fail", "skipped"]).optional(),
    needs_human_review: z.boolean().optional(),
    skill_issue: z.string().optional(),
    selection_block: z.string().regex(/^[123]:[a-f0-9]{64}$/).optional(),
    skill_delivery_issues: z.record(z.string(), z.string()).optional(),
    review_reason: z.string().optional(),
    runtime_skip: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    solo_plans: z.array(PlanRecord).optional(),
    review_rounds: z.number().int().nonnegative().optional(),
    workflow: WorkflowState.optional(),
    verify_done: EvidenceMarker.optional(),
    solo_project_cross: z.literal(true).optional(),
    solo_task_cross: z.literal(true).optional(),
    solo_pin: z.object({ runtime: z.enum(RUNTIMES), model: z.string().optional(), effort: z.enum(EFFORTS).optional() }).optional(),
    deliveries: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).optional(),
    verify: z.array(z.any()).optional(),
    verify_rejections: nonNeg.optional(),
    verify_rejected: z.array(z.string()).optional(),
    notes: z.array(z.string()).optional(),
    ask_rejections: z.record(z.string(), nonNeg).optional(),
    sessions: z.record(z.string(), z.string()).optional(),
    session_mail: z.record(z.string(), z.string()).optional(),
    mail_sessions: z.record(z.string(), z.any()).optional(),
    session_handoffs: z.array(z.any()).optional(),
    wake_exceptions: z.array(z.object({ agent: z.string(), extra: z.number().int().positive(), reason: z.string(), at: z.string() })).optional(),
    output_tokens: nonNeg.optional(),
    cache_read_tokens: nonNeg.optional(),
    cache_write_tokens: nonNeg.optional(),
    last_wake: z.record(z.string(), z.any()).optional(),
    pause_epoch: z.string().regex(/^[a-f0-9]{32}$/).optional(),
    pid: z.number().optional(),
    task_summary: z.string().optional(),
    active: z.record(z.string(), z.any()).optional(),
    wakes: z.array(z.any()).optional(),
    solo_agent: z.string().optional(),
    recovery: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    reviews: z.array(z.any()).optional(),
    implementers: z.array(z.any()).optional(),
    steps: z.array(z.object({ text: z.string(), done: z.boolean() })).optional(),
    quota_resume: z.object({
      runId: z.string(), dueAt: z.string().datetime(), limit: z.literal(1),
      status: z.enum(["pending", "consumed", "cancelled"]),
    }).optional(),
    failure: z
      .object({
        agent: z.string(),
        error: z.string().optional(),
        attempts: z.number(),
        tried: z.array(z.object({ runtime: z.enum(RUNTIMES), model: z.string().optional(), kind: z.enum(ERROR_KINDS).optional(), error: z.string().optional() })).optional(),
      })
      .optional(),
    cooldowns: z.unknown().transform(lenientCooldowns).optional(),
    usage_baselines: z.unknown().transform(lenientBaselines).optional(),
    usage_wakes: z.unknown().transform((v) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined)).optional(),
    step_base: z.array(z.object({ text: z.string(), done: z.boolean() })).optional(),
    name: z.string().optional(),
    tidy: z.boolean().optional(),
    reopened: z.array(z.object({ at: z.string(), review_fix: z.boolean().optional() })).optional(),
    round_floor: nonNeg.optional(),
    max_rounds_overrides: z.array(RoundOverrideEntry).optional(),
    task_branch: z.string().optional(),
    base_ref: z.string().optional(),
    base_sha: z.string().optional(),
    local_approval: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    origin_url: z.string().optional(),
    checkout_from: z.string().optional(),
    task_sent: z.literal(true).optional(),
    instance_question: z.string().optional(),
    instances: z.object({ roles: z.record(z.string(), z.array(z.string()).min(1)) }).optional(),
  })
  .passthrough();

/** A fresh v2 state; every collection present. */
export function newRunState(init: Partial<RunState> & { run_id: string }): RunState {
  return normalize({ ...init, schema_version: NEW_RUN_SCHEMA_VERSION, mail_layout: init.mail_layout ?? "run" });
}

function normalize(w: z.infer<typeof WireState>): RunState {
  const version = w.schema_version ?? 1;
  return {
    ...(w as object),
    schema_version: version,
    mail_layout: version >= 2 ? (w.mail_layout ?? "run") : "legacy",
    run_id: w.run_id,
    project: w.project ?? "",
    task_source: w.task_source ?? "text",
    started_at: w.started_at ?? "",
    rounds: w.rounds ?? 0,
    max_rounds: w.max_rounds ?? 0,
    sessions: w.sessions ?? {},
    output_tokens: w.output_tokens ?? 0,
    cache_read_tokens: w.cache_read_tokens ?? 0,
    cache_write_tokens: w.cache_write_tokens ?? 0,
    last_wake: w.last_wake ?? {},
    pid: w.pid ?? 0,
    task_summary: w.task_summary ?? "",
    active: w.active ?? {},
    wakes: w.wakes ?? [],
  } as RunState;
}

/** Read and validate `<runDir>/state.json`; throws an error naming the file and the problem. */
export function loadRunState(runDir: string): RunState {
  const file = path.join(runDir, STATE_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(`Run state not found: ${file}`);
  }
  return parseRunState(runDir, text);
}

export function parseRunState(runDir: string, text: string): RunState {
  const file = path.join(runDir, STATE_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`Run state is not valid JSON (${file}): ${(e as Error).message}`);
  }
  if (raw && typeof raw === "object" && Object.hasOwn(raw, "verify_done") && (!("schema_version" in raw) || raw.schema_version !== 6))
    throw new Error(`Unsupported verify_done marker in ${file}`);
  const parsed = WireState.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Run state is invalid (${file}): ${msg}`);
  }
  const internal = parsed.data.schema_version === 6 && parsed.data.verify_done && parsed.data.solo_agent;
  if (!internal) assertSupportedVersion(parsed.data.schema_version, STATE_SCHEMA_VERSION, file);
  if ((parsed.data.schema_version === 5 || !!internal) !== Boolean(parsed.data.workflow)) throw new Error(`Invalid workflow marker in ${file}`);
  if (!parsed.data.recovery && fs.existsSync(path.join(runDir, "recovery", "index.json"))) {
    throw new Error("Missing recovery marker in run state");
  }
  return normalize(parsed.data);
}

export function saveRunState(runDir: string, state: RunState): void {
  atomicWrite(path.join(runDir, STATE_FILE), JSON.stringify(state, null, 2));
}

/**
 * The project as one run sees it. Per-task memory is always private to the run. With the "run" layout the
 * mailboxes live inside the run dir; with "legacy" they stay the shared project mailboxes older versions used.
 */
export function bindRunProject(project: ResolvedProject, runDir: string, layout: MailLayout, instances?: InstanceTable, choice?: InstanceChoice): ResolvedProject {
  const runId = path.basename(runDir);
  const bound = Object.fromEntries(
    Object.entries(project.agents).map(([n, a]) => [n, { ...a, memory: { ...a.memory, task: path.join(project.paths.taskMemory, runId, n) } }]),
  );
  const agents = instances ? synthesizeSlots(bound, instances, (slot) => path.join(project.paths.taskMemory, runId, slot), choice) : bound;
  const paths =
    layout === "run"
      ? { ...project.paths, inboxRoot: path.join(runDir, "mail", "inbox"), outboxRoot: path.join(runDir, "mail", "outbox") }
      : project.paths;
  return { ...project, agents, paths, run: { id: runId, dir: runDir, layout } };
}

/**
 * How a finished run turned out. Runs that ended before outcomes existed have none recorded: they read as
 * partial (failed for a failed lead) and `verified: false`, never as a success nobody checked.
 */
export function outcomeOf(s: Pick<RunState, "outcome" | "end_reason">): { outcome: RunOutcome; verified: boolean } | undefined {
  if (s.outcome) return { outcome: s.outcome, verified: true };
  if (!s.end_reason) return undefined;
  return { outcome: s.end_reason === "lead_failed" || s.end_reason === "agent_failed" ? "failed" : s.end_reason === "cancelled" ? "cancelled" : s.end_reason === "waiting" ? "waiting" : s.end_reason === "wake_limit" ? "blocked" : "partial", verified: false };
}

const NAME_MAX = 30;

export function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, NAME_MAX)
    .replace(/-+$/g, "");
  return s || "task";
}

/** A named run, as `pickRunName` needs it. `live` is `runIsAlive(state, project) && !state.end_reason`. */
export type RunNameHolder = {
  name: string;
  tidy?: boolean;
  outcome?: string;
  /** The run's `end_reason`. Finished is `outcome === "completed"` and this is `"done"`. */
  end_reason?: string;
  /** Used in the note when `outcome` is absent (`end_reason`, or `interrupted` when the dispatcher is gone). */
  state?: string;
  live: boolean;
  run_id: string;
};

export type RunNamePick = { ok: true; name: string; note?: string } | { ok: false; error: string };

/** Tidy by the flag or, for older runs, by a name containing "tidy". Not live, and not a finished success. */
function unfinishedTidyHolder(h: RunNameHolder): boolean {
  const tidy = h.tidy === true || /tidy/i.test(h.name);
  const finished = h.outcome === "completed" && h.end_reason === "done";
  return tidy && !finished && !h.live;
}

/**
 * The name a `run --name` should use. A free name stays. When this run is `--tidy` and every exact holder is an
 * unfinished, not-live tidy run, the name yields to `uniqueName`. The note names the first exact holder
 * (`listRuns` order, newest first). Every other collision keeps the existing "already exists" error.
 */
export function pickRunName(input: { name: string; tidy: boolean; project: string; taken: string[]; holders: RunNameHolder[] }): RunNamePick {
  if (!input.taken.includes(input.name)) return { ok: true, name: input.name };
  const exact = input.holders.filter((h) => h.name === input.name);
  if (input.tidy && exact.length > 0 && exact.every(unfinishedTidyHolder)) {
    const holder = exact[0]!;
    const next = uniqueName(input.name, input.taken);
    const why = holder.outcome ?? holder.state ?? "unfinished";
    return { ok: true, name: next, note: `note: "${input.name}" is held by an unfinished tidy run (${why}, ${holder.run_id}); this run is named "${next}".` };
  }
  return { ok: false, error: `A run named "${input.name}" already exists in project ${input.project}.` };
}

/** `base`, or `base-2`, `base-3` … the first that is not in `taken`. */
export function uniqueName(base: string, taken: string[]): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    // The result stays within the 30 characters of a slug: trim the base, then any "-" the trim leaves at its end.
    const candidate = `${base.slice(0, Math.max(1, NAME_MAX - suffix.length)).replace(/-+$/g, "")}${suffix}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

/** How a run is named in output: `name (run_id)`, or just the id for a run without a name. */
export const runLabel = (r: { name?: string; run_id: string }): string => (r.name ? `${r.name} (${r.run_id})` : r.run_id);

export type RunRef = { dir: string; state: RunState };
export type Resolved = { ok: true; run: RunRef } | { ok: false; reason: "none" | "ambiguous"; candidates: RunRef[] };

/** Find a run by full id, exact name, or a prefix of either that matches exactly one run. An exact id or name always wins. */
export function resolveRun(runs: RunRef[], query: string): Resolved {
  const exact = runs.filter((r) => r.state.run_id === query || r.state.name === query);
  if (exact.length === 1) return { ok: true, run: exact[0] as RunRef };
  const pool = exact.length ? exact : runs.filter((r) => r.state.run_id.startsWith(query) || (r.state.name ?? "").startsWith(query));
  if (pool.length === 1) return { ok: true, run: pool[0] as RunRef };
  return { ok: false, reason: pool.length ? "ambiguous" : "none", candidates: pool };
}

/** `rounds`, or `rounds/limit` when the run has a limit. */
export const roundsLabel = (rounds: number, limit: number): string => (limit > 0 ? `${rounds}/${limit}` : String(rounds));
