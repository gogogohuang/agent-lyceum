import { tidyAgent } from "./memory-tidy.js";
import fs from "node:fs";
import path from "node:path";
import { invokeWithSandboxChecks } from "./sandbox-invocation.js";
import { realInvoker, type Invoker, type WakeResult } from "./adapters/index.js";
import { resolveMemoryRetrievalSettings, type ResolvedAgent, type ResolvedProject } from "./config.js";
import { agentForCandidate, candidatesFor, Cooldowns, defaultSleep, deferredAttempts, planAttempts, runWithFallback, type Candidate, type Tried } from "./fallback.js";
import type { DispatcherSettings, VerifySettings } from "./schema.js";
import { compareWithLastRejection, repeatAction, repeatStopNote, stoppedInSegment, withRepeatLabel } from "./repeat-detect.js";
import { commandPassed, describeFailure, rejectionMessage, runVerify, verificationSection } from "./verify.js";
import { briefOf, digestOf, doneContract, mergeSteps, parseSteps, type DoneContract } from "./format.js";
import { otherCallPrefixes, proposalForeignPrefixes, ProtectedGuard, runsStartedAfter, type GuardOptions } from "./guard.js";
import { listRunLocks, lockHolderAlive } from "./project-lock.js";
import { shortIdOf } from "./proposals.js";
import { addBatch, askersWithAnswers, askReplyPath, checkAnswers, describeCheck, isComplete, markDelivered, parseAskBody, readAskReply, renderAnswers, resolveOptionLetters, writeAskReply } from "./ask-reply.js";
import { deliver, deliverOnce, ensureAgentDirs, ensureProjectDirs, finishDone, listUnread, parseRaw, PENDING_DIR, readMessageNoFollow, rejectDone, routeOutboxes, unreadFiles, type InstanceRouting, type Message, type RouteResult } from "./mailbox.js";
import { type InstanceContainment, instanceContainment } from "./instance-containment.js";
import { DEFAULT_MAX_INSTANCES, assertInstancesResumable, heldStallKey, instanceCap, ownersOf, parseSlotName, planAssignments, roleOfName, type HeldMsg } from "./instances.js";
import { abandonClaim, attemptLogDir, sourceIdOf, beginAttempt, claimMessages, commitClaim, fault, finishAttempt, loadClaim, markOutputReady, openClaimStatusOf, parkOutbox, previousClaim, recoverRunMail, setClaimReadOnly, RouteJournal, type AttemptRecord, type ClaimRecord } from "./message-store.js";
import { createRunLog } from "./run-log.js";
import { endOutcome, resolveDoneOutcome } from "./run-outcome.js";
import { crossRuntimeBlock } from "./review-gate.js";
import { unboundCommands } from "./task-bind.js";
import { capBatch, DEFAULT_MAX_AWAKE } from "./wake-cap.js";
import { wakeIsReadOnly } from "./playbook.js";
import { coordinatePolicy, ensureReviewerProposalDir, inboxDir, osSandboxAvailable, outboxDir, proposalsDir, readOnlyPolicy, repoDirFor, sandboxCaps, sharedIndex } from "./policy.js";
import { environmentFactItems, resolveConfiguredProviders } from "./context-resolve.js";
import { taskReferences } from "./task-references.js";
import { contextItemBytes, type ContextItem } from "../packages/lyceum-ctx-tool/src/core/context-select.js";
import { memoryRetrievalItems, memoryRetrievalQuery } from "./memory-retrieval-context.js";
import { retrieveMemory, type MemoryRetrievalResult } from "./memory-retrieval.js";
import { buildSystemPromptParts, buildUserPromptWithSelection, pickMessages } from "./prompt.js";
import { dropProposalBaseline, parkDone, readVerdict, restoreProposalBaseline, revertStaleReviewerDirs, reviewClaim, reviewKey, saveProposalBaseline, sendReviewTask, snapshotReviewerDirs, winningAttempt, type ReviewerScope } from "./solo-review-io.js";
import { MAX_REVIEW_NUDGES, MAX_REVIEW_SEND_BACKS, reviewsInSegment, SOLO_REVIEW_SCHEMA_VERSION, type ReviewEnd, type ReviewReport, type SoloReviewState } from "./solo-review.js";
import { afterSilence, afterVerdict, reopened } from "./solo-review-stage.js";
import { collectDrafts, priorFailedAttempts, redoUserPromptParts, type DraftsResult, type PriorAttempt } from "./redo.js";
import { atomicWrite, readFileCapped, readRegularFileCappedNoFollow } from "./fs-util.js";
import {
  attachMemoryRetrievalMetric,
  buildWakeMetricRow,
  classifyWakeReason,
  createWakeMetricsFailureCollector,
  type WakeMemoryRetrievalMetric,
  emitWakeMetricBestEffort,
  safePromptSourceBytes,
  wakeMetricsAddMs,
  wakeMetricsDurationMs,
  wakeMetricsNow,
} from "./wake-metrics.js";
import { buildWakeSkipRow, earlierState, emitWakeSkipBestEffort, reasonFromEarlier } from "./wake-skip.js";
import type { RunOutcome } from "./schema.js";
import { isCommitId, isVerdict, trailers, withTrailers, type WorkerRef } from "./attribution.js";
import { agentGit, assertWorktreeRunnable, beginCheckoutRun, checkoutHeadProblem, collectAgentChanges, commitWorkspace, dirtyPaths, existingAgentWorkspace, finishCheckoutBranch, finishLeadBranch, git, integrateAgentChanges, prepareAgentWorkspace, recutLeadWorkspace, refusedIntegration, remoteBaseNote, borrowedEdits, restoreWorkspaceEdits, rollbackCheckoutStart, snapshotBase, snapshotCheckout, snapshotCommit, snapshotHead, toplevel, workspaceDirty, workspaceStatusPaths, workingTreeHash, PINNED_CONFIG, type AgentWorkspace, type ChangeSet, type IntegrationResult, type ResultBranch, type WorkspacePlan, type WorkspaceMode } from "./worktree.js";
import { bindRunProject, CHECKOUT_SCHEMA_VERSION, newRunId, newRunState, roundLimit, roundsLabel, saveRunState, type EndReason, type InstanceTable, type RunFailure, type RunState, type SentTopic, type VerifyRecord, type TriedModel } from "./run-store.js";
import { normalizeUsage, staleBaselines } from "./usage-normalize.js";
import { soloProject, soloReviewProject } from "./solo.js";
import { TASK_FILE_MAX, TASK_INLINE_MAX, TASK_POINTER_PREFIX, taskMessageBody, type PreparedTask } from "./task.js";
import { must } from "./assert.js";
import { buildEvalSnapshot, writeEvalSnapshot } from "./eval-snapshot.js";
import { modelForTier, wakeTier } from "./tiers.js";
import { manualPrCommands, openPullRequest, prBody, prTitle, realRunner, type CommandRunner, type PrOutcome } from "./open-pr.js";

export { newRunId };
export type { ActiveWake, EndReason, RunState, SentTopic, WakeRecord, WakeTopic } from "./run-store.js";

export const RESULT_FILE = "result.md";
/** How many times a non-conforming `done` goes back to the lead before it is accepted as `partial`. */
/** The acceptance line of a follow-up task. It names the task file, so the mail's acceptance check can see a real path. */
export function followupAcceptance(taskFile: string): string {
  return `- The follow-up's Goal is met, and every item under Acceptance criteria in \`${taskFile}\` still holds.`;
}

/** Metrics shape for a successful #212 retrieval (ids only — never excerpt/path). */
function memoryRetrievalMetricFromResult(result: MemoryRetrievalResult): WakeMemoryRetrievalMetric {
  const metric: Exclude<WakeMemoryRetrievalMetric, { error: "exception" }> = {
    durationMs: Math.round(result.durationMs),
    candidates: result.candidates,
    retrieved: result.entries.map((e) => ({
      id: `memret:${e.id}`,
      score: e.score,
      reasons: [...e.reasons],
    })),
  };
  if (result.scanTruncated) metric.scanTruncated = true;
  if (Object.keys(result.skips).length > 0) metric.skips = { ...result.skips };
  return metric;
}

export const MAX_DONE_REJECTIONS = 2;
/** How many times a malformed `ask` goes back to its sender before the lead is told instead. */
export const MAX_ASK_REJECTIONS = 2;

function parseReviewTarget(content: string): RunState["review_target"] {
  if (!/^---\r?\n/.test(content)) return undefined;
  let data: Record<string, unknown>;
  try {
    ({ data } = parseRaw(content));
  } catch {
    return undefined;
  }
  const { review_base: base, review_head: head } = data;
  if (base === undefined && head === undefined) return undefined;
  if (!isCommitId(base) || !isCommitId(head) || base.length !== head.length) {
    throw new Error("review_base and review_head must both be full lowercase Git commit IDs of the same length.");
  }
  return { base, head };
}

/** How much of the handoff index is compared; the prompts show far less. */
const INDEX_COMPARE_LIMIT = 1024 * 1024;

/** The text of a file, "" when it is missing, undefined when there is no such file for this run (no handoff folder). */
function readIndex(file: string | undefined): string | undefined {
  if (!file) return undefined;
  return readFileCapped(file, INDEX_COMPARE_LIMIT)?.text ?? "";
}

/** The `state.sessions` key of the session an agent runs in on candidate `c`: a backup has a session of its own. */
const sessionKeyOf = (agent: ResolvedAgent, c: Candidate): string => (c.primary ? agent.name : `${agent.name}@${c.key}`);

/** A backup's key is `name@runtime/model`; the primary's key is the agent name. */
const ownsSessionKey = (agent: string, key: string): boolean => key === agent || key.startsWith(`${agent}@`);

/** Stable identity of the mail this wake is handling, so a saved session can be matched to that mail only. */
const mailTag = (ids: string[]): string => [...ids].sort().join("\n");

/** Drop this agent's stored sessions. A new mail must not resume another mail's transcript. */
function dropAgentSessions(state: RunState, agent: string): void {
  for (const key of Object.keys(state.sessions)) {
    if (!ownsSessionKey(agent, key)) continue;
    delete state.sessions[key];
    if (state.session_mail) delete state.session_mail[key];
  }
}

/**
 * Keep only sessions saved for `tag` (this mail). Anything else is another mail's transcript:
 * a redo must not load it, and a retry must not fall back to it.
 */
function retainSessionsForMail(state: RunState, agent: string, tag: string): void {
  for (const key of Object.keys(state.sessions)) {
    if (!ownsSessionKey(agent, key)) continue;
    if (state.session_mail?.[key] === tag && state.sessions[key]) continue;
    delete state.sessions[key];
    if (state.session_mail) delete state.session_mail[key];
  }
}

/** Why `key` is cooling down, for a message. */
const cooldownKind = (cd: Cooldowns, key: string): string => cd.toJSON()[key]?.kind ?? "unknown";

/** `runtime/model`, or the runtime alone for its default model. */
const modelLabel = (c: { runtime: string; model?: string }): string => (c.model ? `${c.runtime}/${c.model}` : c.runtime);

/** Each model given up on once, in order, with its last failure (retries on the same model are one entry). */
function lastPerModel(tried: Tried[]): TriedModel[] {
  const out: TriedModel[] = [];
  for (const t of tried) {
    const last = out.at(-1);
    const entry = { runtime: t.runtime, ...(t.model ? { model: t.model } : {}), ...(t.kind ? { kind: t.kind } : {}), ...(t.error ? { error: t.error } : {}) };
    if (last && last.runtime === t.runtime && last.model === t.model) out[out.length - 1] = entry;
    else out.push(entry);
  }
  return out;
}

/** How one agent's wake-up ended. */
type WakeOutcome = { ok: boolean; cancelled?: boolean; error?: string; attempts?: number; tried?: TriedModel[] };

export interface RunSummary {
  runId: string;
  /** The run's name; absent on runs from older versions. */
  name?: string;
  runDir: string;
  rounds: number;
  endReason: EndReason;
  /** How the work turned out; only "completed" means success. */
  outcome: RunOutcome;
  outcomeNote?: string;
  verification?: string;
  /** Spec 27: the dispatcher's own verification of this done, when `verify` is configured and ran. */
  dispatcherVerification?: { passed: boolean; text: string };
  doneMessage?: { subject: string; body: string };
  /** Set when the run waits for the user: the file with the questions. */
  askReplyPath?: string;
  /** Concurrent runs: the branch holding the lead's work. */
  resultBranch?: ResultBranch;
  /** The lead asked for a pull request: what became of it. */
  pr?: PrOutcome;
  /** The project's name, for the commands printed after the run. */
  project: string;
  /** The run stopped because this agent kept failing. */
  failure?: RunFailure;
}

export interface RunOptions {
  project: ResolvedProject;
  /** Name for a new run: already decided and not used by another run of the project. */
  name?: string;
  /** Run only this member of the project, alone (`run --agent`). A resumed run uses the one recorded in its state. */
  soloAgent?: string;
  /** The member who reviews the solo agent's `done` before the run ends (`run --reviewer`, spec 31). New runs only; a resumed run uses its state. */
  soloReviewer?: string;
  /** Mark a new run as a commit tidy (`run --tidy`). */
  tidy?: boolean;
  /** The task for a new run; omit when resuming. */
  task?: PreparedTask;
  /** Continue this earlier run (same run dir, sessions and counters) instead of starting a new one. */
  resume?: RunState;
  /** Where the run's agents work, decided by `planWorkspace` before the run's lock was taken; the session never recomputes it. */
  plan: WorkspacePlan;
  /**
   * A new checkout run (`plan.taskBranch`) that has not cut its branch yet. The state is saved first (without `task_sent`), then the
   * project checkout is switched to the task branch, then the task is delivered; a failure in between is taken back. The caller holds the run lock.
   */
  startCheckout?: boolean;
  /** Reopen a done run: this text becomes a new task for the lead. Only with `resume` of a run that ended `done`. */
  followup?: { text: string };
  runDir: string;
  invoker?: Invoker;
  /** Runs git and gh for the pull request. Tests pass a fake; the default is the real thing. */
  pr?: CommandRunner;
  /** Stop the run when this fires: running agents are killed, unread mail is kept, the run ends `cancelled` and can be resumed. */
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** The wait between retries of a model with a fallback chain; tests pass one that does not wait. Default: a timer cut short by `signal`. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Containment check for an instance (spec 23.11 D-17): returns why instance `k` of `role` must not be opened (it could write the role's
   * shared memory), or undefined. Asked before activation, after an instance is created and when a run is resumed. Tests inject one.
   */
  instanceCheck?: (role: string, k: number) => string | undefined;
  /** Spec 27: kill grace and pipe wait of verify commands (milliseconds); tests shorten them. */
  verifyTiming?: { killGraceMs?: number; settleWaitMs?: number };
  /**
   * Test seam (spec 33 / #210): called at the start of `wake()` before `listUnread`, so a test can empty the inbox
   * and observe the `no-actionable-work` skip. Instance-scoped; the CLI never sets it.
   */
  beforeWakeQueue?: (agent: string) => void;
}

/**
 * Whether same-role instances are possible in this run, decided once from configuration and paths (spec 23.11 preflight, reads only): when
 * some member could run as several, the lead's prompt explains `parallel: true`. Writes nothing.
 */
function withCapability(project: ResolvedProject, mode: WorkspaceMode, check: (role: string, k: number) => string | undefined, table: InstanceTable | undefined): ResolvedProject {
  if (!project.run) return project;
  const possible = Object.keys(project.agents).some((role) => {
    if (project.agents[role]?.instance && project.agents[role]?.instance?.k !== 1) return false;
    return instanceCap(project, mode, role, check, table?.roles[role] ?? []).n > 1;
  });
  return possible ? { ...project, run: { ...project.run, instances: { max: project.dispatcher.max_instances ?? DEFAULT_MAX_INSTANCES } } } : project;
}

/**
 * A `run --tidy` runs every agent on the project's `tidy` setting (runtime, model, effort), like the other tidy wakes:
 * no configured model, tier ladder or fallback chain.
 */
export function tidyRunProject(project: ResolvedProject, tidy: boolean): ResolvedProject {
  if (!tidy) return project;
  const agents = Object.fromEntries(Object.entries(project.agents).map(([n, a]) => [n, { ...tidyAgent(a, project.tidy), tiers: undefined, fallback: [] }]));
  return { ...project, agents };
}

/** A held mail the assigner could not place this round. */
interface WaitingMail {
  id: string;
  role: string;
  to: string;
  subject: string;
  reason: string;
}

const WAIT_TEXT: Record<string, string> = {
  blocked: "its earlier work is blocked: reply to the failure about it to redo it",
  refused: "its worktree was refused",
  cap: "it is above the instance limit",
  busy: "every instance is busy",
  cooldown: "waiting for a rate-limited model to recover",
  collision: "its name is already an agent of the project",
  containment: "an instance there could write the role's shared memory",
  "unknown-slot": "no such instance",
};

/** The closed stage of a finished review, carrying what finishing the run needs so a resume can finish it the same way. */
function closedWith(next: SoloReviewState, report: ReviewReport, end: ReviewEnd): SoloReviewState {
  const stage = next.stage;
  if (stage.kind !== "closed") throw new Error(`a finished review must close its stage (got ${stage.kind})`);
  return { ...next, stage: { ...stage, report, end } };
}


export class RunSession {
  private readonly opts: RunOptions;
  private readonly resume: RunState | undefined;
  /** The handoff index as this segment started; the lead is noted when it is the same at `done`. */
  private readonly sharedAtStart: string | undefined;
  /** Set once at run start when `bind_task` names checks that are not in project.yaml. A note only; it does not change the outcome. */
  private bindNote: string | undefined;
  /** Checkout at the start of a read-only wake. The claim stores the same pair so a resume can put paths back. */
  private roSnaps = new Map<string, { head: string; dirty: string[] }>();
  private readonly invoke: Invoker;
  private readonly say: (line: string) => void;
  private readonly cfg: DispatcherSettings;
  private readonly runId: string;
  private readonly runDir: string;
  /** The project bound to this run (own memory dirs and mailboxes). Bound again when the run gets instances (spec 23.6). */
  private project: ResolvedProject;
  /** The project as configured (solo-narrowed), before it is bound to this run. */
  private readonly base: ResolvedProject;
  private readonly layout: "run" | "legacy";
  /** Roles that get no new instance in this process: a check after an instance was created found a conflict. */
  private readonly noMoreInstances = new Set<string>();
  private readonly heldLogged = new Set<string>();
  private readonly ignoredNoted = new Set<string>();
  /** Held mail the assigner left in `pending/` this round (read by the stall check). */
  private waiting: WaitingMail[] = [];
  private readonly wsMode: WorkspaceMode;
  /** D-17: the paths an instance would get against the shared memory of its role (writes nothing). */
  private readonly containment: InstanceContainment;
  private readonly instanceCheck: (role: string, k: number) => string | undefined;
  private readonly log: ReturnType<typeof createRunLog>;
  private readonly guard: ProtectedGuard;
  private readonly state: RunState;
  private endReason: EndReason | undefined;
  private doneMessage: RunSummary["doneMessage"];
  /** The lead's done file; it leaves the outbox only after the result and end state are stored. */
  private pendingDoneFile: string | undefined;
  private doneOutcome: RunOutcome | undefined;
  private doneNote: string | undefined;
  private failure: RunFailure | undefined;
  /** Models cooling down after a rate limit or quota error; one table for the run, shared by parallel wake-ups. */
  private readonly cooldowns: Cooldowns;
  private doneVerification: string | undefined;
  /** What the dispatcher's own verification of the accepted done came to (spec 27); set only when it ran. */
  private dispatcherVerification: { passed: boolean; text: string } | undefined;
  /** The accepted `done` carried `open_pr: true` (only the lead can send `done`). */
  private openPrRequested = false;
  private readonly prRunner: CommandRunner;
  /** Inbox mail each agent in the current batch is working on; it is marked read only after its output is routed. */
  private readonly claims = new Map<string, ClaimRecord>();
  private readonly noSessionNoted = new Set<string>();
  /** Git worktrees of the non-lead agents in the batch being woken (empty in shared mode and for the lead). */
  private batchSpaces: Record<string, AgentWorkspace> = {};
  /** Members whose worktree was refused (its git files were tampered with): never woken again in this run. */
  private readonly refused = new Set<string>();
  /** Concurrent runs: the lead's own git worktree for the whole run. */
  private readonly leadSpace: AgentWorkspace | undefined;
  /** The attempt that produced each batch member's output; committed together with its claim. */
  private readonly attempts = new Map<string, AttemptRecord>();

  constructor(opts: RunOptions) {

    const { task, resume, runDir } = opts;
    const reviewTarget = task ? parseReviewTarget(task.content) : undefined;
    const followupReviewTarget = opts.followup ? parseReviewTarget(opts.followup.text) : undefined;
    // A run whose slot table no longer fits the configuration is refused before anything is written.
    if (resume?.instances) {
      const soloOf = resume.solo_agent;
      const cfgBase = soloOf ? soloProject(opts.project, soloOf) : opts.project;
      assertInstancesResumable(cfgBase, resume.instances, path.basename(runDir), cfgBase.name, opts.instanceCheck ?? instanceContainment(cfgBase, runDir, resume.mail_layout).check);
    }
    if (resume?.end_reason === "waiting") RunSession.assertAnswered(runDir, resume.run_id);
    if (opts.followup && resume?.end_reason !== "done") throw new Error("followup needs a finished (done) run");
    if (!task && !resume) throw new Error("runTeam needs a task or a run to resume");
    const invoke = opts.invoker ?? realInvoker;
    const say = opts.log ?? ((s: string) => console.log(s));
    const soloName = resume ? resume.solo_agent : opts.soloAgent;
    // A solo run's reviewer: named for a new run (`soloReviewer` only), read back from the state on a resume.
    const reviewerName = resume ? resume.solo_review?.reviewer : soloName ? opts.soloReviewer : undefined;
    const base = soloName ? (reviewerName ? soloReviewProject(opts.project, soloName, reviewerName) : soloProject(opts.project, soloName)) : opts.project;
    const cfg = base.dispatcher;
    const runId = path.basename(runDir);
    const layout = resume ? resume.mail_layout : "run";
    // Each run gets its own memory directory per agent and (new runs) its own mailboxes.
    const project = bindRunProject(base, runDir, layout, resume?.instances);
    // Where agents work was decided before the lock was taken and is kept for the run's resumes. A resumed run that uses worktrees
    // is refused early (before anything is written) when its repo can no longer give them.
    const { plan } = opts;
    const concurrent = plan.leadWorktree;
    const wsMode = plan.mode;
    // A checkout run whose task never reached the lead cannot say what it did or did not do on its branch: refuse before anything is written
    // (`end_reason` included). The branch named is the one recorded in the state, never one derived from the lead's current name.
    if (resume?.workspace_mode === "checkout" && resume.task_sent !== true) {
      throw new Error(`Run ${runId} works in the project checkout (task_branch ${resume.task_branch ?? "not recorded"}), but its state has no task_sent: the task was never recorded as delivered to ${project.lead}, so the run cannot be resumed.`);
    }
    const checkout = plan.taskBranch !== undefined || resume?.workspace_mode === "checkout";
    const stateMode = checkout ? "checkout" : wsMode;
    if (resume && wsMode === "worktree") assertWorktreeRunnable(project);
    // Concurrent runs: the lead works in its own worktree cut from HEAD, so no other run (and not you) shares its files.
    let leadSpace: AgentWorkspace | undefined;
    let recut = false;
    if (!resume && plan.fetchFailed) say("  git fetch origin failed or timed out; using the remote refs already in the repo");
    if (concurrent && resume) {
      leadSpace = existingAgentWorkspace(project, runId, project.lead);
      if (!leadSpace) throw new Error(`Run ${runId} has no worktree for ${project.lead} (was it cleared?), so it cannot be resumed.`);
      if (opts.followup) {
        // A reopened run whose branch you already merged starts on a fresh branch from HEAD (never when work would be lost).
        const r = recutLeadWorkspace(project, runId, project.lead, leadSpace, resume.result_branch?.head);
        leadSpace = r.ws;
        recut = r.recut;
        if (r.recut) say(`  ${project.lead}'s branch was already merged: a fresh branch ${leadSpace.branch} was cut from HEAD ${leadSpace.base.slice(0, 8)}`);
      }
    }
    ensureProjectDirs(project);
    // The agent of `run --agent` writes its proposals here; runtimes only get a directory that exists (spec 30, D-18).
    if (project.solo === "run") fs.mkdirSync(proposalsDir(project), { recursive: true });
    else ensureReviewerProposalDir(project);
    fs.mkdirSync(runDir, { recursive: true });
    const log = createRunLog(path.join(runDir, "log.jsonl"), cfg.log_max_bytes);
    if (concurrent && !resume) {
      // Before the task is delivered or any state written, so a failure here leaves no half-started run.
      // With a remote base the lead starts from it, not from whatever the local HEAD is.
      leadSpace = prepareAgentWorkspace(project, runId, project.lead, plan.baseSha !== undefined ? snapshotCommit(project, runId, plan.baseSha) : snapshotHead(project, runId));
      const uncommitted = dirtyPaths(project.dir).length;
      const from = plan.baseSha !== undefined ? `${plan.baseRef ?? "the remote base"} ${leadSpace.base.slice(0, 8)}` : `HEAD ${leadSpace.base.slice(0, 8)}`;
      say(`  starting from ${from}${uncommitted ? ` (your ${uncommitted} uncommitted file(s) are not part of this run)` : ""}; ${project.lead} works on branch ${leadSpace.branch}`);
      const note = plan.baseSha !== undefined ? remoteBaseNote(project, plan.baseSha, plan.baseRef) : undefined;
      if (note) say(`  ${note}`);
      log("lead-workspace", { base: leadSpace.base, branch: leadSpace.branch, dir: leadSpace.dir, uncommitted });
    }

    if (!resume && plan.mode === "shared" && plan.reason) {
      say(`  agents take turns in ${project.dir} (no separate git worktrees: ${plan.reason}); commit to a git repo to run them in parallel`);
    }
    if (!resume && plan.mode === "worktree" && concurrent && plan.reason) say(`  ${project.lead} works in its own git worktree (${plan.reason})`);

    let state: RunState;
    if (resume) {
      state = { ...resume, max_rounds: roundLimit(resume, cfg.max_rounds), pid: process.pid, ended_at: undefined, end_reason: undefined, failure: undefined, workspace_mode: stateMode, outcome: undefined, outcome_note: undefined, verification: undefined, active: {}, wakes: [...resume.wakes], usage_baselines: staleBaselines(resume.usage_baselines, resume.usage_wakes, resume.wakes.length, Object.keys(resume.active ?? {})) };
      // A wake that was running when the process died never finished; keep it in the history as interrupted.
      for (const [agent, a] of Object.entries(resume.active ?? {})) {
        state.wakes.push({
          round: a.round,
          agent,
          at: new Date().toISOString(),
          duration_ms: Date.now() - Date.parse(a.since),
          ok: false,
          handling: a.handling,
          error: "interrupted",
        });
      }
      if (state.usage_baselines) state.usage_wakes = state.wakes.length; // only a run holding a baseline carries it
      if (opts.followup) {
        const reopenedAt = new Date().toISOString();
        state.reopened = [...(resume.reopened ?? []), { at: reopenedAt }];
        // A new segment of a reviewed run: counters back to 0, and the earlier segment's verdict does not count for this one (D-16).
        if (resume.solo_review) state.solo_review = reopened(resume.solo_review, reopenedAt);
        const references = taskReferences(opts.followup.text);
        state.followup_references = references.length ? references : undefined;
        state.round_floor = resume.rounds;
        state.max_rounds = roundLimit(state, cfg.max_rounds);
        state.result_branch = undefined;
        state.done_rejections = 0;
        state.verify_rejections = undefined;
        state.verify_rejected = undefined;
        // The progress so far stays shown: the follow-up's own steps are added after it.
        state.step_base = resume.steps;
        if (followupReviewTarget) state.review_target = followupReviewTarget;
        if (recut && resume.pr_url) {
          // The recorded pull request is the merged branch's: it must not be mistaken for the new segment's.
          state.notes = [...(resume.notes ?? []), `The earlier pull request ${resume.pr_url} belongs to the merged branch; a new one is opened for the follow-up work.`];
          state.pr_url = undefined;
        }
      }
    } else {
      const t = taskMessageBody(reviewTarget ? { ...task!, content: parseRaw(task!.content).body } : task!);
      state = newRunState({
        run_id: runId,
        name: opts.name,
        ...(opts.tidy ? { tidy: true } : {}),
        project: project.name,
        task_source: task!.source,
        task_path: task!.sourcePath,
        started_at: new Date().toISOString(),
        rounds: 0,
        max_rounds: cfg.max_rounds,
        pid: process.pid,
        task_summary: t.subject,
        ...(reviewTarget ? { review_target: reviewTarget } : {}),
        mail_layout: layout,
        workspace_mode: stateMode,
        solo_agent: soloName,
        lead_workspace: concurrent ? true : undefined,
        ...(plan.taskBranch !== undefined
          ? { task_branch: plan.taskBranch, base_ref: plan.baseRef, base_sha: plan.baseSha, origin_url: plan.originUrl, ...(plan.checkoutFrom !== undefined ? { checkout_from: plan.checkoutFrom } : {}) }
          : plan.baseSha !== undefined
            ? { base_ref: plan.baseRef, base_sha: plan.baseSha, ...(plan.originUrl !== undefined ? { origin_url: plan.originUrl } : {}) }
            : {}),
      });
      // Only a checkout run is written as v4 (it must not be started by a binary that does not know its branch); the others stay as they were.
      if (plan.taskBranch !== undefined) state.schema_version = CHECKOUT_SCHEMA_VERSION;
      // Only a run with a solo reviewer is written as v5: an older binary must not resume a review it does not know.
      if (reviewerName) {
        state.schema_version = SOLO_REVIEW_SCHEMA_VERSION;
        state.solo_review = { v: 1, reviewer: reviewerName, send_backs: 0, nudges: 0, segment_start: state.started_at, stage: { kind: "implementing" } };
      }
      const seed = parseSteps(task!.content, false);
      if (seed.length) state.steps = seed;
      // What the team ran with, kept for eval only (never given to an agent). A failure here must not stop the run.
      try {
        writeEvalSnapshot(runDir, buildEvalSnapshot(project));
      } catch (e) {
        state.notes = [...(state.notes ?? []), `Could not write the eval snapshot: ${e instanceof Error ? e.message : String(e)}`];
      }
    }
    const saveState = () => saveRunState(runDir, state);

    // Concurrent runs: the repo's instruction files the run can touch are the lead worktree's copies; your own tree is never watched (or restored).
    const otherLiveRuns = () => listRunLocks(project.paths.root).filter((l) => !l.call && l.run_id !== runId && lockHolderAlive(l)).map((l) => l.run_id);
    // A solo agent is judged against every other run that began while it worked, live or not (spec 30, D-03): such a run's lead may write the shared files.
    // A normal run does not feed those runs into `other` (that would keep every proposal change). It only leaves their proposal prefixes alone.
    const guardOpts: GuardOptions = project.solo
      ? { startedAfter: (stamp) => runsStartedAfter(project.paths.runs, stamp, runId), otherPrefixes: otherCallPrefixes(project.home, project.paths.root, runId) }
      : { otherPrefixes: proposalForeignPrefixes(project.home, project.paths.root, project.paths.runs, runId) };
    const guard = new ProtectedGuard(leadSpace ? { ...project, workspaces: { ...project.workspaces, [project.lead]: leadSpace } } : project, otherLiveRuns, guardOpts);
    if (resume) {
      log("resume", { rounds: state.rounds, interrupted: Object.keys(resume.active ?? {}) });
      if (opts.followup) {
        const n = state.reopened?.length ?? 1;
        fs.mkdirSync(path.join(runDir, "followups"), { recursive: true });
        fs.writeFileSync(path.join(runDir, "followups", `${n}.md`), `${opts.followup.text.trimEnd()}\n`);
        // A run finished before done-<n>.md existed has only result.md: keep that report before the next done overwrites it.
        const prev = path.join(runDir, `done-${n}.md`);
        const legacy = path.join(runDir, RESULT_FILE);
        if (!fs.existsSync(prev) && fs.existsSync(legacy)) fs.copyFileSync(legacy, prev);
        const handoffIdx = sharedIndex(project);
        const handoffLine = handoffIdx && fs.existsSync(handoffIdx) ? ` The handoff notes written for follow-ups are in \`${handoffIdx}\`.` : "";
        deliver(project, {
          from: "user",
          to: project.lead,
          type: "task",
          subject: opts.followup.text.split("\n").find((l) => l.trim())?.slice(0, 80) ?? "Follow-up",
          body: `## Goal\n${opts.followup.text.trimEnd()}\n\n## Acceptance criteria\n${followupAcceptance(path.join(runDir, "task.md"))}\n\n## Scope\nThis run's earlier work and files.\n\n## Upstream\nThe previous final report is in \`${path.join(runDir, `done-${n}.md`)}\`; the original task is in \`${path.join(runDir, "task.md")}\`.${handoffLine}\n${state.step_base?.length ? "\n## Progress\nThe earlier checklist stays in the progress; your `## Steps` lists only this follow-up's steps, which are shown after it.\n" : ""}`,
        });
        log("reopen", { n });
      }
    } else {
      const t = taskMessageBody(reviewTarget ? { ...task!, content: parseRaw(task!.content).body } : task!);
      const cutting = checkout && opts.startCheckout === true;
      if (cutting) {
        // The state names the branch before git creates it, so a start that dies in between can be told from one that never began.
        saveState();
        beginCheckoutRun(project.dir, runDir, state);
      }
      try {
        guard.saveSnapshot(path.join(runDir, "snapshots"));
        deliver(project, { from: "user", to: project.lead, type: "task", subject: t.subject, body: t.body });
      } catch (e) {
        if (cutting) {
          try {
            rollbackCheckoutStart(project.dir, runDir, state);
          } catch (back) {
            throw new Error(`${(e as Error).message}\nThe start could not be taken back: ${(back as Error).message}`);
          }
        }
        throw e;
      }
      // Only now: a checkout run is resumable only when its task is known to be in the lead's inbox.
      if (checkout) state.task_sent = true;
      log("start", { task_source: task!.source, bytes: task!.bytes, inline: task!.inline });
      if (plan.taskBranch !== undefined) {
        const ref = plan.baseRef ?? "the remote base";
        const sha = (plan.baseSha ?? "").slice(0, 8);
        say(`  starting from ${ref} ${sha}; ${project.lead} works in the project folder ${project.dir} on branch ${plan.taskBranch}`);
        log("checkout-start", { ref: plan.baseRef, sha: plan.baseSha, branch: plan.taskBranch, dir: project.dir });
      }
    }
    saveState();
    // The state exists now: the reason a run meant for the project checkout works in a worktree instead goes in its log.
    if (!resume && plan.lockFallback !== undefined) log("workspace-fallback", { reason: plan.lockFallback });
    this.leadSpace = leadSpace;

    this.opts = opts;
    this.prRunner = opts.pr ?? realRunner;
    this.resume = resume;
    this.invoke = invoke;
    this.say = say;
    this.cfg = cfg;
    this.runId = runId;
    this.runDir = runDir;
    this.containment = instanceContainment(base, runDir, layout);
    this.instanceCheck = opts.instanceCheck ?? this.containment.check;
    this.project = withCapability(tidyRunProject(project, opts.tidy === true || resume?.tidy === true), wsMode, opts.instanceCheck ?? this.containment.check, resume?.instances);
    this.base = base;
    this.layout = layout;
    this.wsMode = wsMode;
    this.log = log;
    this.guard = guard;
    this.state = state;
    this.cooldowns = Cooldowns.from(state.cooldowns);
    // Only a segment that starts here has a baseline: a fresh run or a follow-up reopen. A plain resume continues one begun by an earlier process.
    this.sharedAtStart = !resume || opts.followup ? readIndex(sharedIndex(project)) : undefined;
  }


  /** The project's other runs (not calls) whose lock holder is alive now. */
  private otherLiveRuns(): string[] {
    return listRunLocks(this.project.paths.root).filter((l) => !l.call && l.run_id !== this.runId && lockHolderAlive(l)).map((l) => l.run_id);
  }

  /** A waiting run only continues once every unanswered question has a valid answer. */
  private static assertAnswered(runDir: string, runId: string): void {
    const read = readAskReply(runDir);
    if (!read) return;
    const reply = resolveOptionLetters(read);
    if (JSON.stringify(reply) !== JSON.stringify(read)) writeAskReply(runDir, reply);
    const check = checkAnswers(reply);
    if (!isComplete(check)) {
      throw new Error(`Run ${runId} is still waiting for answers in ${askReplyPath(runDir)}:\n${describeCheck(check).map((l) => `  ${l}`).join("\n")}`);
    }
  }


  private saveState(): void {
    saveRunState(this.runDir, this.state);
  }


  private journal(): RouteJournal {
    return new RouteJournal(this.runDir);
  }


  private note(text: string): void {
    const { say, log, state } = this;
    state.notes ??= [];
    state.notes.push(text);
    log("note", { text });
    say(`  ${text}`);
  }


  /** Spec 24.5.2: log every tier that was dropped; tell the sender once per reason (`no-tiers` is log-only). */
  private noteTierIgnored(route: RouteResult): void {
    for (const t of route.tierIgnored) {
      this.log("tier_ignored", { from: t.from, id: t.id, to: t.to, reason: t.reason });
      if (t.reason === "no-tiers") continue;
      const key = `tier\u0000${t.from}\u0000${t.reason}`;
      if (this.ignoredNoted.has(key)) continue;
      this.ignoredNoted.add(key);
      this.note(
        t.reason === "not-lead"
          ? `${t.from}'s mail ${t.id} has \`tier\`, but only the lead (${this.project.lead}) can choose a member's tier: it was delivered without one.`
          : `${t.from}'s mail ${t.id} ("${t.subject}") has \`tier\` but is a ${t.type}: tiers apply to tasks only, so it was delivered without one.`,
      );
    }
  }

  /** A `playbook` or `read_only` that did not apply: log every one, and tell the sender once per reason. */
  private noteFlagIgnored(kind: "playbook" | "read_only", items: RouteResult["playbookIgnored"]): void {
    for (const t of items) {
      this.log(`${kind}_ignored`, { from: t.from, id: t.id, to: t.to, subject: t.subject, type: t.type, reason: t.reason });
      const key = `${kind}\u0000${t.from}\u0000${t.reason}`;
      if (this.ignoredNoted.has(key)) continue;
      this.ignoredNoted.add(key);
      const field = kind === "playbook" ? "playbook" : "read_only";
      this.note(
        t.reason === "not-lead"
          ? `${t.from}'s mail ${t.id} has \`${field}\`, but only the lead (${this.project.lead}) can set it on a task: it was delivered without one.`
          : `${t.from}'s mail ${t.id} ("${t.subject}") has \`${field}\` but is a ${t.type}: it applies to tasks only, so it was delivered without one.`,
      );
    }
  }

  /**
   * A read-only wake in its own worktree puts back only the paths that changed. Paths that were already dirty stay.
   * This is not `reset --hard` and not a clean of the whole tree.
   * A wake with no worktree shares the project folder with the user, so it only notes a moved HEAD and new paths.
   * Cursor denies `Write` on the repo. Claude and Codex rely on the OS sandbox. When that cannot block the write,
   * a worktree is still put back; a borrowed folder is only noted.
   */
  private revertReadOnly(agent: ResolvedAgent, ws: AgentWorkspace | undefined, claim: ClaimRecord): void {
    const { project, log } = this;
    const sandboxOff = agent.runtime === "cursor" || ((agent.runtime === "claude-code" || agent.runtime === "codex") && !osSandboxAvailable());
    if (sandboxOff) log("read-only-unenforced", { agent: agent.name, runtime: agent.runtime });
    const snap = this.roSnaps.get(agent.name) ?? (claim.head ? { head: claim.head, dirty: claim.dirty ?? [] } : undefined);
    this.roSnaps.delete(agent.name);
    if (!snap) return;
    if (!ws) {
      let drift: { headMoved: boolean; paths: string[] };
      try {
        drift = borrowedEdits(project.dir, snap);
      } catch (e) {
        const message = (e as Error).message.split("\n")[0] ?? (e as Error).message;
        this.note(`Could not compare ${agent.name}'s checkout with the start of the wake: ${message}. The project folder was left as it is.`);
        return;
      }
      if (!drift.headMoved && !drift.paths.length) return;
      log("read-only-left", { agent: agent.name, files: drift.paths, headMoved: drift.headMoved });
      const moved = drift.headMoved ? " HEAD moved." : "";
      const listed = drift.paths.length ? ` Paths: ${drift.paths.join(", ")}.` : "";
      this.note(`${agent.name}'s wake has no worktree of its own. Changes in the project folder were left as they are, because this run cannot tell your edits from the agent's.${moved}${listed}`);
      return;
    }
    let restored: string[] = [];
    try {
      restored = restoreWorkspaceEdits(ws, snap);
    } catch (e) {
      const message = (e as Error).message.split("\n")[0] ?? (e as Error).message;
      if (agent.name === project.lead) this.note(`Could not put ${agent.name}'s checkout back: ${message}`);
      else this.refuseMember(agent, message);
      return;
    }
    if (!restored.length) return;
    log("read-only-restored", { agent: agent.name, files: restored, sandbox: sandboxOff ? "off" : "on" });
    if (agent.name === this.state.solo_review?.reviewer) {
      // A solo run's reviewer: its run's lead is the implementer under review. A mail would wake it during the review, so this is only noted.
      this.note(`The review wake of ${agent.name} changed its own worktree. Those paths were put back${sandboxOff ? " (the sandbox did not block the write)" : ""}: ${restored.join(", ")}. Files that were already changed were left as they were. Its verdict is still read from its reply.`);
      return;
    }
    const leadWake = agent.name === project.lead && !project.solo;
    deliver(project, {
      from: "dispatcher",
      to: project.lead,
      type: "failure",
      subject: leadWake ? "Lead wake edited the repository" : `Read-only wake edited ${agent.name}`,
      body: leadWake
        ? `Your wake changed the repository. Those paths were put back. Files that were already changed were left as they were. Send the code change to a teammate. A one-line fix is \`run --agent <name>\` of the agent who writes it. The mail you sent was still delivered.`
        : `The read-only wake of ${agent.name} changed its checkout. Those paths were put back${sandboxOff ? " (the sandbox did not block the write)" : ""}. Files that were already changed were left as they were. The mail it sent was still delivered.`,
    });
  }

  /** Bind the project to this run again, after its slot table changed. */
  private rebind(): void {
    this.project = withCapability(tidyRunProject(bindRunProject(this.base, this.runDir, this.layout, this.state.instances), this.state.tidy === true), this.wsMode, this.instanceCheck, this.state.instances);
  }

  /** What the router needs to hold and place mail for roles with several instances (spec 23.7.1). */
  private routing(): InstanceRouting {
    const { state, log } = this;
    return {
      cap: (role) => instanceCap(this.project, this.wsMode, role, this.instanceCheck, state.instances?.roles[role] ?? []),
      held: (role) => !!state.instances?.roles[role],
      enable: (role) => {
        // Durable before any file of the mail that opens the role's instances exists; a crash after this replays into `pending/`.
        if (state.schema_version !== CHECKOUT_SCHEMA_VERSION && state.schema_version !== SOLO_REVIEW_SCHEMA_VERSION) state.schema_version = 3;
        state.instances = { roles: { ...(state.instances?.roles ?? {}), [role]: [role] } };
        this.saveState();
        fault("instances:enabled");
        this.rebind();
        log("instances", { role, enabled: true });
      },
      ignored: (reason, m) => {
        log("parallel_ignored", { from: m.from, id: m.id, to: m.to, reason });
        const key = `${m.from}\u0000${reason}`;
        if (this.ignoredNoted.has(key)) return;
        this.ignoredNoted.add(key);
        this.note(
          reason === "not-lead"
            ? `${m.from}'s mail ${m.id} has \`parallel: true\`, but only the lead (${this.project.lead}) can start parallel instances: it was delivered as an ordinary task.`
            : `${m.from}'s mail ${m.id} ("${m.subject}") has \`parallel: true\` but was delivered as an ordinary mail: ${reason}`,
        );
      },
    };
  }

  /** Make a new instance durable and give it its folders; false (and the role gets no more instances in this process) when a check refuses it. */
  private openInstance(role: string, slot: string): boolean {
    const { state, log } = this;
    const table = must(state.instances?.roles[role], `slot table of ${role}`);
    if (this.noMoreInstances.has(role)) return false;
    table.push(slot);
    this.saveState();
    fault("instances:opened");
    this.rebind();
    ensureAgentDirs(this.project, slot);
    const agent = must(this.project.agents[slot], `instance ${slot}`);
    const refuse = (why: string): boolean => {
      this.noMoreInstances.add(role);
      this.refused.add(slot); // listed in the slot table, but never given mail or woken
      log("instances", { role, slot, refused: why });
      this.note(`${slot} was opened but cannot be used: ${why}. ${role} gets no further instances in this run process.`);
      return false;
    };
    for (const dir of [outboxDir(this.project, slot), agent.memory.task]) {
      if (!dir) continue;
      const st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isDirectory()) return refuse(`${dir} is not a plain directory`);
    }
    const k = parseSlotName(slot)?.k ?? 2;
    const conflict = this.instanceCheck?.(role, k);
    if (conflict) return refuse(conflict);
    log("instances", { role, slot, opened: true });
    return true;
  }

  /** The one round of placing held mail, at the top of the loop (spec 23.7.2). Leaves what it could not place in `this.waiting`. */
  private assignHeld(): void {
    this.waiting = [];
    for (const role of Object.keys(this.state.instances?.roles ?? {}).sort()) this.assignRole(role);
  }

  private assignRole(role: string): void {
    const { state, log, runDir } = this;
    const opened = [...must(state.instances?.roles[role], `slot table of ${role}`)];
    const pendingDir = path.join(inboxDir(this.project, role), PENDING_DIR);
    if (!fs.existsSync(pendingDir)) return;
    const files = fs.readdirSync(pendingDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.startsWith(".")).map((e) => e.name).sort();
    if (!files.length) return;
    const journal = this.journal();
    const msgs: HeldMsg[] = [];
    const subjects = new Map<string, string>();
    for (const f of files) {
      const entry = journal.byFile(f);
      // Only the dispatcher's own held deliveries count: a file put here by anyone else is left alone.
      if (!entry?.held) {
        if (!this.heldLogged.has(`unknown:${f}`)) {
          this.heldLogged.add(`unknown:${f}`);
          log("held_unknown", { role, file: f });
        }
        continue;
      }
      let replyTo: string | undefined;
      let thread: string | undefined;
      try {
        const m = readMessageNoFollow(path.join(pendingDir, f));
        replyTo = m.meta.reply_to ? String(m.meta.reply_to) : undefined;
        thread = m.meta.thread ? String(m.meta.thread) : undefined;
        subjects.set(entry.msg_id, String(m.meta.subject ?? ""));
      } catch {
        /* unreadable mail has no thread: it is placed as a new one */
      }
      msgs.push({ file: f, id: entry.msg_id, to: entry.to, replyTo, thread, parallel: entry.parallel === true });
    }
    if (!msgs.length) return;
    const mark = opened.map((n) => journal.firstHeld(n)).filter((x): x is number => x !== undefined).reduce<number | undefined>((a, b) => (a === undefined ? b : Math.min(a, b)), undefined);
    const claimAgent = (id: string): string | undefined => {
      try {
        return loadClaim(runDir, id).agent;
      } catch {
        return undefined;
      }
    };
    const cap = instanceCap(this.project, this.wsMode, role, this.instanceCheck, opened);
    const roleAgent = must(this.project.agents[role], `agent ${role}`);
    const primary = must(candidatesFor(roleAgent)[0], `model of ${role}`);
    const plan = planAssignments({
      role,
      held: msgs,
      opened,
      cap: cap.n,
      owners: (id) => ownersOf(id, role, { opened, rec: (x) => journal.ownership(x), mark, claimAgent }),
      recorded: (id) => journal.assigned(id)?.slot,
      acceptsNew: (slot) => {
        if (this.refused.has(slot)) return "refused";
        if (state.blocked_integrations?.some((b) => b.agent === slot)) return "blocked";
        return (parseSlotName(slot)?.k ?? 1) > cap.n ? "cap" : true;
      },
      busy: (slot) => unreadFiles(this.project, slot).length > 0,
      coolingDown: this.cooldowns.active(primary.key, Date.now()) > 0,
      mayOpen: (name) => (this.noMoreInstances.has(role) ? "containment" : name in this.base.agents ? "collision" : true),
    });
    const byFile = new Map(msgs.map((m) => [m.file, m]));
    const wait = (m: HeldMsg, reason: string) => {
      this.waiting.push({ id: m.id, role, to: m.to, subject: subjects.get(m.id) ?? "", reason });
      const key = `${m.id}:${reason}`;
      if (!this.heldLogged.has(key)) {
        this.heldLogged.add(key);
        log("held", { id: m.id, role, reason });
      }
    };
    // The plan is applied one mail at a time, in plan order: a slot that could not be opened takes nothing later in this plan either.
    const unusable = new Set<string>();
    for (const a of plan.assign) {
      const m = must(byFile.get(a.file), `held mail ${a.file}`);
      if (unusable.has(a.slot) || (a.open && !this.openInstance(role, a.open))) {
        unusable.add(a.slot);
        wait(m, "containment");
        continue;
      }
      if (a.rule !== "recorded") journal.assign({ msg_id: m.id, file: a.file, role, slot: a.slot });
      fault("assign:recorded");
      fs.mkdirSync(inboxDir(this.project, a.slot), { recursive: true });
      fs.renameSync(path.join(pendingDir, a.file), path.join(inboxDir(this.project, a.slot), a.file));
      fault("assign:moved");
      log("assign", { id: m.id, role, slot: a.slot, rule: a.rule, ...(a.addressed ? { addressed: a.addressed } : {}) });
    }
    for (const w of plan.waiting) wait(must(byFile.get(w.file), `held mail ${w.file}`), w.reason);
  }

  /**
   * The run is about to end idle but mail is still held (spec D-16). Only a cooldown in the way: wait for it (cut short by a cancel) and
   * return true to go round again. Otherwise tell the lead once per set of waiting mails; true when that mail is new (the lead has work).
   */
  private async stallHeld(): Promise<"retry" | "notified" | "idle"> {
    const { log, project, opts } = this;
    const held = this.waiting;
    if (held.length === 0) return "idle";
    if (held.every((w) => w.reason === "cooldown")) {
      const now = Date.now();
      const ms = Math.min(...[...new Set(held.map((w) => w.role))].map((r) => this.cooldowns.active(must(candidatesFor(must(this.project.agents[r], `agent ${r}`))[0], "model").key, now)).filter((x) => x > 0));
      if (Number.isFinite(ms)) {
        log("held_wait", { until: new Date(now + ms).toISOString() });
        await (opts.sleep ?? defaultSleep)(ms, opts.signal);
        return "retry";
      }
      return "retry";
    }
    const list = held.map((w) => `${w.id} "${w.subject}" for ${w.to} (${WAIT_TEXT[w.reason] ?? w.reason})`).join(", ");
    const { fresh } = deliverOnce(project, this.journal(), heldStallKey(held.map((w) => w.id)), {
      from: "dispatcher",
      to: project.lead,
      type: "failure",
      subject: "Tasks are waiting and nothing is running",
      body: `${held.length} task(s) are waiting and nothing else is running: ${list}. They are assigned as soon as that work is in the repo.`,
    });
    return fresh ? "notified" : "idle";
  }


  private pendingAgents(): ResolvedAgent[] {
    const { project } = this;
    const rows = Object.values(project.agents)
      .filter((a) => !this.refused.has(a.name))
      .map((a) => ({ a, files: unreadFiles(project, a.name) }))
      .flatMap((r) => (r.files[0] ? [{ a: r.a, first: path.basename(r.files[0]) }] : []));
    rows.sort((x, y) => x.first.localeCompare(y.first));
    return rows.map((r) => r.a);
  }


  private pickBatch(pending: ResolvedAgent[]): ResolvedAgent[] {
    const { project } = this;
    return capBatch(pending, project.lead, this.opts.plan.mode === "worktree" ? "worktree" : "shared", this.cfg.max_awake ?? DEFAULT_MAX_AWAKE);
  }


  private completionBlock(preview = false): string | undefined {
    const { project, state } = this;
    const mode = this.opts.plan.mode === "worktree" ? "worktree" : "shared";
    if (!project.solo) return crossRuntimeBlock(project, state, mode);
    if (state.review_target) return undefined;
    const ws = this.leadSpace;
    const base = ws?.base ?? state.base_sha;
    let changed = preview;
    try {
      if (!preview && ws && base) {
        changed = workspaceDirty(ws) || agentGit(ws, ["diff", "--name-only", base, "HEAD", "--"]) !== "";
      } else if (!preview && state.task_branch && base) {
        const dir = project.dir;
        changed = git(dir, ["diff", "--name-only", base, "--"]) !== "" || dirtyPaths(dir).length > 0;
      }
    } catch {
      // A failed inspection cannot establish that the delivery left the repository unchanged.
      changed = true;
    }
    return crossRuntimeBlock(project, {
      ...state,
      implementers: changed ? [{ agent: project.lead, at: new Date().toISOString() }] : [],
    }, mode);
  }

  /** The original task copied into the run folder. */
  private userTask(): { text: string; file: string } | undefined {
    const file = path.join(this.runDir, "task.md");
    const got = readFileCapped(file, 64 * 1024);
    return got?.text.trim() ? { text: got.text, file } : undefined;
  }

  /**
   * Spec 34 §2.3 `initial-pointer`: the full task text, only when the single handled mail is this run's never-reopened
   * user→lead initial task AND it is exactly the dispatcher's pointer-only envelope for that text. Never reads a path named in mail.
   * Fresh run: `opts.task`. Resume with the initial mail still pending: the run's `task.md`, no-follow, capped.
   */
  private initialPointerTaskText(handled: readonly Message[]): string | undefined {
    const { project, runDir, state } = this;
    const m = handled[0];
    if (handled.length !== 1 || !m || (state.reopened?.length ?? 0) > 0) return undefined;
    const meta = m.meta;
    if (meta.from !== "user" || meta.to !== project.lead || meta.type !== "task" || meta.reply_to || meta.thread !== meta.id) return undefined;
    if (!m.body.startsWith(TASK_POINTER_PREFIX)) return undefined;
    const copyPath = path.join(runDir, "task.md");
    let candidates: string[];
    if (this.opts.task) {
      candidates = [this.opts.task.content];
    } else {
      const got = readRegularFileCappedNoFollow(copyPath, TASK_FILE_MAX + 1);
      if (!got.ok || got.truncated) return undefined;
      const text = got.buf.toString("utf8");
      candidates = text.endsWith("\n") ? [text, text.slice(0, -1)] : [text];
    }
    for (const content of candidates) {
      const bytes = Buffer.byteLength(content);
      if (bytes <= TASK_INLINE_MAX) continue;
      const built = taskMessageBody({ source: "text", copyPath, content, inline: false, bytes });
      if (built.subject === meta.subject && built.body.trim() === m.body) return content;
    }
    return undefined;
  }

  private async wake(agent: ResolvedAgent): Promise<WakeOutcome> {
    const { invoke, say, cfg, runDir, runId, project, log, state, claims, attempts, noSessionNoted, opts, cooldowns } = this;
    opts.beforeWakeQueue?.(agent.name);
    const queue = listUnread(project, agent.name);
    if (queue.length === 0) {
      emitWakeSkipBestEffort({
        runDir,
        build: () =>
          buildWakeSkipRow({
            runId,
            skipId: `empty:${agent.name}:${state.rounds}`,
            at: new Date().toISOString(),
            agentId: agent.name,
            reason: "no-actionable-work",
            messageIds: [],
            afterRound: state.rounds,
          }),
        log: (event, fields) => log(event, fields),
      });
      return { ok: true };
    }
    // Oldest message per wake-up (the lead takes a run of replies at once); the rest stay unread for later wake-ups.
    const unread = pickMessages(project, agent, queue);
    const claim = claimMessages(runDir, agent.name, unread);
    claims.set(agent.name, claim);
    const workDir = path.join(runDir, "agents", agent.name);
    const spaces = this.leadSpace ? { ...this.batchSpaces, [project.lead]: this.leadSpace } : this.batchSpaces;
    const aproject = Object.keys(spaces).length ? { ...project, workspaces: spaces } : project;
    const coordinate = agent.name === project.lead && !project.solo;
    // The reviewer of a solo run only reads, and each of its attempts writes into a folder of its own (spec 31).
    const reviewerWake = Boolean(project.solo) && project.reviewer === agent.name;
    const readOnly = coordinate || reviewerWake || Boolean(project.solo && state.review_target) || (agent.name !== project.lead && wakeIsReadOnly(unread.map((m) => ({ type: m.meta.type, playbook: m.meta.playbook, read_only: m.meta.read_only }))));
    const joinParts = (parts: ReadonlyArray<{ text: string }>) => parts.map((p) => p.text).join("");
    // Base assembly boundary (system + user Parts, plus the system join the invoker needs). Metrics-only clocks.
    // Wake-local collector: base-build failures are reported on the first actual attempt only (not shared across wakes).
    const baseFailures = createWakeMetricsFailureCollector();
    const baseBuildStart = wakeMetricsNow(baseFailures);
    const systemParts = buildSystemPromptParts(aproject, agent);
    // #213: re-resolve per wake in this agent's repo dir (no cache; resume does not reuse stale facts).
    // S3: time each configured provider inside resolveConfiguredProviders (single dispatch); field omitted when unset/[].
    const configuredProviders = project.dispatcher.context_providers;
    const repoDir = repoDirFor(aproject, agent.name);
    const userTask = this.userTask();
    const timedProviders = configuredProviders?.length
      ? resolveConfiguredProviders(configuredProviders, repoDir, undefined, undefined, {
          now: () => wakeMetricsNow(baseFailures),
          durationMs: (start) => wakeMetricsDurationMs(start, undefined, baseFailures),
        }, {
          projectDir: project.dir,
          readOnly,
          verification: configuredProviders.includes("verification_environment") ? {
            primaryRuntime: agent.runtime ?? "unknown",
            allowances: sandboxCaps(agent),
            dispatchDir: this.leadSpace?.dir ?? project.dir,
            commands: project.verify?.commands,
            lastCheck: state.verify?.at(-1),
          } : undefined,
          baseline: {
            baseRef: state.base_ref,
            baseSha: state.base_sha,
            workspaceBase: spaces[agent.name]?.base,
            reviewTarget: state.review_target,
          },
          references: {
            text: userTask?.text ?? "",
            followup: state.followup_references,
            runs: project.paths.runs,
            project: state.project,
            runId,
          },
        })
      : [];
    const resolvedFacts = timedProviders.map((t) => t.fact);
    const resolutionProviders = timedProviders.map((t) => {
      const entry: {
        provider: string;
        outcome: "resolved" | "unavailable" | "ambiguous";
        reason?: import("./context-resolve.js").ContextFactReason;
        durationMs?: number;
      } = { provider: t.fact.provider, outcome: t.fact.status };
      if (t.fact.reason) entry.reason = t.fact.reason;
      if (t.durationMs !== undefined) entry.durationMs = t.durationMs;
      return entry;
    });
    const environmentFacts = environmentFactItems(resolvedFacts);
    const recordContextResolution = Boolean(configuredProviders?.length);
    // #212: one retrieval per wake (reuse across retry/fallback); call/tidy never reach here with settings on.
    // `call` uses buildCallUserPrompt; tidy runs skip via state.tidy / opts.tidy.
    let retrievedMemories: ContextItem[] = [];
    let memoryRetrievalMetric: WakeMemoryRetrievalMetric | undefined;
    const memorySettings =
      opts.tidy === true || state.tidy === true ? null : resolveMemoryRetrievalSettings(project);
    if (memorySettings) {
      try {
        const query = memoryRetrievalQuery(unread, this.initialPointerTaskText(unread));
        const retrieved = retrieveMemory(query, agent, memorySettings);
        retrievedMemories = memoryRetrievalItems(retrieved);
        memoryRetrievalMetric = memoryRetrievalMetricFromResult(retrieved);
      } catch {
        retrievedMemories = [];
        memoryRetrievalMetric = { error: "exception" };
      }
    }
    const userBuilt = buildUserPromptWithSelection(
      project,
      agent,
      queue,
      unread.length,
      (state.reopened?.length ?? 0) > 0,
      userTask,
      {
        maxOptionalBytes: project.dispatcher.max_optional_bytes ?? null,
        environmentFacts,
        retrievedMemories,
        includeOriginalTask: Boolean(project.solo) || (readOnly && !coordinate),
        reviewTarget: state.review_target,
        completionGate: project.solo ? (readOnly || state.solo_review ? undefined : this.completionBlock(true))
          : coordinate && state.implementers?.length ? this.completionBlock() : undefined,
      },
    );
    const userParts = userBuilt.parts;
    const userPartsBeforeSelection = userBuilt.partsBeforeSelection;
    const contextSelection = userBuilt.selection;
    const systemPrompt = joinParts(systemParts);
    const baseBuildMs = wakeMetricsDurationMs(baseBuildStart, undefined, baseFailures);
    const base = {
      project: aproject,
      agent,
      workDir,
      workspace: spaces[agent.name],
      systemPrompt,
      // Always overridden per attempt with redo/retry assembly; keep the field for WakeInput typing.
      userPrompt: "",
      timeoutSec: cfg.wake_timeout_sec,
      policy: coordinate ? coordinatePolicy(aproject, agent) : readOnly ? readOnlyPolicy(aproject, agent) : undefined,
    };
    // First actual attempt of this wake owns the one-time base prompt construction time.
    let baseAttributed = false;
    const ws = spaces[agent.name];
    if (readOnly) {
      try {
        if (coordinate && ws && workspaceDirty(ws)) {
          // Member changes are applied onto this checkout and left uncommitted. Commit them before recording the
          // wake's head, or putting this wake's paths back would drop them.
          commitWorkspace(ws, "agent-lyceum: keep integrated edits before the lead wakes");
        } else if (ws && workspaceDirty(ws)) {
          const prev = previousClaim(runDir, agent.name, claim.id);
          if (prev && prev.read_only !== true) commitWorkspace(ws, "agent-lyceum: keep edits from before a read-only wake");
        }
        if (ws) {
          const snap = { head: agentGit(ws, ["rev-parse", "HEAD"]), dirty: workspaceStatusPaths(ws) };
          this.roSnaps.set(agent.name, snap);
          setClaimReadOnly(runDir, claim.id, snap.head, snap.dirty);
        } else {
          const snap = snapshotCheckout(project.dir);
          if (snap) {
            this.roSnaps.set(agent.name, snap);
            setClaimReadOnly(runDir, claim.id, snap.head, snap.dirty);
          } else setClaimReadOnly(runDir, claim.id);
        }
      } catch (e) {
        const message = (e as Error).message;
        if (coordinate) {
          this.note(`Could not record ${agent.name}'s checkout before the wake: ${message.split("\n")[0]}`);
        } else {
          abandonClaim(runDir, claim.id);
          claims.delete(agent.name);
          this.refuseMember(agent, message);
          return { ok: false, error: message };
        }
      }
    }
    // Without a fallback chain (one candidate) the loop, its output and its records are exactly those of plain retries (spec 20.2 decision 11).
    // A lead's `tier` (spec 24.5.3): only for an agent with a ladder, and only a valid value counts.
    const messageIds = unread.map((m) => m.meta.id);
    const tag = mailTag(messageIds);
    // A new mail drops every stored transcript. A redo keeps only a session saved for this same mail.
    // D-17: the implementer of a reviewed solo run fixes what the reviewer sent back in the session it worked in.
    const keepSession = agent.name === project.lead && state.solo_review?.keep_session === true;
    if (agent.resume && !keepSession) {
      const opening = priorFailedAttempts(runDir, agent.name, messageIds, "wake");
      if (opening.prior.length > 0) retainSessionsForMail(state, agent.name, tag);
      else dropAgentSessions(state, agent.name);
    }
    const tier = agent.tiers && agent.tiers.length >= 2 ? wakeTier(unread.map((m) => m.meta.tier)) : undefined;
    const all = candidatesFor(agent, tier && agent.tiers ? modelForTier(agent.tiers, tier) : undefined);
    const chain = all.length > 1;
    const candidates = chain ? planAttempts(all, cooldowns, Date.now()) : all;
    // Models cooling down at the start are not dropped for good: when the warm ones fail they are tried last, once recovered.
    const deferred = chain && candidates.length < all.length ? deferredAttempts(all, cooldowns, Date.now()).filter((c) => !candidates.includes(c)) : [];
    const ceiling = must(all.find((c) => c.primary), "the agent's own model");
    const tieredFirst = all[0]?.tiered ? all[0] : undefined;
    // The model a backup's calls stand in for: the one switched away from in this wake, or the cooling-down primary it started past.
    // A tier's cheaper model is not a fallback (spec 24.7.3): only chain entries have one.
    let replaced: Candidate | undefined = candidates[0]?.primary || candidates[0]?.tiered ? undefined : ceiling;
    if (tieredFirst && !candidates[0]?.tiered) {
      const left = Math.ceil(cooldowns.active(tieredFirst.key, Date.now()) / 1000);
      say(`  ${agent.name} tier ${tier} model ${modelLabel(tieredFirst)} is cooling down (${cooldownKind(cooldowns, tieredFirst.key)}, ${left}s left): starting on ${modelLabel(candidates[0] as Candidate)}`);
      log("tier_step_up", { agent: agent.name, tier, from: modelLabel(tieredFirst), to: modelLabel(candidates[0] as Candidate), reason: "cooldown" });
    }
    let calls = 0;
    let stoppedByCancel = false;
    // What the run's attempt folders hold before the reviewer's first attempt: afterwards only the winning attempt's folder may differ.
    const reviewerScope = reviewerWake ? { reviewer: agent.name, sharedOutbox: outboxDir(project, agent.name) } : undefined;
    const reviewerBefore = reviewerScope ? snapshotReviewerDirs(runDir, reviewerScope) : undefined;
    // The proposals tree as it was, kept on disk until the guard has judged this batch: a crash before that is undone on resume (D-15).
    if (reviewerWake) saveProposalBaseline(runDir, proposalsDir(project), { live: this.otherLiveRuns() });
    const outcome = await runWithFallback<WakeResult>({
      candidates,
      deferred,
      legacy: !chain,
      retry: cfg.retry,
      cooldowns,
      cooldownSec: cfg.fallback_cooldown_sec,
      signal: opts.signal,
      sleep: opts.sleep,
      beforeAttempt: (_c, ctx) => {
        // A cancel that came during the previous call: no new model is tried (without a chain the call still goes ahead, as before).
        if (chain && ctx.attempt > 0 && opts.signal?.aborted) {
          stoppedByCancel = true;
          return "stop";
        }
        // The round limit (when one is set) ends the run; this message stays unread for the resume.
        return state.max_rounds > 0 && state.rounds >= state.max_rounds ? "stop" : undefined;
      },
      onCooldownWait: (c, ms) => {
        if (opts.signal?.aborted) return;
        say(`  ${agent.name}: no other model is available; waiting ${Math.ceil(ms / 1000)}s for ${modelLabel(c)} to recover`);
        log("cooldown_wait", { agent: agent.name, model: modelLabel(c), wait_ms: ms });
      },
      onSwitch: (from, to, kind) => {
        if (!from.tiered) replaced = from;
        this.syncCooldowns();
        if (from.tiered) {
          log("tier_step_up", { agent: agent.name, tier, from: modelLabel(from), to: modelLabel(to), reason: kind ?? "unknown" });
          if (opts.signal?.aborted) return;
          say(`  ${agent.name} stepping up from tier ${tier} (${modelLabel(from)}) to ${modelLabel(to)} (${kind ?? "unknown error"})`);
          const resumesTo = agent.resume && !!state.sessions[sessionKeyOf(agent, to)];
          this.note(
            `${agent.name}'s tier ${tier} model ${modelLabel(from)} failed (${kind ?? "unknown error"}); it is woken again on ${modelLabel(to)}, which ${resumesTo ? "resumes its own earlier session" : "starts a fresh session"}, and redoes this wake-up. ` +
              `Anything the failed attempts already did outside the mailbox (file edits, commands) was not undone: side effects may have happened.`,
          );
          return;
        }
        if (opts.signal?.aborted) return;
        say(`  ${agent.name} falling back to ${modelLabel(to)} (${kind ?? "unknown error"})`);
        const resumes = agent.resume && !!state.sessions[sessionKeyOf(agent, to)];
        this.note(
          `${agent.name} fell back from ${modelLabel(from)} to ${modelLabel(to)} (${kind ?? "unknown error"}); the backup ${resumes ? "resumes its own earlier session" : "starts a fresh session"} and redoes this wake-up. ` +
            `Anything the failed attempts already did outside the mailbox (file edits, commands) was not undone: side effects may have happened.`,
        );
      },
      invoke: async (c, ctx) => {
        // Attempt-local collector so concurrent wakes cannot clear or steal each other's measurement labels.
        const attemptFailures = createWakeMetricsFailureCollector();
        if (!baseAttributed) {
          for (const label of baseFailures.take()) attemptFailures.note(label);
        }
        const durationStart = wakeMetricsNow(attemptFailures);
        calls++;
        this.syncCooldowns();
        const attempt = ctx.attempt;
        // A backup runs as the same agent on another runtime/model, in a session of its own.
        const runAs = agentForCandidate(agent, c);
        const sessionKey = sessionKeyOf(agent, c);
        const round = ++state.rounds;
        const started = Date.now();
        const att = beginAttempt(runDir, claim.id);
        // The reviewer is told, and allowed, to write only this attempt's folder; everyone else keeps the wake's prompt and policy.
        const attemptSystemParts = reviewerWake ? buildSystemPromptParts(aproject, agent, att.id) : systemParts;
        if (reviewerWake) fs.mkdirSync(outboxDir(aproject, agent.name, att.id), { recursive: true });
        // Looked up again for every call: a retry sees what the attempt before it just set aside.
        const redo = this.redoContext(agent.name, messageIds, att.id, attempt);
        const retryN = chain ? ctx.candidateAttempt : attempt;
        say(`[round ${roundsLabel(state.rounds, state.max_rounds)}] waking ${agent.name} (${chain ? modelLabel(c) : agent.runtime}${c.tiered ? `, tier ${tier}` : ""})${retryN ? ` — retry ${retryN}` : ""}`);
        // Retry and redo load the session stored before this attempt. A new mail stored nothing (it was dropped above).
        const sessionId = agent.resume && (attempt > 0 || redo.prior.length > 0 || keepSession) ? state.sessions[sessionKey] : undefined;
        const attemptBuildStart = wakeMetricsNow(attemptFailures);
        const finalUserParts = redoUserPromptParts(userParts, {
          attempt,
          error: ctx.previous?.error,
          prior: redo.prior,
          drafts: redo.drafts,
          taskMemory: agent.memory.task,
        });
        const userPrompt = joinParts(finalUserParts);
        let contextBuildMs = wakeMetricsDurationMs(attemptBuildStart, undefined, attemptFailures);
        // First actual attempt owns base build time and the one-time provider resolution metrics.
        const chargeBase = !baseAttributed;
        if (chargeBase) {
          contextBuildMs = wakeMetricsAddMs(contextBuildMs, baseBuildMs, attemptFailures);
          baseAttributed = true;
        }
        const handling = unread.map((m) => ({ from: m.meta.from, type: m.meta.type, subject: m.meta.subject, brief: briefOf(m.body), digest: digestOf(m.meta.type, m.body) }));
        // What the panel shows for the message being worked on is uncut; the wake record below keeps the short digest.
        const activeHandling = unread.map((m, i) => ({ ...handling[i]!, digest: digestOf(m.meta.type, m.body, true) }));
        state.active[agent.name] = { round, since: new Date(started).toISOString(), handling: activeHandling };
        // Write-ahead: until this attempt finishes and stores the thread's new counts, the old baseline is stale. A crash,
        // a kill or a throwing invoker then leaves it stale, so the next resume reports n/a rather than a wrong delta.
        const usageBaseline = c.runtime === "codex" ? state.usage_baselines?.[sessionKey] : undefined;
        if (usageBaseline && !usageBaseline.stale) state.usage_baselines![sessionKey] = { ...usageBaseline, stale: true };
        this.saveState();
        let runtimeMs: number | undefined;
        const timedInvoke: Invoker = async (input) => {
          const t0 = wakeMetricsNow(attemptFailures);
          try {
            return await invoke(input);
          } finally {
            // Must not replace the invoker's return or exception: bookkeeping itself cannot throw.
            try {
              runtimeMs = wakeMetricsDurationMs(t0, undefined, attemptFailures);
            } catch {
              runtimeMs = undefined;
            }
          }
        };
        const result: WakeResult = await invokeWithSandboxChecks(
          timedInvoke,
          {
            ...base,
            agent: runAs,
            signal: opts.signal,
            logDir: attemptLogDir(runDir, att.id),
            userPrompt,
            sessionId,
            ...(reviewerWake ? { systemPrompt: joinParts(attemptSystemParts), policy: readOnlyPolicy(aproject, agent, { attemptId: att.id }) } : {}),
          },
          agent,
          { event: (name, fields) => log(name, fields) },
          attempt,
        ).catch((e: Error) => ({
          ok: false,
          text: "",
          exitCode: null,
          timedOut: false,
          error: e.message,
        }));
        if (result.ok && result.sessionId && agent.resume) {
          state.sessions[sessionKey] = result.sessionId;
          state.session_mail = { ...state.session_mail, [sessionKey]: tag };
        }
        // One per-attempt usage feeds state.json, `status` and wake metrics; a failed normalization is absent usage, not a failed wake.
        const normalized = normalizeUsage({ result, resumed: sessionId !== undefined, baseline: usageBaseline });
        const usage = normalized.usage;
        if (normalized.baseline) state.usage_baselines = { ...state.usage_baselines, [sessionKey]: normalized.baseline };
        if (usage.outputTokens) state.output_tokens += usage.outputTokens;
        // state.json and `status` count prompt cache for claude only; codex cache usage goes to wake metrics alone.
        const cacheInState = c.runtime !== "codex";
        const cacheReadTokens = cacheInState ? usage.cacheReadTokens : undefined;
        const cacheWriteTokens = cacheInState ? usage.cacheWriteTokens : undefined;
        state.cache_read_tokens += cacheReadTokens ?? 0;
        state.cache_write_tokens += cacheWriteTokens ?? 0;
        delete state.active[agent.name];
        // With a chain only: which model ran, what it replaced, why it failed.
        const which = chain ? { runtime: c.runtime, model: c.model, fallback_from: c.primary || c.tiered ? undefined : modelLabel(replaced ?? ceiling), kind: result.kind } : {};
        state.wakes.push({
          round,
          agent: agent.name,
          at: new Date().toISOString(),
          duration_ms: Date.now() - started,
          ok: result.ok,
          output_tokens: usage.outputTokens,
          cache_read_tokens: cacheReadTokens,
          cache_write_tokens: cacheWriteTokens,
          handling,
          error: result.error,
          ...which,
          ...(tier ? { tier } : {}),
          ...(readOnly ? { read_only: true as const } : {}),
        });
        if (state.usage_baselines) state.usage_wakes = state.wakes.length; // only a run holding a baseline carries it
        state.last_wake[agent.name] = { at: new Date().toISOString(), ok: result.ok, error: result.error, ...(chain ? { runtime: c.runtime, model: c.model } : {}), ...(tier ? { tier } : {}) };
        log("wake", {
          agent: agent.name,
          runtime: c.runtime,
          attempt,
          ok: result.ok,
          exit_code: result.exitCode,
          timed_out: result.timedOut,
          duration_ms: Date.now() - started,
          messages: unread.map((m) => m.meta.id),
          error: result.error,
          ...(redo.prior.length ? { redo_of: redo.prior.map((a) => a.id) } : {}),
          ...(chain ? { model: c.model, fallback_from: which.fallback_from, kind: result.kind } : {}),
          ...(tier ? { tier } : {}),
        });
        this.saveState();
        // Sample duration immediately after saveState — before attribution/classification work in build().
        const durationMs = wakeMetricsDurationMs(durationStart, undefined, attemptFailures);
        emitWakeMetricBestEffort({
          runDir,
          failures: attemptFailures,
          log: (event, fields) => log(event, { agent: agent.name, ...fields }),
          build: () => {
            // Attribution stays inside the best-effort build so a throw cannot abort or retry the wake.
            const context = safePromptSourceBytes([...attemptSystemParts, ...finalUserParts], attemptFailures);
            const beforeParts = redoUserPromptParts(userPartsBeforeSelection, {
              attempt,
              error: ctx.previous?.error,
              prior: redo.prior,
              drafts: redo.drafts,
              taskMemory: agent.memory.task,
            });
            const before = safePromptSourceBytes([...attemptSystemParts, ...beforeParts], attemptFailures);
            const baseRow = buildWakeMetricRow({
              runId: state.run_id,
              round,
              agentId: agent.name,
              reason: classifyWakeReason({
                candidate: c,
                attempt,
                redoPriorCount: redo.prior.length,
                agentId: agent.name,
                leadId: project.lead,
                messages: unread.map((m) => ({ from: m.meta.from, type: m.meta.type, created: m.meta.created })),
                lastReopenedAt: state.reopened?.at(-1)?.at,
              }),
              attempt,
              durationMs,
              contextBuildMs,
              runtimeMs,
              runtime: c.runtime,
              ...usage,
              contextBytes: context?.total,
              contextSources: context?.bySource,
              contextBytesBeforeSelection: before?.total,
              includedContext: contextSelection.included.map((i) => ({ id: i.id, source: i.source })),
              excludedContext: contextSelection.excluded.map((i) => ({ id: i.id, source: i.source })),
              contextResolution: recordContextResolution
                ? {
                    // providers/duration/outcome only on the first actual attempt (same guard as baseAttributed).
                    providers: chargeBase ? resolutionProviders.map((provider) =>
                      contextSelection.excluded.some((item) => item.id === `environment:${provider.provider}`)
                        ? { ...provider, reason: "budget_excluded" as const }
                        : provider,
                    ) : [],
                    // factBytes on every attempt — each prompt still contains (or excludes) the block.
                    factBytes: environmentFacts
                      .filter((item) => contextSelection.included.some((i) => i.id === item.id))
                      .reduce((n, item) => n + contextItemBytes(item), 0),
                  }
                : undefined,
              ok: result.ok,
              cancelled: result.cancelled,
            });
            // #212: one retrieval per wake; every attempt row carries the same memoryRetrieval (or none when off).
            return memoryRetrievalMetric
              ? attachMemoryRetrievalMetric(baseRow, memoryRetrievalMetric, attemptFailures)
              : baseRow;
          },
        });
        if (result.ok) {
          attempts.set(agent.name, finishAttempt(runDir, att.id, "output_ready"));
          if (agent.resume && !result.sessionId && !state.sessions[sessionKey] && !noSessionNoted.has(agent.name)) {
            noSessionNoted.add(agent.name);
            this.note(`${agent.name} has resume: true but its ${c.runtime} CLI reported no session id, so every wake-up starts a fresh session.`);
          }
          return result;
        }
        if (result.cancelled) {
          // Stopped on purpose: not a failure to report. Its output is set aside (its input stays unread for the resume, below).
          const parked = parkOutbox(runDir, outboxDir(project, agent.name, att.id), att.id);
          fault("park:before-finish");
          finishAttempt(runDir, att.id, "failed", { error: "cancelled", parked });
          return result;
        }
        // A failed attempt's output is never trusted: park it under the attempt, away from the next attempt's result.
        const parked = parkOutbox(runDir, outboxDir(project, agent.name, att.id), att.id);
        fault("park:before-finish");
        finishAttempt(runDir, att.id, "failed", { error: result.error, parked });
        say(`  ${agent.name} failed: ${result.error ?? "unknown error"}`);
        if (result.kind === "config" && result.error?.startsWith("sandbox refused")) {
          this.note(`${agent.name} attempt ${att.n} was refused before it started (${result.error}); nothing was run, so there are no side effects to undo.`);
          return result;
        }
        this.note(
          `${agent.name} attempt ${att.n} failed (${result.error ?? "unknown error"})${parked.length ? `; ${parked.length} output file(s) set aside in ${path.join("mail", "attempts", att.id, "outbox")}` : ""}. ` +
            `Anything it already did outside its mailbox (file edits, commands) was not undone: side effects may have happened.`,
        );
        return result;
      },
    });
    if (this.syncCooldowns()) this.saveState();
    const { result } = outcome;
    if (reviewerScope && reviewerBefore) this.revertReviewerDirs(agent, claim.id, reviewerBefore, reviewerScope);
    if (result?.ok) {
      markOutputReady(runDir, claim.id);
      if (keepSession && state.solo_review) {
        delete state.solo_review.keep_session;
        this.saveState();
      }
      return { ok: true };
    }
    // Put back only what this read-only wake changed, including when the sandbox could not block the write.
    if (readOnly) this.revertReadOnly(agent, ws, loadClaim(runDir, claim.id));
    // The input stays unread for the resume: the round limit, or a cancel (during a call or a backoff).
    abandonClaim(runDir, claim.id);
    claims.delete(agent.name);
    if (outcome.stopped === "beforeAttempt" && !stoppedByCancel) return { ok: false, cancelled: true };
    if (result?.cancelled || outcome.stopped) {
      say(`  ${agent.name} stopped (cancelled)`);
      return { ok: false, cancelled: true };
    }
    // The agent failed every time it was called: the run stops here (see settle) and its message stays unread for the resume.
    return { ok: false, error: result?.error, attempts: calls, ...(chain ? { tried: lastPerModel(outcome.tried) } : {}) };
  }

  /**
   * After a solo reviewer's wake: what changed in its attempt folders (but the winning one's) and in its shared outbox is put
   * back, so a failed or late attempt, or a write past the policy, can never leave a verdict behind (spec 31.9 rule 5).
   */
  private revertReviewerDirs(agent: ResolvedAgent, claimId: string, before: Map<string, string>, scope: ReviewerScope): void {
    const keep = winningAttempt(this.runDir, claimId)?.id ?? "";
    const touched = revertStaleReviewerDirs(this.runDir, keep, before, scope);
    if (!touched.length) return;
    const rel = touched.map((f) => path.relative(this.runDir, f));
    const winner = keep ? `the folder of its successful attempt ${keep}` : "the folder of a successful attempt, and this wake had none";
    this.note(`Files written by ${agent.name} outside its own attempt's folder were put back: ${rel.join(", ")}. Only ${winner} can hold its verdict.`);
  }

  /**
   * The earlier failed attempts at these messages and the drafts they left, for the invoke that `attemptId` is about to make.
   * Every skip and the outcome go to the log; a read problem never fails the wake-up.
   */
  private redoContext(agent: string, messageIds: string[], attemptId: string, attempt: number): { prior: PriorAttempt[]; drafts: string } {
    const { log, runDir } = this;
    let prior: PriorAttempt[] = [];
    let drafts: DraftsResult | undefined;
    const skipped: { path: string; reason: string }[] = [];
    try {
      const found = priorFailedAttempts(runDir, agent, messageIds, attemptId);
      prior = found.prior;
      skipped.push(...found.skipped);
      if (prior.length) {
        drafts = collectDrafts(runDir, prior);
        skipped.push(...drafts.skipped);
      }
    } catch (e) {
      prior = [];
      drafts = undefined;
      skipped.push({ path: "mail/attempts", reason: `error:${(e as Error).message}` });
    }
    for (const s of skipped) log("draft_skip", { agent, attempt: attemptId, path: s.path, reason: s.reason });
    if (!prior.length) return { prior, drafts: "" };
    log("redo", { agent, attempt: attemptId, prior: prior.map((a) => a.id), notice: attempt > 0 ? "retry" : "redo" });
    for (const r of drafts?.reconciled ?? []) log("draft_reconcile", { agent, attempt: r.attempt, only_on_disk: r.onlyOnDisk, only_in_record: r.onlyInRecord });
    if (drafts?.injected.length) log("draft_inject", { agent, attempt: attemptId, files: drafts.injected });
    else log("draft_none", { agent, attempt: attemptId, prior: prior.map((a) => a.id) });
    return { prior, drafts: drafts?.text ?? "" };
  }

  /** Copy the shared cooldown table into the state (only once something has cooled down); true when it was. */
  private syncCooldowns(): boolean {
    const table = this.cooldowns.toJSON();
    if (!Object.keys(table).length) return false;
    this.state.cooldowns = table;
    return true;
  }


  /**
   * A finished member's files go from its worktree into the repo before anyone reads its mail, so the lead
   * sees them. When that cannot be done, nothing is applied, the member's work stays on its branch, and the lead is told.
   */
  /** The agent and the model it last ran on (a tier or fallback shows in `last_wake`), else its configured model. */
  private workerRef(agent: ResolvedAgent): WorkerRef {
    const model = this.state.last_wake[agent.name]?.model ?? agent.model;
    return { agent: agent.name, ...(model ? { model } : {}), at: new Date().toISOString() };
  }

  /** A checkout run's task branch (the lead works in the project checkout, not in a worktree of its own), else undefined. Always the recorded one. */
  private checkoutBranch(): string | undefined {
    return this.leadSpace === undefined && this.opts.plan.leadWorktree === false ? this.state.task_branch : undefined;
  }

  /** Why the project checkout is no longer on a checkout run's task branch, or undefined (also for runs that do not work in the checkout). */
  private checkoutMoved(): string | undefined {
    const branch = this.checkoutBranch();
    return branch === undefined ? undefined : checkoutHeadProblem(this.project.dir, branch);
  }

  private integrateMember(agent: ResolvedAgent, ws: AgentWorkspace, key: string): void {
    const { say, project, log, state } = this;
    let changes: ChangeSet | undefined;
    let r: IntegrationResult;
    try {
      const who = this.workerRef(agent);
      changes = collectAgentChanges(ws, withTrailers(`agent-lyceum: changes by ${agent.name}`, undefined, trailers({ implementers: [who], runId: this.runId })));
      // A checkout run writes into the project checkout: nothing is applied once HEAD is not the task branch (it is the same refusal path as any blocked integration).
      const moved = this.checkoutMoved();
      if (moved) throw new Error(`${moved} Nothing was applied: ${agent.name}'s work is kept on its own branch.`);
      r = integrateAgentChanges(project, changes, this.leadSpace);
    } catch (e) {
      // e.g. a worktree whose git files were tampered with: nothing is applied, and the lead is told like for any blocked integration
      r = refusedIntegration(project, ws, (e as Error).message);
    }
    log("integrate", { agent: agent.name, status: r.status, files: (changes?.files ?? []).map((f) => `${f.status} ${f.path}`), ...(r.status === "blocked" ? { reason: r.reason, report: r.report } : {}) });
    const blocked = (state.blocked_integrations ?? []).filter((b) => b.agent !== agent.name);
    if (r.status === "integrated") {
      state.blocked_integrations = blocked;
      if (r.files.length) {
        const who = this.workerRef(agent);
        state.implementers = [...(state.implementers ?? []).filter((w) => w.agent !== who.agent), who];
      }
      if (r.files.length) say(`  ${agent.name}: ${r.files.length} changed file(s) brought into the repo`);
      return;
    }
    state.blocked_integrations = [...blocked, { agent: agent.name, branch: r.branch, reason: r.reason, report: r.report }];
    say(`  ${agent.name}: changes NOT brought into the repo (${r.reason.split("\n")[0]})`);
    // A role with instances: the notice is about one of them, so the lead's reply to it goes back to that instance (spec 23.9).
    const instanced = !!state.instances?.roles[roleOfName(project.agents, agent.name)];
    deliverOnce(
      project,
      this.journal(),
      `integration:${key}`,
      {
        from: "dispatcher",
        to: project.lead,
        type: "failure",
        subject: `${agent.name}'s changes could not be brought into the repo`,
        body:
          `${agent.name} finished, but its changes could not be brought into the repo, and nothing was applied.\n\n${r.reason}\n\n` +
          `Its work is kept: branch \`${r.branch}\`, worktree \`${r.workspace}\`, report \`${r.report}\`, patch \`${r.patch}\`.\n` +
          `You can send ${agent.name} a task to redo or adjust it (it continues in the same worktree and the integration is retried after its next wake-up). You do not edit the repository yourself. A one-line fix is \`run --agent <name>\` of the agent who writes it. ` +
          (instanced ? `New tasks are not given to ${agent.name} while this work is not in the repo. To redo or adjust it, reply to this message (or to ${agent.name}'s last mail): only replies reach ${agent.name} now. ` : "") +
          `Do not report the job \`completed\` while this work is missing from the repo.`,
      },
      instanced ? { about: agent.name } : {},
    );
    this.saveState();
  }


  /** A member whose worktree was refused: it is not woken again in this run, and the lead is told so it can react. */
  private refuseMember(agent: ResolvedAgent, reason: string): void {
    const { project, runId } = this;
    this.refused.add(agent.name);
    this.note(`${agent.name} was not woken: ${reason.split("\n")[0]}`);
    deliverOnce(
      project,
      this.journal(),
      `refused:${runId}:${agent.name}`,
      {
        from: "dispatcher",
        to: project.lead,
        type: "failure",
        subject: `${agent.name} cannot be woken: its worktree was refused`,
        body: `${agent.name} has unread mail, but its worktree cannot be used, so it is not woken again in this run and its unread mail stays unread.\n\n${reason}\n\nGive the work to another teammate. You do not edit the repository yourself. A one-line fix is \`run --agent <name>\` of the agent who writes it. Do not wait for ${agent.name}.`,
      },
      this.state.instances?.roles[roleOfName(project.agents, agent.name)] ? { about: agent.name } : {},
    );
    this.saveState();
  }


  /** After a batch (or, on resume, before the first one): revert guarded edits, route mail, detect done / lead failure. */
  private async settle(batch: ResolvedAgent[], results: WakeOutcome[]): Promise<void> {
    const { say, runDir, project, log, state, guard, claims, attempts } = this;
    const violations = guard.check(batch);
    // The guard has put back what a reviewer wrote in the proposals tree: the copy kept for a crash is no longer needed.
    if (state.solo_review) dropProposalBaseline(runDir);
    for (const v of violations) {
      say(`  protected file ${v.action}: ${v.file} (suspects: ${v.suspects.join(", ")})`);
      log("violation", { ...v });
      deliver(project, {
        from: "dispatcher",
        to: project.lead,
        type: "failure",
        subject: `Protected file ${v.action}`,
        body:
          `\`${v.file}\` was changed without permission and has been ${v.action}. Agents active at the time: ${v.suspects.join(", ")}.` +
          (v.saved ? `\n\nWhat was written is kept at \`${v.saved}\` (sha256 ${v.sha256}${v.truncated ? ", truncated to 1 MiB" : ""}). If it is worth keeping, have an agent that may edit this file redo it.` : ""),
      });
    }

    // Another run's lead edited a cross-run shared file: kept, not a violation of this batch, nobody is woken for it.
    for (const u of guard.takeUnattributed()) {
      say(`  shared file changed by another live run (${u.otherRuns.join(", ")}); kept: ${u.file}`);
      log("protected-change-unattributed", { ...u });
    }

    // Crash seam: every wake of the batch is finished and marked output_ready; nothing of it is integrated or routed yet.
    fault("wake:ready");
    batch.forEach((a, i) => {
      const id = claims.get(a.name)?.id;
      const stored = id ? loadClaim(runDir, id) : undefined;
      // The lead's checkout is the run branch. Only a coordinate wake may be reset, and only back to the commit recorded for that wake.
      const ws = this.batchSpaces[a.name] ?? (a.name === project.lead && stored?.read_only === true ? this.leadSpace : undefined);
      if (stored?.read_only === true) {
        this.revertReadOnly(a, ws, stored);
        return;
      }
      if (ws && results[i]?.ok) this.integrateMember(a, ws, id ?? `${a.name}-${state.rounds}`);
    });
    // Verdict-only correction is only for a never-reopened isolated run layout (stale-review-credit).
    const verdictRevisions = (state.reopened?.length ?? 0) === 0 && project.run?.layout === "run";
    // A solo reviewer's mail is never routed: its verdict is read from its winning attempt's folder only (judgeReview).
    const reviewerName = state.solo_review?.reviewer;
    const routeProject = reviewerName ? { ...project, agents: Object.fromEntries(Object.entries(project.agents).filter(([n]) => n !== reviewerName)) } : project;
    const route = routeOutboxes(routeProject, this.routing(), verdictRevisions);
    for (const d of route.duplicates) {
      emitWakeSkipBestEffort({
        runDir,
        build: () => {
          // read/ is already consumed: classify without touching claims/ (FIFO or bad claim files must not block settle).
          if (d.earlierAt === "read") {
            return buildWakeSkipRow({
              runId: this.runId,
              skipId: `dup:${d.source}:${d.to}`,
              at: new Date().toISOString(),
              agentId: d.to,
              reason: "already-processed",
              messageIds: [d.duplicateOf],
              afterRound: state.rounds,
              from: d.from,
              source: d.source,
              earlier: "read",
            });
          }
          const claimStatus = openClaimStatusOf(runDir, d.duplicateOf);
          const earlier = earlierState(d.earlierAt, claimStatus);
          return buildWakeSkipRow({
            runId: this.runId,
            skipId: `dup:${d.source}:${d.to}`,
            at: new Date().toISOString(),
            agentId: d.to,
            reason: reasonFromEarlier(earlier),
            messageIds: [d.duplicateOf],
            afterRound: state.rounds,
            from: d.from,
            source: d.source,
            earlier,
          });
        },
        log: (event, fields) => log(event, fields),
      });
    }
    for (const m of route.delivered) {
      const a = m.verdict ? (project.agents[m.from] ?? project.agents[roleOfName(project.agents, m.from)]) : undefined;
      if (!m.verdict || !a) continue;
      state.reviews = [...(state.reviews ?? []), { reviewer: a.name, ...(this.workerRef(a).model ? { model: this.workerRef(a).model } : {}), verdict: m.verdict, subject: m.subject, ...(m.reviewHead ? { head: m.reviewHead } : {}), at: new Date().toISOString() }];
    }
    // A done that breaks the completion contract goes back to the lead (a limited number of times).
    let contract: DoneContract | undefined;
    if (route.done) {
      // Steps from before the last reopen were judged by the earlier done; only this segment's must be ticked.
      const earlier = new Set((state.step_base ?? []).map((x) => x.text));
      contract = doneContract(route.done.meta, route.done.body, state.steps?.filter((x) => !earlier.has(x.text)));
      if (contract.missing.length && (state.done_rejections ?? 0) < MAX_DONE_REJECTIONS) {
        state.done_rejections = (state.done_rejections ?? 0) + 1;
        const list = contract.missing.map((m) => `- ${m}`).join("\n");
        deliverOnce(project, this.journal(), `done-reject:${sourceIdOf(route.done.from, route.done.file)}`, {
          from: "dispatcher",
          to: project.lead,
          type: "failure",
          subject: "Your done report was not accepted",
          body: `The run was not ended: your \`done\` report does not meet the completion contract. Missing:\n${list}\n\nSend \`type: done\` again with the frontmatter line \`outcome: completed|partial|blocked|failed\` and the headings \`## Result\`, \`## Files\`, \`## Verification\`, \`## Decisions\`, \`## Not done\`. \`completed\` needs all five and every step ticked; if work remains, report \`partial\` or \`blocked\` (those need only \`## Result\` and \`## Not done\`) or \`failed\`, or send the task that continues the work. (Reminder ${state.done_rejections} of ${MAX_DONE_REJECTIONS}.)`,
        });
        rejectDone(route.done.file);
        say(`  done report sent back to ${project.lead}: missing ${contract.missing.join("; ")}`);
        log("done-rejected", { missing: contract.missing, count: state.done_rejections });
        route.done = undefined;
        contract = undefined;
      }
    }
    let gateFailure: { note: string } | undefined;
    // D-12: a reviewed solo run is reviewed by its reviewer, so the cross-runtime gate does not apply to it.
    if (route.done && contract && contract.missing.length === 0 && contract.outcome === "completed" && !state.solo_review) {
      const head = project.solo ? state.review_target?.head : undefined;
      const why = head && (route.done.meta.review_head !== head || !isVerdict(route.done.meta.verdict))
        ? "The solo review verdict must name the pinned review_head."
        : this.completionBlock();
      if (why && !project.solo && (state.done_rejections ?? 0) < MAX_DONE_REJECTIONS) {
        state.done_rejections = (state.done_rejections ?? 0) + 1;
        deliverOnce(project, this.journal(), `done-gate:${sourceIdOf(route.done.from, route.done.file)}`, {
          from: "dispatcher",
          to: project.lead,
          type: "failure",
          subject: "Your done report was not accepted",
          body: `${why}${this.bindNote ? `\n\n${this.bindNote}` : ""}\n\n(Reminder ${state.done_rejections} of ${MAX_DONE_REJECTIONS}.)`,
        });
        rejectDone(route.done.file);
        say(`  done report sent back to ${project.lead}: ${why}`);
        log("done-rejected", { gate: why, count: state.done_rejections });
        route.done = undefined;
        contract = undefined;
      } else {
        if (why) gateFailure = { note: why };
      }
    }
    // Spec 27: a completed done that met the contract is judged by the project's verify commands (the contract came first).
    let verified: { record: VerifyRecord; cwd: string; failure?: { note: string } } | undefined;
    if (route.done && contract && contract.missing.length === 0 && contract.outcome === "completed" && project.verify && project.verify.commands.length > 0) {
      const v = await this.verifyDone(route.done, project.verify);
      if (v.kind === "cancelled") {
        // No verdict: the done stays in the outbox (routed again on resume); the rest of this settle still runs.
        route.done = undefined;
        contract = undefined;
        this.endReason = "cancelled";
      } else if (v.kind === "rejected") {
        route.done = undefined;
        contract = undefined;
      } else verified = v;
    }
    this.noteTierIgnored(route);
    this.noteFlagIgnored("playbook", route.playbookIgnored);
    this.noteFlagIgnored("read_only", route.readOnlyIgnored);
    const askAccepted = this.handleAsks(route);
    for (const d of route.delivered) log("route", d);
    const handedOff = (from: string, t: SentTopic) => {
      const w = [...state.wakes].reverse().find((x) => x.agent === from);
      if (w) {
        w.sent ??= [];
        w.sent.push(t);
      }
    };
    for (const d of route.delivered) handedOff(d.from, { to: d.to, type: d.type, subject: d.subject });
    if (route.done) handedOff(route.done.from, { to: "(done)", type: "done", subject: route.done.subject });
    if (route.steps) state.steps = mergeSteps(state.step_base, route.steps);
    this.saveState();
    // Output is routed: only now is the input these wake-ups handled consumed.
    for (const a of batch) {
      const c = claims.get(a.name);
      if (!c) continue;
      commitClaim(runDir, c.id);
      claims.delete(a.name);
      const att = attempts.get(a.name);
      if (att) finishAttempt(runDir, att.id, "committed");
      attempts.delete(a.name);
    }
    for (const w of route.warnings) {
      say(`  format warning: mail ${w.id} from ${w.from} lacks ${w.missing.join(", ")}`);
      log("format-warning", w);
    }
    for (const r of route.rejected) {
      say(`  rejected mail from ${r.from}: ${r.reason}`);
      log("rejected", r);
    }
    if (state.solo_review) {
      // Spec 31: judge a finished review turn, apply it, then send a new completed done to the reviewer instead of ending the run.
      // The reviewer's finished claim on this turn's mail, from this batch or (on resume) from before the crash.
      const sr = state.solo_review;
      const claim = sr.stage.kind === "review" ? reviewClaim(runDir, sr.reviewer, sr.stage) : undefined;
      if (claim) this.judgeReview(claim);
      if (await this.applyReview()) return;
      if (route.done) {
        const resolved = resolveDoneOutcome(must(contract, "completion contract of the done report"), state.done_rejections ?? 0, state.blocked_integrations ?? [], verified?.failure, gateFailure);
        if (resolved.outcome === "completed") {
          // What the reviewer is asked to pass: the work tree as it is now (HEAD and uncommitted changes).
          const tree = sr.stage.kind === "implementing" ? await workingTreeHash(project, this.leadSpace, { signal: this.opts.signal }) : undefined;
          this.startReview(route.done, verified, tree);
          route.done = undefined;
        }
      }
    }
    if (route.done) {
      this.noteSharedNotUpdated();
      const { verdict, review_head: reviewHead } = route.done.meta;
      if (project.solo && state.review_target && reviewHead === state.review_target.head && isVerdict(verdict)) {
        const since = state.reopened?.at(-1)?.at ?? "";
        if (!state.reviews?.some((item) => item.reviewer === route.done!.from && item.head === reviewHead && item.verdict === verdict && item.at >= since)) {
          state.reviews = [...(state.reviews ?? []), {
            reviewer: route.done.from, model: this.workerRef(project.agents[project.lead]!).model,
            verdict, head: reviewHead, subject: route.done.subject, at: new Date().toISOString(),
          }];
          this.saveState();
        }
      }
      this.doneMessage = { subject: route.done.subject, body: route.done.body };
      this.openPrRequested = route.done.meta.open_pr === true;
      const resolved = resolveDoneOutcome(must(contract, "completion contract of the done report"), state.done_rejections ?? 0, state.blocked_integrations ?? [], verified?.failure, gateFailure);
      this.doneOutcome = resolved.outcome;
      this.doneNote = resolved.note;
      this.doneVerification = resolved.verification;
      if (verified) this.dispatcherVerification = this.dispatcherVerificationOf(verified.record);
      const advisory = contract?.warnings.length ? `> [agent-lyceum] Format warning: this report has no ${contract.warnings.join(", ")} section (advisory; the report was accepted).\n\n` : "";
      if (advisory) {
        say(`  done report accepted without ${contract?.warnings.join(", ")} (advisory)`);
        log("done-advisory", { missing: contract?.warnings });
      }
      const report = `# ${route.done.subject}\n\n**Outcome:** ${this.doneOutcome}${this.doneNote ? ` (${this.doneNote})` : ""}\n\n${advisory}${route.done.body.trimEnd()}\n${verified ? `\n${verificationSection(verified.record, must(project.verify, "verify settings"), verified.cwd)}` : ""}`;
      atomicWrite(path.join(runDir, RESULT_FILE), report);
      atomicWrite(path.join(runDir, `done-${(state.reopened?.length ?? 0) + 1}.md`), report);
      this.pendingDoneFile = route.done.file;
      log("done", { subject: route.done.subject });
      this.endReason = "done";
      return;
    }
    if (this.endReason) return; // cancelled while verifying: nothing later may change why the run ended
    if (askAccepted) {
      this.endReason = "waiting";
      return;
    }
    const failedIdx = results.findIndex((r) => !r.ok && !r.cancelled);
    if (failedIdx >= 0) {
      const failed = must(batch[failedIdx], "failed agent");
      const r = results[failedIdx];
      this.failure = { agent: failed.name, error: r?.error, attempts: r?.attempts ?? this.cfg.retry + 1, ...(r?.tried ? { tried: r.tried } : {}) };
      state.failure = this.failure;
      this.endReason = failed.name === project.lead ? "lead_failed" : "agent_failed";
      return;
    }
  }



  /** The lead did not touch the handoff notes in this segment: say so once the run ends with a done. */
  private noteSharedNotUpdated(): void {
    const handoffIdx = sharedIndex(this.project);
    const nowShared = handoffIdx && this.sharedAtStart !== undefined ? readIndex(handoffIdx) : undefined;
    if (nowShared !== undefined && nowShared === this.sharedAtStart) {
      this.note(
        nowShared.trim()
          ? `shared-not-updated: the lead did not change the handoff notes (${handoffIdx}) in this segment; a follow-up will see them as they are.`
          : `shared-not-updated: the lead did not write handoff notes (${handoffIdx}) in this segment, so a follow-up will start without handoff notes.`,
      );
    }
  }

  /** The one-line result of the dispatcher's own verification (spec 27). */
  private dispatcherVerificationOf(record: VerifyRecord): { passed: boolean; text: string } {
    const bad = record.commands.find((c) => !commandPassed(c));
    const spec = bad ? this.project.verify?.commands.find((c) => c.name === bad.name) : undefined;
    return bad ? { passed: false, text: `FAILED: ${bad.name} (${spec?.run ?? "?"}) ${describeFailure(bad, spec?.timeout_sec)}` } : { passed: true, text: `passed (${record.commands.map((c) => c.name).join(", ")})` };
  }

  /** The commit the reviewed work is on: the lead's worktree HEAD, or a checkout run's project checkout HEAD (its task branch). */
  private reviewHead(): string | undefined {
    try {
      if (this.leadSpace) return agentGit(this.leadSpace, ["rev-parse", "HEAD"]);
      if (this.checkoutBranch() !== undefined) return snapshotCheckout(this.project.dir)?.head;
    } catch {
      return undefined;
    }
    return undefined;
  }

  /** Where the reviewer compares the work from: the lead's worktree base, or the recorded base commit. */
  private reviewBase(): string | undefined {
    return this.leadSpace?.base ?? this.state.base_sha;
  }

  /**
   * Spec 31: a completed done that passed the contract and verify goes to the reviewer. Order (crash seams in the plan):
   * the stage with the whole report is stored, the review task is delivered once, then the done leaves the outbox.
   */
  private startReview(done: NonNullable<RouteResult["done"]>, verified: { record: VerifyRecord; cwd: string } | undefined, tree: string | undefined): void {
    const { project, state, runDir, log, say } = this;
    const sr = must(state.solo_review, "solo review record");
    if (sr.stage.kind !== "implementing") {
      // Only one review turn at a time: a done sent while the reviewer still has the last one is set aside. It is not mailed back:
      // that would wake the implementer during the review. What it changed is caught when the run finishes (workChangedSinceReview).
      rejectDone(done.file);
      log("done-set-aside", { from: done.from, subject: done.subject, stage: sr.stage.kind });
      this.note(`${done.from} sent another done while its last one was under review; it was set aside. A pass covers only the work as it was when the review started.`);
      return;
    }
    const head = this.reviewHead();
    const report: ReviewReport = {
      subject: done.subject,
      body: done.body,
      from: done.from,
      ...(head ? { head } : {}),
      ...(tree ? { tree } : {}),
      ...(done.meta.open_pr === true ? { open_pr: true as const } : {}),
      ...(verified ? { dispatcher_verification: this.dispatcherVerificationOf(verified.record), verification_section: verificationSection(verified.record, must(project.verify, "verify settings"), verified.cwd) } : {}),
    };
    const source = sourceIdOf(done.from, done.file);
    const stage = { kind: "review" as const, source, n: sr.send_backs + sr.nudges, report };
    sr.stage = stage;
    this.saveState();
    fault("review:staged");
    sendReviewTask(project, this.journal(), stage, "task", { reviewer: sr.reviewer, implementer: project.lead, report, base: this.reviewBase(), taskFile: path.join(runDir, "task.md") });
    fault("review:sent");
    parkDone(runDir, done.file, source);
    fault("review:parked");
    log("review-sent", { reviewer: sr.reviewer, source, n: stage.n });
    say(`  ${project.lead}'s done sent to ${sr.reviewer} for review`);
  }

  /**
   * On resume, a stored `review` stage: redo `startReview`'s side effects, each safe to repeat (the task mail under its key, the
   * done out of the outbox when it is still there). A nudge-born turn has no task mail: its nudge was delivered before the stage
   * was stored. Whether the reviewer is woken or its verdict judged is then up to `settle`, from the claim on this turn's mail.
   */
  private replayReview(): void {
    const { project, state, runDir, log } = this;
    const sr = state.solo_review;
    if (sr?.stage.kind !== "review") return;
    const stage = sr.stage;
    if (!stage.nudged) sendReviewTask(project, this.journal(), stage, "task", { reviewer: sr.reviewer, implementer: project.lead, report: stage.report, base: this.reviewBase(), taskFile: path.join(runDir, "task.md") });
    const outbox = outboxDir(project, stage.report.from);
    let names: string[] = [];
    try {
      names = fs.readdirSync(outbox).filter((n) => n.endsWith(".md"));
    } catch {
      names = [];
    }
    for (const name of names) {
      const file = path.join(outbox, name);
      let id: string;
      try {
        id = sourceIdOf(stage.report.from, file);
      } catch {
        continue;
      }
      if (id === stage.source) parkDone(runDir, file, stage.source);
    }
    log("review-replayed", { reviewer: sr.reviewer, source: stage.source, n: stage.n, ...(stage.nudged ? { nudged: true } : {}) });
  }

  /** After the reviewer's wake: store what its winning attempt said (or that it said nothing) in the stage. The file is not read again. */
  private judgeReview(claimId: string): void {
    const { runDir, project, state, log } = this;
    const sr = state.solo_review;
    if (sr?.stage.kind !== "review") return;
    const { source, n, report } = sr.stage;
    const attempt = winningAttempt(runDir, claimId)?.id ?? "";
    const got = readVerdict(runDir, claimId, project.lead);
    if (got.kind === "verdict") {
      sr.stage = { kind: "judged", source, n, attempt, verdict: got.verdict, reply: got.reply, report };
      this.saveState();
      fault("review:judged");
      log("review-judged", { reviewer: sr.reviewer, verdict: got.verdict, attempt });
      return;
    }
    sr.stage = { kind: "silent", source, n, attempt, report };
    this.saveState();
    log("review-silent", { reviewer: sr.reviewer, attempt, nudges: sr.nudges });
  }

  /**
   * Apply a stored verdict or silence: its side effects first (each safe to repeat), then the next stage. True when the run ends here.
   */
  private async applyReview(): Promise<boolean> {
    const { project, state, say } = this;
    const sr = state.solo_review;
    if (!sr) return false;
    const stage = sr.stage;
    if (stage.kind === "judged") {
      const { next, action, note } = afterVerdict({ ...sr, stage });
      const reviewerModel = project.agents[sr.reviewer] ? this.workerRef(must(project.agents[sr.reviewer], "reviewer")).model : undefined;
      let end: ReviewEnd | undefined;
      if (action === "send_back") {
        deliverOnce(project, this.journal(), reviewKey(stage, "changes", stage.attempt), {
          from: sr.reviewer,
          to: project.lead,
          type: "reply",
          subject: stage.reply.subject,
          verdict: "changes_requested",
          body: `${sr.reviewer} asked for changes (send-back ${next.send_backs} of ${MAX_REVIEW_SEND_BACKS}). Fix them and send \`type: done\` again.\n\n${stage.reply.body.trimEnd()}\n`,
        });
        say(`  ${sr.reviewer} asked for changes: sent back to ${project.lead}`);
      } else if (action === "finish") {
        // A pass covers the work the reviewer was given. Work that changed since then is not finished as reviewed.
        const changed = await this.workChangedSinceReview(stage.report, sr.reviewer);
        end = changed ? { outcome: "partial", note: changed } : { outcome: "completed" };
      } else {
        end = { outcome: "partial", ...(note ? { note } : {}), unresolved: { verdict: stage.verdict, ...stage.reply } };
      }
      fault("review:applied");
      // A pass on work that changed since is not recorded: it would become a Reviewed-by [pass] on a commit nobody reviewed.
      const stale = action === "finish" && end?.outcome !== "completed";
      if (!stale) {
        state.reviews = [
          ...(state.reviews ?? []),
          { reviewer: sr.reviewer, ...(reviewerModel ? { model: reviewerModel } : {}), verdict: stage.verdict, subject: stage.reply.subject, ...(stage.report.head ? { head: stage.report.head } : {}), at: new Date().toISOString() },
        ];
      }
      state.solo_review = end ? closedWith(next, stage.report, end) : next;
      this.saveState();
      if (!end) return false;
      fault("review:closed");
      this.finishReviewed(stage.report, end);
      return true;
    }
    if (stage.kind === "silent") {
      const { next, action, note } = afterSilence({ ...sr, stage });
      if (action === "nudge") {
        sendReviewTask(project, this.journal(), stage, "nudge", {
          reviewer: sr.reviewer,
          implementer: project.lead,
          report: stage.report,
          base: this.reviewBase(),
          taskFile: path.join(this.runDir, "task.md"),
          nudge: { n: next.nudges, max: MAX_REVIEW_NUDGES },
        });
        say(`  ${sr.reviewer} gave no verdict: reminder ${next.nudges} of ${MAX_REVIEW_NUDGES}`);
      }
      fault("review:applied");
      const end: ReviewEnd | undefined = action === "nudge" ? undefined : { outcome: "partial", ...(note ? { note } : {}) };
      state.solo_review = end ? closedWith(next, stage.report, end) : next;
      this.saveState();
      if (!end) return false;
      fault("review:closed");
      this.finishReviewed(stage.report, end);
      return true;
    }
    return false;
  }

  /**
   * Final review IMPORTANT 2: the reviewed work tree (or, without its hash, HEAD) is compared with the work now. A reason when it
   * changed (or cannot be read), so the run does not finish a pass on work nobody reviewed; undefined when it is the same.
   */
  private async workChangedSinceReview(report: ReviewReport, reviewer: string): Promise<string | undefined> {
    const changed = (what: string) => `The work changed after ${reviewer} started the review (${what}), so its pass does not cover what would be committed. Resume the run with a follow-up to have the current work reviewed.`;
    if (report.tree) {
      const now = await workingTreeHash(this.project, this.leadSpace, { signal: this.opts.signal });
      if (now === undefined) return changed("the work tree could not be read to compare it with the reviewed one");
      if (now !== report.tree) return changed(`reviewed tree ${report.tree.slice(0, 12)}, now ${now.slice(0, 12)}`);
      return undefined;
    }
    if (report.head) {
      const now = this.reviewHead();
      if (now !== report.head) return changed(`reviewed HEAD ${report.head.slice(0, 12)}, now ${now?.slice(0, 12) ?? "unreadable"}`);
    }
    return undefined;
  }

  /** End the run on a reviewed done, from the report stored in the stage (the outbox file is gone). Writing the result again is harmless. */
  private finishReviewed(report: ReviewReport, end: ReviewEnd): void {
    const { runDir, state, log, say } = this;
    this.noteSharedNotUpdated();
    const contract = doneContract({ outcome: "completed" }, report.body);
    this.doneMessage = { subject: report.subject, body: report.body };
    this.openPrRequested = report.open_pr === true;
    this.doneOutcome = end.outcome;
    this.doneNote = end.note;
    this.doneVerification = contract.verification;
    if (report.dispatcher_verification) this.dispatcherVerification = report.dispatcher_verification;
    const advisory = contract.warnings.length ? `> [agent-lyceum] Format warning: this report has no ${contract.warnings.join(", ")} section (advisory; the report was accepted).\n\n` : "";
    const unresolved = end.unresolved
      ? `\n## Unresolved review (${state.solo_review?.reviewer ?? "reviewer"}, verdict: ${end.unresolved.verdict})\n\n### ${end.unresolved.subject}\n\n${end.unresolved.body.trimEnd()}\n`
      : "";
    const text = `# ${report.subject}\n\n**Outcome:** ${end.outcome}${end.note ? ` (${end.note})` : ""}\n\n${advisory}${report.body.trimEnd()}\n${report.verification_section ? `\n${report.verification_section}` : ""}${unresolved}`;
    atomicWrite(path.join(runDir, RESULT_FILE), text);
    atomicWrite(path.join(runDir, `done-${(state.reopened?.length ?? 0) + 1}.md`), text);
    log("done", { subject: report.subject, reviewed: true, outcome: end.outcome });
    if (end.note) say(`  ${end.note}`);
    this.endReason = "done";
  }

  /**
   * On resume: the review was closed (its verdict applied, the done parked) but the run's end was never stored, so nothing else
   * would end it. Finish it again from the closed stage, as the first process did: result.md and done-N.md are written whole again.
   */
  private replayReviewedFinish(): void {
    const stage = this.state.solo_review?.stage;
    if (this.endReason || this.resume?.end_reason !== undefined || stage?.kind !== "closed" || !stage.report || !stage.end) return;
    this.log("review-finish-replayed", { source: stage.source, verdict: stage.verdict, outcome: stage.end.outcome });
    this.finishReviewed(stage.report, stage.end);
  }

  /** D-13: the run stopped while a done was under review. Its report is kept in result.md so nothing the implementer wrote is lost. */
  private reviewUnfinished(endReason: EndReason, outcome: RunOutcome): void {
    const stage = this.state.solo_review?.stage;
    if (!stage || (stage.kind !== "review" && stage.kind !== "judged" && stage.kind !== "silent")) return;
    const { report } = stage;
    const why = `review did not finish (${endReason})`;
    atomicWrite(path.join(this.runDir, RESULT_FILE), `# ${report.subject}\n\n**Outcome:** ${outcome} (${why})\n\n${report.body.trimEnd()}\n${report.verification_section ? `\n${report.verification_section}` : ""}`);
    this.note(`The ${why}: ${report.from}'s done report is kept in result.md; resume the run to finish the review.`);
  }

  /**
   * Run the project's verify commands on a completed `done` (spec 27). `passed`: accept; `exhausted`: accept as partial;
   * `rejected`: sent back to the lead (the done file is set aside); `cancelled`: no verdict, the done file stays in the outbox.
   * The commands are `project.verify` as loaded when this process started (project.yaml is not read again during a run).
   */
  private async verifyDone(done: NonNullable<RouteResult["done"]>, verify: VerifySettings): Promise<{ kind: "cancelled" } | { kind: "rejected" } | { kind: "passed" | "exhausted"; record: VerifyRecord; cwd: string; failure?: { note: string } }> {
    const { say, runDir, project, log, state } = this;
    const cwd = this.leadSpace?.dir ?? project.dir;
    const source = sourceIdOf(done.from, done.file);
    // The tree is hashed before any command runs; with the lead's worktree this uses the pinned git, never a bare one.
    const diffHash = await workingTreeHash(project, this.leadSpace, { signal: this.opts.signal });
    say(`  verifying ${project.lead}'s done: ${verify.commands.map((c) => c.name).join(", ")}`);
    const out = await runVerify(verify, runDir, state.verify, { cwd, signal: this.opts.signal, ...this.opts.verifyTiming }, {
      start: (name) => log("verify-start", { name }),
      end: (c) => log("verify-end", { name: c.name, exit: c.exit, ms: c.ms, timed_out: c.timed_out, ...(c.error ? { error: c.error } : {}) }),
    });
    if (out.cancelled) {
      say("  verification cancelled: no verdict; the done report stays for the next resume");
      log("verify-cancelled", { source });
      return { kind: "cancelled" };
    }
    const record: VerifyRecord = { at: new Date().toISOString(), passed: out.passed, source, ...(diffHash ? { diff_hash: diffHash } : {}), commands: out.commands };
    state.verify = [...(state.verify ?? []), record];
    if (out.passed) return { kind: "passed", record, cwd };
    const failed = must(out.failed, "failed verify command");
    const spec = must(verify.commands.find((c) => c.name === failed.name), "verify command");
    const counted = state.verify_rejected?.includes(source) ?? false;
    const used = state.verify_rejections ?? 0;
    const cmp = compareWithLastRejection({ source, fingerprint: must(failed.fingerprint, "failure fingerprint"), hash: diffHash, worktree: this.leadSpace !== undefined, records: state.verify, rejected: state.verify_rejected });
    const segment = state.reopened?.length ?? 0;
    const left = verify.max_rejections - used;
    const action = repeatAction(cmp, { counted, stoppedBefore: stoppedInSegment(state.verify, source, segment), left });
    log("verify-repeat", { source, name: failed.name, fingerprint: failed.fingerprint, previous: cmp.previous ?? null, same_fingerprint: cmp.sameFingerprint, hash: cmp.hash, action, rejections_left: left });
    if (action === "limit") {
      const note = `Verification failed after ${used} rejection(s): \`${failed.name}\` (\`${spec.run}\`) ${describeFailure(failed, spec.timeout_sec)}; see ${failed.log}. Reported as partial; the lead's report is kept as written.`;
      log("verify-failed", { name: failed.name, exit: failed.exit });
      return { kind: "exhausted", record, cwd, failure: { note } };
    }
    if (action === "stop") {
      // The verdict is stored before anything else, so a replay after a crash keeps it even if the command's output differs this time.
      record.repeat_stop_segment = segment;
      const note = repeatStopNote(failed.name, spec.run, describeFailure(failed, spec.timeout_sec), failed.log, used, verify.max_rejections);
      this.saveState();
      fault("verify:stopped");
      log("verify-failed", { name: failed.name, exit: failed.exit, repeat: true });
      say(`  done report not sent back: ${failed.name} failed the same way as last time and the workspace has not changed; accepted as partial`);
      return { kind: "exhausted", record, cwd, failure: { note } };
    }
    // Counted once per done file: the count and its source id are saved before the mail goes out, so a replay after a crash neither counts nor sends twice.
    if (!counted) {
      state.verify_rejections = used + 1;
      state.verify_rejected = [...(state.verify_rejected ?? []), source];
    }
    this.saveState();
    fault("verify:counted");
    deliverOnce(project, this.journal(), `verify-reject:${source}`, {
      from: "dispatcher",
      to: project.lead,
      type: "failure",
      subject: "Your done report failed verification",
      body: withRepeatLabel(action, cmp.hash, rejectionMessage(failed, spec.run, out.tails[failed.name] ?? "", spec.timeout_sec, state.verify_rejections ?? used, verify.max_rejections)),
    });
    fault("verify:sent");
    rejectDone(done.file);
    say(`  done report sent back to ${project.lead}: ${failed.name} ${describeFailure(failed, spec.timeout_sec)}`);
    log("verify-rejected", { name: failed.name, exit: failed.exit, count: state.verify_rejections });
    return { kind: "rejected" };
  }

  /** The user answered: send each asker its answers as a `reply`, then mark them delivered. Safe to repeat after a crash. */
  private deliverAnswers(): void {
    const { runDir, project, log } = this;
    const reply = readAskReply(runDir);
    if (!reply) return;
    const ids = reply.questions.filter((q) => !q.delivered).map((q) => q.id).join(",");
    for (const asker of askersWithAnswers(reply)) {
      deliverOnce(project, this.journal(), `ask-answer:${ids}:${asker}`, {
        from: "user",
        to: asker,
        type: "reply",
        subject: "Answers to your questions",
        body: renderAnswers(reply, asker),
      });
    }
    writeAskReply(runDir, markDelivered(reply));
    log("ask-answered", { questions: ids });
  }


  /** Store the questions of this pass's valid `ask` mails; malformed ones go back to their sender. Returns true when the run should now wait. */
  private handleAsks(route: RouteResult): boolean {
    const { say, runDir, project, log, state } = this;
    if (route.asks.length === 0) return false;
    let reply = readAskReply(runDir);
    const accepted: string[] = [];
    for (const a of route.asks) {
      const parsed = parseAskBody(a.body);
      const added = parsed.ok ? addBatch(reply, a.from, state.rounds, parsed.questions) : parsed;
      if (!added.ok) {
        const n = (state.ask_rejections?.[a.from] ?? 0) + 1;
        state.ask_rejections = { ...state.ask_rejections, [a.from]: n };
        rejectDone(a.file);
        const reason = added.error;
        say(`  ask from ${a.from} rejected: ${reason}`);
        log("ask-rejected", { from: a.from, reason, count: n });
        if (n <= MAX_ASK_REJECTIONS) {
          deliverOnce(project, this.journal(), `ask-reject:${a.source}`, {
            from: "dispatcher",
            to: a.from,
            type: "failure",
            subject: "Your ask was not accepted",
            body: `Your \`ask\` was not accepted: ${reason}.\n\nSend it again with this shape (at most 10 questions; \`options\` and \`suggested\` are optional):\n\n<ask>\n  <question id="q1">\n    <text>Question?</text>\n    <options><option>a</option><option>b</option></options>\n    <suggested reason="why">a</suggested>\n  </question>\n</ask>\n\n(Reminder ${n} of ${MAX_ASK_REJECTIONS}.)`,
          });
        } else {
          deliverOnce(project, this.journal(), `ask-reject:${a.source}`, {
            from: "dispatcher",
            to: project.lead,
            type: "failure",
            subject: `${a.from}'s ask was rejected ${n} times`,
            body: `${a.from} sent a malformed \`ask\` rejected ${n} times (last problem: ${reason}). It was dropped. Decide without asking the user, or send the question yourself in the correct format.`,
          });
        }
        continue;
      }
      reply = added.reply;
      accepted.push(a.file);
    }
    if (!accepted.length || !reply) return false;
    if (route.done) {
      for (const f of accepted) finishDone(f);
      this.note("An ask was ignored because the lead also sent done in the same round.");
      return false;
    }
    // Questions are stored first, the outbox file moves second: a crash in between re-routes the same ask, and addBatch skips it.
    writeAskReply(runDir, reply);
    for (const f of accepted) finishDone(f);
    log("ask", { questions: reply.questions.filter((q) => !q.delivered).map((q) => q.id) });
    say(`  waiting for your answers: ${askReplyPath(runDir)}`);
    return true;
  }


  /**
   * Concurrent runs, at the end of the run: the lead's work is committed on its branch for you to merge.
   * A run that waits for your answers has not ended (it will be resumed in the same worktree), so it commits nothing.
   */
  private finishLead(endReason: EndReason): ResultBranch | undefined {
    const { say, log, state, runDir, runId, project } = this;
    const checkoutBranch = this.checkoutBranch();
    if ((!this.leadSpace && checkoutBranch === undefined) || endReason === "waiting") return undefined;
    // Where the lead's work is and what it is called, for the notes: the recorded task branch for a checkout run.
    const where = this.leadSpace ? { branch: this.leadSpace.branch, dir: this.leadSpace.root } : { branch: must(checkoutBranch, "task branch"), dir: project.dir };
    try {
      const lead = project.agents[project.lead];
      const message = withTrailers(
        `agent-lyceum: ${project.lead}'s work for run ${runId}`,
        state.task_summary,
        trailers({ implementers: state.implementers, lead: lead ? this.workerRef(lead) : undefined, reviews: state.solo_review ? reviewsInSegment(state.reviews ?? [], state.solo_review.segment_start) : state.reviews, runId }),
      );
      const patch = path.join(runDir, "lead.patch");
      const rb = this.leadSpace ? finishLeadBranch(this.leadSpace, message, patch) : finishCheckoutBranch(project.dir, where.branch, must(state.base_sha, "base_sha"), message, patch);
      if (!rb) {
        // Nothing was committed: HEAD is not the task branch, so a commit would land on whatever it names now.
        this.note(`The work was not committed: ${checkoutHeadProblem(project.dir, where.branch) ?? `the project checkout is not on ${where.branch}`} It is still in ${where.dir}; no result branch is recorded.`);
        return undefined;
      }
      state.result_branch = rb;
      log("lead-branch", { ...rb });
      say(rb.files ? `  work is on branch ${rb.branch} (${rb.files} file(s)); bring it into your repo with: git merge ${rb.branch}` : `  ${rb.branch}: no file changes`);
      return rb;
    } catch (e) {
      this.note(`Could not commit the work on ${where.branch}: ${(e as Error).message.split("\n")[0]}. It is still in ${where.dir}.`);
      return undefined;
    }
  }

  /**
   * The lead asked for a pull request in `done`. It is opened from the lead's branch, by the dispatcher, outside any agent sandbox.
   * A request that cannot be honoured is reported and noted; it never changes how the run turned out.
   */
  private maybeOpenPr(endReason: EndReason, outcome: RunOutcome, rb: ResultBranch | undefined): PrOutcome | undefined {
    if (!this.openPrRequested) return undefined;
    const { say, log, state, runDir, project } = this;
    const skip = (reason: string): PrOutcome => {
      this.note(`A pull request was asked for but not opened: ${reason}`);
      return { status: "skipped", reason };
    };
    if (endReason !== "done" || outcome !== "completed") return skip(`the run did not end completed (${endReason}, outcome ${outcome}).`);
    const checkout = state.workspace_mode === "checkout";
    const branchName = this.leadSpace?.branch ?? state.task_branch;
    if (!rb) {
      if (!this.leadSpace && !checkout) return skip(`this run works directly in ${this.project.dir} (not a git repo with a commit), so there is no branch to push.`);
      return skip(`the work could not be committed on ${branchName ?? "the task branch"}.`);
    }
    if (!rb.files) return skip(`${rb.branch} has no file changes.`);

    const existingUrl = state.pr_url;
    // Never the lead's worktree: the agent can write it (and its git pointers), and git would run what it planted there.
    const cwd = toplevel(project.dir);
    const base = state.base_ref?.replace(/^origin\//, "");
    const bodyFile = path.join(runDir, "pr-body.md");
    const title = prTitle(state.task_summary);
    const body = prBody(this.doneMessage?.body ?? "");
    // Where the push goes is what the run recorded when it started. A remote someone changed since (config, pushurl, an agent's write) is not pushed to.
    if (checkout || state.base_ref !== undefined || state.origin_url !== undefined) {
      const recorded = state.origin_url;
      const now = this.prRunner("git", ["remote", "get-url", "--push", "origin"], cwd);
      const problem = !recorded
        ? "the push URL of origin was not recorded when the run started"
        : !now.ok || !now.out.trim()
          ? "the push URL of origin can no longer be read"
          : now.out.trim() !== recorded
            ? `the push URL of origin is now ${now.out.trim()}, but the run recorded ${recorded}`
            : undefined;
      if (problem) {
        let written = "";
        try {
          atomicWrite(bodyFile, body);
        } catch {
          written = " (the description could not be written to the run directory)";
        }
        const manual = manualPrCommands({ cwd, branch: rb.branch, base, title, bodyFile });
        return skip(`${problem}, so ${rb.branch} was not pushed. If the remote is right, finish by hand${written}:\n${manual.map((m) => `  ${m}`).join("\n")}`);
      }
    }
    const result = openPullRequest({
      cwd,
      branch: rb.branch,
      title,
      body,
      bodyFile,
      base,
      pinnedGit: PINNED_CONFIG,
      run: this.prRunner,
      existingUrl,
    });
    log("pull-request", { ...result });
    if (result.status === "opened") {
      say(`  pull request ${result.updated ? "updated" : "opened"}: ${result.url}`);
      if (existingUrl && !result.updated && !state.notes?.some((n) => n.includes(existingUrl)))
        this.note(`The earlier pull request ${existingUrl} was no longer open; a new one was opened for the follow-up work.`);
      state.pr_url = result.url;
    } else {
      this.note(`The pull request could not be opened (${result.step}: ${result.reason}). The branch ${rb.branch} is kept.${result.manual.length ? ` To finish by hand:\n${result.manual.map((m) => `  ${m}`).join("\n")}` : ""}`);
    }
    return result;
  }

  /** Checks named in the task that are not verify commands. Undefined when binding is off or everything matches. */
  private bindMismatch(): string | undefined {
    const verify = this.project.verify;
    if (!verify?.bind_task) return undefined;
    const missing = unboundCommands(this.userTask()?.text ?? "", verify.commands.map((c) => c.run));
    if (!missing.length) return undefined;
    return `These checks are named in the task's Verification section but are not in project.yaml verify.commands, so they were not run: ${missing.join(", ")}. The outcome is unchanged. Add them to verify.commands before the next run. The dispatcher does not run commands taken from the task.`;
  }

  /** On resume: sort out what the interrupted process left behind before anything is woken. */
  private async recover(): Promise<void> {
    const { say, runId, runDir, project, wsMode, log } = this;
    if (this.resume?.end_reason === "waiting") this.deliverAnswers();
    // A reviewer wake that died before the guard judged it: its proposal edits are undone from the copy kept on disk (D-15).
    const left: string[] = [];
    const restored = restoreProposalBaseline(runDir, proposalsDir(project), {
      foreignPrefixes: proposalForeignPrefixes(project.home, project.paths.root, project.paths.runs, runId),
      // Like the guard: while another run may have written the tree, only this run's own proposals are put back.
      othersActive: (mark) => mark.live.length > 0 || this.otherLiveRuns().length > 0 || runsStartedAfter(project.paths.runs, mark.stamp, runId).length > 0,
      ownPrefix: shortIdOf(runId),
      left: (file) => left.push(file),
    });
    for (const file of left) {
      say(`  proposal changed while another run of the project was live; kept: ${file}`);
      log("protected-change-unattributed", { file, during: "interrupted review" });
    }
    if (restored) {
      this.guard.adoptProposals();
      this.note(
        `The proposals tree was put back to how it was before the interrupted review: a reviewer writes no proposals.${left.length ? ` ${left.length} change(s) not under this run's own id were kept, because another run of the project may have made them: ${left.join(", ")}.` : ""}`,
      );
    }
    const rec = recoverRunMail(runDir, { outboxOf: (agent) => outboxDir(project, agent) });
    for (const i of rec.interrupted) {
      this.note(
        `${i.attempt.agent} attempt ${i.attempt.n} was interrupted${i.parked.length ? `; ${i.parked.length} output file(s) set aside in ${path.join("mail", "attempts", i.attempt.id, "outbox")}` : ""}. ` +
          `Anything it already did outside its mailbox (file edits, commands) may have happened and can happen again when the message is redone: side effects may have happened.`,
      );
    }
    if (rec.abandoned.length || rec.finalized.length || rec.ready.length) {
      log("recover", { abandoned: rec.abandoned.map((c) => c.id), finalized: rec.finalized, ready: rec.ready.map((c) => c.id) });
    }
    const undoReadOnly = (c: ClaimRecord) => {
      if (c.read_only !== true || !c.head) return;
      const agent = project.agents[c.agent];
      if (!agent) return;
      const own = agent.name === project.lead ? (this.leadSpace ?? existingAgentWorkspace(project, runId, project.lead)) : existingAgentWorkspace(project, runId, agent.name);
      if (!own && wsMode === "worktree" && agent.name !== project.lead) return;
      this.revertReadOnly(agent, own, c);
    };
    for (const c of rec.abandoned) undoReadOnly(c);
    for (const c of rec.ready) undoReadOnly(c);
    // A member whose wake-up finished before the crash: bring its files in (repeating is harmless) before its mail is routed.
    if (wsMode === "worktree") {
      for (const c of rec.ready) {
        if (c.read_only === true) continue;
        const agent = project.agents[c.agent];
        const ws = agent && agent.name !== project.lead ? existingAgentWorkspace(project, runId, agent.name) : undefined;
        if (agent && ws) this.integrateMember(agent, ws, c.id);
      }
    }
    for (const c of rec.abandoned) say(`  ${c.agent}'s unfinished wake-up is redone: its ${c.message_ids.length} message(s) stay unread`);
    this.replayReview();
    await this.settle([], []);
    this.replayReviewedFinish();
    // Wake-ups that had finished before the crash: their output is routed now, so their input is consumed.
    // Skip append is after commitClaim completes (spec 33 T6): a kill between committed and append leaves a gap.
    for (const c of rec.ready) {
      commitClaim(runDir, c.id);
      emitWakeSkipBestEffort({
        runDir,
        build: () =>
          buildWakeSkipRow({
            runId,
            skipId: `ready:${c.id}`,
            at: new Date().toISOString(),
            agentId: c.agent,
            reason: "already-processed",
            messageIds: c.message_ids.slice(),
            afterRound: this.state.rounds,
          }),
        log: (event, fields) => log(event, fields),
      });
    }
  }


  async run(): Promise<RunSummary> {
    if (this.resume) await this.recover();
    this.bindNote = this.bindMismatch();
    if (this.bindNote) this.note(this.bindNote);

    const { say, runId, runDir, wsMode, log, state, opts } = this;
    let project = this.project;
    // When the lead was the last one woken and left every mailbox empty without a `done`, remind it once instead of ending silently.
    let leadWasLast = false;
    let nudged = false;
    while (!this.endReason) {
      if (opts.signal?.aborted) {
        this.endReason = "cancelled";
        break;
      }
      this.assignHeld();
      project = this.project;
      let pending = this.pendingAgents();
      if (pending.length === 0 && leadWasLast && !nudged) {
        nudged = true;
        say("  lead left no mail and no done: reminding it to send one");
        log("nudge", { to: project.lead });
        deliverOnce(project, this.journal(), `nudge:${state.rounds}`, {
          from: "dispatcher",
          to: project.lead,
          type: "failure",
          subject: "No done message sent",
          body: `All mailboxes are empty and you have not sent a \`done\` message, so the run would end without a final report. If the job is finished and verified, send \`type: done\` now (with \`outcome: completed|partial|blocked|failed\` in the frontmatter and \`## Result\`, \`## Files\`, \`## Verification\`, \`## Decisions\`, \`## Not done\`${state.steps ? " and the full `## Steps` checklist" : ""}). If work remains, send the \`task\` that continues it. Writing a summary in your reply text does not count: only mail is delivered.`,
        });
        pending = this.pendingAgents();
      }
      if (pending.length === 0) {
        const stalled = await this.stallHeld();
        if (opts.signal?.aborted) {
          this.endReason = "cancelled";
          break;
        }
        if (stalled === "retry") continue;
        if (stalled === "notified") pending = this.pendingAgents();
      }
      if (pending.length === 0) {
        this.endReason = "idle";
        break;
      }
      if (state.max_rounds > 0 && state.rounds >= state.max_rounds) {
        this.endReason = "max_rounds";
        break;
      }
      const batch = this.pickBatch(pending);
      this.batchSpaces = {};
      const members = batch.filter((a) => a.name !== project.lead);
      if (wsMode === "worktree" && members.length) {
        // A checkout run snapshots the project checkout: not once HEAD is off the task branch (the members would start from, and the lead's work be taken for, another branch).
        const moved = this.checkoutMoved();
        if (moved) {
          this.note(`${moved} The members were not woken and nothing was committed.`);
          this.endReason = "lead_failed";
          break;
        }
        state.snapshots = (state.snapshots ?? 0) + 1;
        this.saveState();
        let ref: string;
        try {
          ref = snapshotBase(project, runId, state.snapshots, this.leadSpace);
        } catch (e) {
          // The lead's worktree was refused (or could not be read): the run cannot go on, and the work stays where it is.
          this.note(`Could not snapshot ${this.leadSpace ? `${project.lead}'s worktree ${this.leadSpace.root}` : "the repo"} for the next batch: ${(e as Error).message.split("\n")[0]}`);
          this.endReason = "lead_failed";
          break;
        }
        for (const a of members) {
          try {
            const ws = prepareAgentWorkspace(project, runId, a.name, ref);
            // An instance gets one more containment check with the worktree it really got (spec 23.11 point 3).
            const inst = a.instance;
            const conflict = inst ? (opts.instanceCheck ? opts.instanceCheck(inst.role, inst.k) : this.containment.checkWorkspace(inst.role, inst.k, ws)) : undefined;
            if (conflict) throw new Error(`${a.name} ${conflict}`);
            this.batchSpaces[a.name] = ws;
          } catch (e) {
            this.refuseMember(a, (e as Error).message);
          }
        }
        log("workspaces", { snapshot: ref, agents: Object.fromEntries(Object.entries(this.batchSpaces).map(([n, w]) => [n, w.dir])) });
      }
      this.guard.rebase();
      // a member whose worktree was refused is not woken (it would have no worktree of its own)
      const awake = wsMode === "worktree" ? batch.filter((a) => a.name === project.lead || this.batchSpaces[a.name]) : batch;
      const results = await Promise.all(awake.map((a) => this.wake(a)));
      leadWasLast = awake.some((a) => a.name === project.lead);
      if (awake.some((a) => a.name !== project.lead)) nudged = false;
      await this.settle(awake, results);
      if (!this.endReason && opts.signal?.aborted) this.endReason = "cancelled";
    }

    const endReason = must(this.endReason, "end reason");
    const { outcome, note: outcomeNote } = endOutcome(endReason, endReason === "done" ? { outcome: this.doneOutcome ?? "partial", note: this.doneNote } : undefined, this.failure);
    state.end_reason = endReason;
    state.outcome = outcome;
    state.outcome_note = outcomeNote;
    state.verification = this.doneVerification;
    state.ended_at = new Date().toISOString();
    if (endReason !== "done" && endReason !== "waiting") this.reviewUnfinished(endReason, outcome);
    const resultBranch = this.finishLead(endReason);
    fault("run:lead-finished");
    let pr: PrOutcome | undefined;
    if (this.openPrRequested) {
      // The network step can take minutes: the run is stored as ended first, so an interruption there loses nothing and a resume does not push again.
      this.saveState();
      if (this.pendingDoneFile) finishDone(this.pendingDoneFile);
      this.pendingDoneFile = undefined;
      pr = this.maybeOpenPr(endReason, outcome, resultBranch);
    }
    log("end", { reason: endReason, outcome, rounds: state.rounds });
    this.saveState();
    fault("run:ended");
    if (this.pendingDoneFile) finishDone(this.pendingDoneFile);
    return { runId, name: state.name, runDir, rounds: state.rounds, endReason, outcome, outcomeNote, verification: this.doneVerification, ...(this.dispatcherVerification ? { dispatcherVerification: this.dispatcherVerification } : {}), doneMessage: this.doneMessage, askReplyPath: endReason === "waiting" ? askReplyPath(runDir) : undefined, resultBranch, pr, project: project.name, failure: this.failure };
  }
}
