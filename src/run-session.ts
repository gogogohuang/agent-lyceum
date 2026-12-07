import fs from "node:fs";
import path from "node:path";
import { invokeWithSandboxChecks } from "./sandbox-invocation.js";
import { realInvoker, type Invoker, type WakeResult } from "./adapters/index.js";
import type { ResolvedAgent, ResolvedProject } from "./config.js";
import { agentForCandidate, candidatesFor, Cooldowns, defaultSleep, deferredAttempts, planAttempts, runWithFallback, type Candidate, type Tried } from "./fallback.js";
import type { DispatcherSettings, VerifySettings } from "./schema.js";
import { compareWithLastRejection, repeatAction, repeatStopNote, stoppedInSegment, withRepeatLabel } from "./repeat-detect.js";
import { commandPassed, describeFailure, rejectionMessage, runVerify, verificationSection } from "./verify.js";
import { briefOf, digestOf, doneContract, mergeSteps, parseSteps, type DoneContract } from "./format.js";
import { otherCallPrefixes, proposalForeignPrefixes, ProtectedGuard, runsStartedAfter, type GuardOptions } from "./guard.js";
import { listRunLocks, lockHolderAlive } from "./project-lock.js";
import { addBatch, askersWithAnswers, askReplyPath, checkAnswers, describeCheck, isComplete, markDelivered, parseAskBody, readAskReply, renderAnswers, resolveOptionLetters, writeAskReply } from "./ask-reply.js";
import { deliver, deliverOnce, ensureAgentDirs, ensureProjectDirs, finishDone, listUnread, markRead, PENDING_DIR, readMessageNoFollow, rejectDone, routeOutboxes, unreadFiles, type InstanceRouting, type ReviewAdmission, type RouteResult } from "./mailbox.js";
import { type InstanceContainment, instanceContainment } from "./instance-containment.js";
import { DEFAULT_MAX_INSTANCES, assertInstancesResumable, heldStallKey, instanceCap, ownersOf, parseSlotName, planAssignments, roleOfName, type HeldMsg } from "./instances.js";
import { abandonClaim, attemptLogDir, sourceIdOf, beginAttempt, claimMessages, commitClaim, fault, finishAttempt, listAttempts, loadClaim, markOutputReady, parkOutbox, previousClaim, recoverRunMail, setClaimReadOnly, RouteJournal, type AttemptRecord, type ClaimRecord } from "./message-store.js";
import { createRunLog } from "./run-log.js";
import { endOutcome, resolveDoneOutcome } from "./run-outcome.js";
import { crossRuntimeBlock } from "./review-gate.js";
import { unboundCommands } from "./task-bind.js";
import { capBatch, DEFAULT_MAX_AWAKE } from "./wake-cap.js";
import { wakeIsReadOnly } from "./playbook.js";
import { coordinatePolicy, ensureReviewerProposalDir, inboxDir, osSandboxAvailable, outboxDir, proposalsDir, readOnlyPolicy, reviewWakeDir, sharedIndex } from "./policy.js";
import { buildSystemPrompt, buildUserPrompt, pickMessages } from "./prompt.js";
import { collectDrafts, priorFailedAttempts, redoUserPrompt, type DraftsResult, type PriorAttempt } from "./redo.js";
import { atomicWrite, readFileCapped } from "./fs-util.js";
import type { RunOutcome } from "./schema.js";
import { trailers, withTrailers, type WorkerRef } from "./attribution.js";
import { agentGit, assertWorktreeRunnable, beginCheckoutRun, checkoutHeadProblem, collectAgentChanges, commitWorkspace, dirtyPaths, existingAgentWorkspace, finishCheckoutBranch, finishLeadBranch, integrateAgentChanges, prepareAgentWorkspace, recutLeadWorkspace, refusedIntegration, remoteBaseNote, borrowedEdits, restoreWorkspaceEdits, rollbackCheckoutStart, snapshotBase, snapshotCheckout, snapshotCommit, snapshotHead, toplevel, workspaceDirty, workspaceStatusPaths, workingTreeHash, PINNED_CONFIG, type AgentWorkspace, type ChangeSet, type IntegrationResult, type ResultBranch, type WorkspacePlan, type WorkspaceMode } from "./worktree.js";
import { bindRunProject, CHECKOUT_SCHEMA_VERSION, newRunId, newRunState, roundLimit, roundsLabel, saveRunState, type EndReason, type InstanceTable, type RunFailure, type RunState, type SentTopic, type VerifyRecord, type TriedModel } from "./run-store.js";
import { soloProject, soloReviewProject } from "./solo.js";
import { MAX_REVIEW_NUDGES, MAX_REVIEW_SEND_BACKS, reviewAdmission, reviewsInSegment, reviewerWorkspaceBlock, SOLO_REVIEW_SCHEMA_VERSION, type ReviewWakeRecord } from "./solo-review.js";
import YAML from "yaml";
import { taskMessageBody, type PreparedTask } from "./task.js";
import { must } from "./assert.js";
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

export const MAX_DONE_REJECTIONS = 2;
/** How many times a malformed `ask` goes back to its sender before the lead is told instead. */
export const MAX_ASK_REJECTIONS = 2;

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
  /** Review that member's completed `done` inside the same run (`run --agent --reviewer`). A resumed run uses `state.solo_review`. */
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
    const soloName = resume ? resume.solo_agent : opts.soloAgent;
    const reviewerName = resume ? resume.solo_review?.reviewer : opts.soloReviewer;
    if (reviewerName && opts.plan.mode === "shared") {
      const why = reviewerWorkspaceBlock("shared");
      if (why) throw new Error(why);
    }
    const narrowed = soloName ? (reviewerName ? soloReviewProject(opts.project, soloName, reviewerName) : soloProject(opts.project, soloName)) : opts.project;
    // A run whose slot table no longer fits the configuration is refused before anything is written.
    if (resume?.instances) {
      assertInstancesResumable(narrowed, resume.instances, path.basename(runDir), narrowed.name, opts.instanceCheck ?? instanceContainment(narrowed, runDir, resume.mail_layout).check);
    }
    if (resume?.end_reason === "waiting") RunSession.assertAnswered(runDir, resume.run_id);
    if (opts.followup && resume?.end_reason !== "done") throw new Error("followup needs a finished (done) run");
    if (!task && !resume) throw new Error("runTeam needs a task or a run to resume");
    const invoke = opts.invoker ?? realInvoker;
    const say = opts.log ?? ((s: string) => console.log(s));
    const base = narrowed;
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
      state = { ...resume, max_rounds: roundLimit(resume, cfg.max_rounds), pid: process.pid, ended_at: undefined, end_reason: undefined, failure: undefined, workspace_mode: stateMode, outcome: undefined, outcome_note: undefined, verification: undefined, active: {}, wakes: [...resume.wakes] };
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
      if (opts.followup) {
        state.reopened = [...(resume.reopened ?? []), { at: new Date().toISOString() }];
        state.round_floor = resume.rounds;
        state.max_rounds = roundLimit(state, cfg.max_rounds);
        state.result_branch = undefined;
        state.done_rejections = 0;
        if (state.solo_review) {
          state.solo_review.send_backs = 0;
          state.solo_review.nudges = 0;
          delete state.solo_review.pending_source;
          delete state.solo_review.keep_session;
          delete state.solo_review.consumed_reply;
          delete state.solo_review.record;
          delete state.solo_review.transition;
        }
        state.verify_rejections = undefined;
        state.verify_rejected = undefined;
        // The progress so far stays shown: the follow-up's own steps are added after it.
        state.step_base = resume.steps;
        if (recut && resume.pr_url) {
          // The recorded pull request is the merged branch's: it must not be mistaken for the new segment's.
          state.notes = [...(resume.notes ?? []), `The earlier pull request ${resume.pr_url} belongs to the merged branch; a new one is opened for the follow-up work.`];
          state.pr_url = undefined;
        }
      }
    } else {
      const t = taskMessageBody(task!);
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
        mail_layout: layout,
        workspace_mode: stateMode,
        solo_agent: soloName,
        ...(reviewerName ? { solo_review: { reviewer: reviewerName, send_backs: 0, nudges: 0 } } : {}),
        lead_workspace: concurrent ? true : undefined,
        ...(plan.taskBranch !== undefined
          ? { task_branch: plan.taskBranch, base_ref: plan.baseRef, base_sha: plan.baseSha, origin_url: plan.originUrl, ...(plan.checkoutFrom !== undefined ? { checkout_from: plan.checkoutFrom } : {}) }
          : plan.baseSha !== undefined
            ? { base_ref: plan.baseRef, base_sha: plan.baseSha, ...(plan.originUrl !== undefined ? { origin_url: plan.originUrl } : {}) }
            : {}),
      });
      // Only a checkout run is written as v4 (it must not be started by a binary that does not know its branch); the others stay as they were.
      // A reviewer run is v5, and that assignment stays after the checkout line so a checkout run with a reviewer is not left at 4.
      if (plan.taskBranch !== undefined) state.schema_version = CHECKOUT_SCHEMA_VERSION;
      if (state.solo_review) state.schema_version = SOLO_REVIEW_SCHEMA_VERSION;
      const seed = parseSteps(task!.content, false);
      if (seed.length) state.steps = seed;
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
        // The previous segment has ended. An unread verdict would be picked before the new task.
        if (state.solo_review) markRead(listUnread(project, project.lead).filter((m) => m.meta.type === "reply" && m.meta.verdict).map((m) => m.file));
        const taskFile = path.join(runDir, "task.md");
        // A run without a reviewer keeps the follow-up mail it had before solo review. The wrapper is only for a review.
        const original = state.solo_review && fs.existsSync(taskFile) ? fs.readFileSync(taskFile, "utf8").trim() : "";
        const quoted = original
          ? `<user_task note="the user's original request, verbatim; judge the work against it, not only against the lead's acceptance criteria">\n${original}\n</user_task>\n\n`
          : "";
        deliver(project, {
          from: "user",
          to: project.lead,
          type: "task",
          subject: opts.followup.text.split("\n").find((l) => l.trim())?.slice(0, 80) ?? "Follow-up",
          body: `${quoted}## Goal\n${opts.followup.text.trimEnd()}\n\n## Acceptance criteria\n${followupAcceptance(taskFile)}\n\n## Scope\nThis run's earlier work and files.\n\n## Upstream\nThe previous final report is in \`${path.join(runDir, `done-${n}.md`)}\`; the original task is in \`${taskFile}\`.${handoffLine}\n${state.step_base?.length ? "\n## Progress\nThe earlier checklist stays in the progress; your `## Steps` lists only this follow-up's steps, which are shown after it.\n" : ""}`,
        });
        log("reopen", { n });
      }
    } else {
      const t = taskMessageBody(task!);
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
    this.project = withCapability(project, wsMode, opts.instanceCheck ?? this.containment.check, resume?.instances);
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
    this.project = withCapability(bindRunProject(this.base, this.runDir, this.layout, this.state.instances), this.wsMode, this.instanceCheck, this.state.instances);
  }

  /** What the router needs to hold and place mail for roles with several instances (spec 23.7.1). */
  private routing(): InstanceRouting {
    const { state, log } = this;
    return {
      cap: (role) => instanceCap(this.project, this.wsMode, role, this.instanceCheck, state.instances?.roles[role] ?? []),
      held: (role) => !!state.instances?.roles[role],
      enable: (role) => {
        // Durable before any file of the mail that opens the role's instances exists; a crash after this replays into `pending/`.
        if (state.schema_version !== CHECKOUT_SCHEMA_VERSION) state.schema_version = 3;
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
    const { project, state } = this;
    const rows = Object.values(project.agents)
      .filter((a) => !this.refused.has(a.name))
      .filter((a) => !(state.solo_review?.pending_source && a.name === project.lead))
      .map((a) => ({ a, files: unreadFiles(project, a.name) }))
      .flatMap((r) => (r.files[0] ? [{ a: r.a, first: path.basename(r.files[0]) }] : []));
    rows.sort((x, y) => x.first.localeCompare(y.first));
    return rows.map((r) => r.a);
  }


  private pickBatch(pending: ResolvedAgent[]): ResolvedAgent[] {
    const { project } = this;
    return capBatch(pending, project.lead, this.opts.plan.mode === "worktree" ? "worktree" : "shared", this.cfg.max_awake ?? DEFAULT_MAX_AWAKE);
  }


  /** The run's original task as the user wrote it (`task.md` in the run folder), for the teammates' prompts; undefined when there is none. */
  private userTask(): { text: string; file: string } | undefined {
    const file = path.join(this.runDir, "task.md");
    const got = readFileCapped(file, 64 * 1024);
    return got?.text.trim() ? { text: got.text, file } : undefined;
  }

  private async wake(agent: ResolvedAgent): Promise<WakeOutcome> {
    const { invoke, say, cfg, runDir, project, log, state, claims, attempts, noSessionNoted, opts, cooldowns } = this;
    const queue = listUnread(project, agent.name);
    if (queue.length === 0) return { ok: true };
    // Oldest message per wake-up (the lead takes a run of replies at once); the rest stay unread for later wake-ups.
    const unread = pickMessages(project, agent, queue);
    const claim = claimMessages(runDir, agent.name, unread);
    claims.set(agent.name, claim);
    const workDir = path.join(runDir, "agents", agent.name);
    const spaces = this.leadSpace ? { ...this.batchSpaces, [project.lead]: this.leadSpace } : this.batchSpaces;
    const aproject = Object.keys(spaces).length ? { ...project, workspaces: spaces } : project;
    const coordinate = agent.name === project.lead && !project.solo;
    // The reviewer stays read-only for the whole run. A failure mail must not make the next wake writable.
    const reviewerWake = project.reviewer !== undefined && agent.name === project.reviewer;
    if (reviewerWake) this.bindReviewWake(claim.id);
    const replyDir = reviewerWake && state.solo_review?.record?.wake === claim.id ? reviewWakeDir(project, agent.name, claim.id) : undefined;
    const readOnly = coordinate || reviewerWake || (agent.name !== project.lead && wakeIsReadOnly(unread.map((m) => ({ type: m.meta.type, playbook: m.meta.playbook, read_only: m.meta.read_only }))));
    const base = {
      project: aproject,
      agent,
      workDir,
      workspace: spaces[agent.name],
      systemPrompt: buildSystemPrompt(aproject, agent, replyDir),
      userPrompt: buildUserPrompt(project, agent, queue, unread.length, (state.reopened?.length ?? 0) > 0, this.userTask()),
      timeoutSec: cfg.wake_timeout_sec,
      policy: coordinate ? coordinatePolicy(aproject, agent) : readOnly ? readOnlyPolicy(aproject, agent, replyDir) : undefined,
    };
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
    // A review send-back keeps the implementer's transcript even when `resume` is off.
    const soloAuthor = !!state.solo_review && agent.name === project.lead;
    const keepSession = soloAuthor && state.solo_review?.keep_session === true;
    // A new mail drops every stored transcript. A redo keeps only a session saved for this same mail.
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
        calls++;
        this.syncCooldowns();
        const attempt = ctx.attempt;
        // A backup runs as the same agent on another runtime/model, in a session of its own.
        const runAs = agentForCandidate(agent, c);
        const sessionKey = sessionKeyOf(agent, c);
        const round = ++state.rounds;
        const started = Date.now();
        const att = beginAttempt(runDir, claim.id);
        // Looked up again for every call: a retry sees what the attempt before it just set aside.
        const redo = this.redoContext(agent.name, messageIds, att.id, attempt);
        const retryN = chain ? ctx.candidateAttempt : attempt;
        say(`[round ${roundsLabel(state.rounds, state.max_rounds)}] waking ${agent.name} (${chain ? modelLabel(c) : agent.runtime}${c.tiered ? `, tier ${tier}` : ""})${retryN ? ` — retry ${retryN}` : ""}`);
        // Retry and redo load the session stored before this attempt. A new mail stored nothing (it was dropped above).
        // A solo review send-back passes the stored session even when `resume` is off.
        const sessionId = soloAuthor
          ? keepSession || attempt > 0 || redo.prior.length > 0
            ? state.sessions[sessionKey]
            : undefined
          : agent.resume && (attempt > 0 || redo.prior.length > 0)
            ? state.sessions[sessionKey]
            : undefined;
        const userPrompt = redoUserPrompt(base.userPrompt, { attempt, error: ctx.previous?.error, prior: redo.prior, drafts: redo.drafts, taskMemory: agent.memory.task });
        const handling = unread.map((m) => ({ from: m.meta.from, type: m.meta.type, subject: m.meta.subject, brief: briefOf(m.body), digest: digestOf(m.meta.type, m.body) }));
        // What the panel shows for the message being worked on is uncut; the wake record below keeps the short digest.
        const activeHandling = unread.map((m, i) => ({ ...handling[i]!, digest: digestOf(m.meta.type, m.body, true) }));
        state.active[agent.name] = { round, since: new Date(started).toISOString(), handling: activeHandling };
        this.saveState();
        const result: WakeResult = await invokeWithSandboxChecks(
          invoke,
          {
            ...base,
            agent: runAs,
            signal: opts.signal,
            logDir: attemptLogDir(runDir, att.id),
            userPrompt,
            sessionId,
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
        if (result.ok && result.sessionId && (agent.resume || soloAuthor)) {
          state.sessions[sessionKey] = result.sessionId;
          state.session_mail = { ...state.session_mail, [sessionKey]: tag };
        }
        if (result.ok && keepSession && state.solo_review) delete state.solo_review.keep_session;
        if (result.outputTokens) state.output_tokens += result.outputTokens;
        state.cache_read_tokens += result.cacheReadTokens ?? 0;
        state.cache_write_tokens += result.cacheWriteTokens ?? 0;
        delete state.active[agent.name];
        // With a chain only: which model ran, what it replaced, why it failed.
        const which = chain ? { runtime: c.runtime, model: c.model, fallback_from: c.primary || c.tiered ? undefined : modelLabel(replaced ?? ceiling), kind: result.kind } : {};
        state.wakes.push({
          round,
          agent: agent.name,
          at: new Date().toISOString(),
          duration_ms: Date.now() - started,
          ok: result.ok,
          output_tokens: result.outputTokens,
          cache_read_tokens: result.cacheReadTokens,
          cache_write_tokens: result.cacheWriteTokens,
          handling,
          error: result.error,
          ...which,
          ...(tier ? { tier } : {}),
          ...(readOnly ? { read_only: true as const } : {}),
        });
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
          const parked = parkOutbox(runDir, this.attemptOutbox(agent.name, claim.id), att.id);
          fault("park:before-finish");
          finishAttempt(runDir, att.id, "failed", { error: "cancelled", parked });
          return result;
        }
        // A failed attempt's output is never trusted: park it under the attempt, away from the next attempt's result.
        const parked = parkOutbox(runDir, this.attemptOutbox(agent.name, claim.id), att.id);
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
    if (result?.ok) {
      markOutputReady(runDir, claim.id);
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

  /** Park a completed `done` and ask the reviewer to judge it. The run stays open. */
  private holdDoneForReview(done: NonNullable<RouteResult["done"]>, report: string): void {
    const review = this.state.solo_review;
    if (!review) return;
    const source = sourceIdOf(done.from, done.file);
    const file = path.join(this.runDir, "pending-done.md");
    atomicWrite(file, serializePendingDone({ subject: done.subject, body: done.body, open_pr: done.meta.open_pr === true, report, verification: this.doneVerification }));
    review.pending_source = source;
    this.openReviewRecord(source);
    this.saveState();
    parkDoneFile(done.file);
    this.deliverHeldReview(source, report);
  }

  /**
   * A new record for `source`. The segment's reminder count is kept.
   * Nothing is admitted until `bindReviewWake` stores the claim id.
   */
  private openReviewRecord(source: string): void {
    const review = this.state.solo_review;
    if (!review) return;
    const carried = review.nudges ?? 0;
    review.record = {
      source,
      wake: "",
      owed: carried,
      sent: carried,
      ...(carried > 0 ? { floor: carried } : {}),
      phase: "pending",
      bound: false,
    };
    delete review.transition;
  }

  /** The reviewer wake is claimed. Its reply directory is created here. Only that directory may be admitted. */
  private bindReviewWake(claimId: string): void {
    const review = this.state.solo_review;
    const record = review?.record;
    if (!review?.pending_source || !record || !review.reviewer) return;
    if (record.phase !== "pending" || record.reply || record.source !== review.pending_source) return;
    fs.mkdirSync(reviewWakeDir(this.project, review.reviewer, claimId), { recursive: true });
    record.wake = claimId;
    record.bound = true;
    delete record.prior;
    this.saveState();
  }

  /** Where this attempt's mail is. A bound reviewer wake uses its own directory, so a failed attempt cannot leave a verdict behind. */
  private attemptOutbox(agentName: string, claimId: string): string {
    const review = this.state.solo_review;
    if (review?.reviewer === agentName && review.record?.bound === true && review.record.wake === claimId) return reviewWakeDir(this.project, agentName, claimId);
    return outboxDir(this.project, agentName);
  }

  private reviewAdmission(batch: ResolvedAgent[]): ReviewAdmission {
    const review = this.state.solo_review;
    const reviewer = review?.reviewer;
    const record = review?.record;
    const owningWake = reviewer && batch.some((agent) => agent.name === reviewer) ? this.claims.get(reviewer)?.id : undefined;
    const owningDir = reviewer && record?.bound === true && record.wake ? reviewWakeDir(this.project, reviewer, record.wake) : undefined;
    return {
      dir: owningDir,
      decide: (file) => reviewAdmission(record, path.dirname(file), owningWake, owningDir),
      chose: (reply) => {
        const record = this.state.solo_review?.record;
        if (!record || record.reply) return;
        record.reply = reply.id;
        record.verdict = reply.verdict;
        record.phase = "judged";
        this.saveState();
      },
    };
  }

  /** The `done` is already parked and `pending_source` matches: move it if it is still in the outbox, then send the review task again. */
  private redeliverHeldReview(done: NonNullable<RouteResult["done"]>): void {
    const source = this.state.solo_review?.pending_source;
    if (!source) return;
    const file = path.join(this.runDir, "pending-done.md");
    const pending = parsePendingDone(fs.readFileSync(file, "utf8"), file);
    parkDoneFile(done.file);
    this.deliverHeldReview(source, pending.report);
  }

  private deliverHeldReview(source: string, report: string): void {
    const reviewer = this.state.solo_review?.reviewer;
    if (!reviewer) return;
    const task = this.userTask();
    const quoted = task
      ? `<user_task note="the user's original request, verbatim; judge the work against it, not only against the lead's acceptance criteria">\n${task.text.trimEnd()}\n</user_task>\n\n`
      : "";
    deliverOnce(this.project, this.journal(), `solo-review:${source}`, {
      from: "dispatcher",
      to: reviewer,
      type: "task",
      subject: `Review ${this.project.lead}'s done`,
      body: `${quoted}${report}`,
      read_only: true,
    });
  }

  /** The reminder already counted in `nudges`. The same source key writes it again after a crash. */
  private deliverReviewNudge(source: string, n: number): void {
    const reviewer = this.state.solo_review?.reviewer;
    if (!reviewer) return;
    deliverOnce(this.project, this.journal(), `solo-review-nudge:${source}:${n}`, {
      from: "dispatcher",
      to: reviewer,
      type: "task",
      subject: `Review ${this.project.lead}'s done`,
      body: `Send one reply to ${this.project.lead} with a verdict (\`pass\`, \`changes_requested\` or \`fail\`). A reply without a verdict does not count.`,
      read_only: true,
    });
  }

  /** A `pass` in this segment ends the run with the parked report. The reply body is part of the published report. Archiving waits until after `review:settled`. */
  private finishReviewedDone(replyFile: string | undefined, faulting = true): void {
    const file = path.join(this.runDir, "pending-done.md");
    const pending = parsePendingDone(fs.readFileSync(file, "utf8"), file);
    const reply = replyFile && fs.existsSync(replyFile) ? readMessageNoFollow(replyFile) : undefined;
    const note = "Review verdict: pass.";
    const merged = reply ? `${pending.report.trimEnd()}\n\n${reply.body.trim()}\n` : pending.report;
    const n = (this.state.reopened?.length ?? 0) + 1;
    const report = publishReviewReport(merged, "completed", note);
    atomicWrite(path.join(this.runDir, RESULT_FILE), report);
    atomicWrite(path.join(this.runDir, `done-${n}.md`), report);
    this.doneMessage = { subject: pending.subject, body: pending.body };
    this.doneOutcome = "completed";
    this.doneNote = note;
    this.doneVerification = pending.verification ?? this.doneVerification;
    this.openPrRequested = pending.open_pr;
    const review = this.state.solo_review;
    if (reply && review?.pending_source) this.noteConsumed(reply.meta.id);
    if (review?.record && review.pending_source && review.record.source === review.pending_source) {
      review.record.note = note;
      review.record.phase = "judged";
      if (reply) review.record.reply = reply.meta.id;
      review.record.verdict = "pass";
    } else if (review?.pending_source && !review.record && reply) {
      review.transition = { source: review.pending_source, reply: reply.meta.id, outcome: "completed" };
    }
    this.endReason = "done";
    this.saveState();
    if (faulting) fault("review:settled");
    if (replyFile) markReadIfUnread(replyFile);
  }

  /**
   * Judge a parked done. Returns true when this settle consumed the review
   * (a verdict, a nudge, or the run ending), so nothing later may end it another way.
   * The oldest unconsumed verdict wins. A later reply cannot replace it.
   */
  private judgeHeldReview(batch: ResolvedAgent[], results: WakeOutcome[], delivered: RouteResult["delivered"]): boolean {
    const review = this.state.solo_review;
    if (!review?.pending_source) return false;
    if (review.record) {
      if (review.record.source !== review.pending_source) return false;
      if (review.record.phase === "judged" && review.record.reply && review.record.verdict) return this.applyRecord(review.record, true);
      if (review.record.phase === "pending" && !review.record.reply) return this.countReminder(batch, results);
      return false;
    }
    if (review.transition) return false;
    const winner = this.unconsumedReviewReply();
    const deliveredReply = [...delivered].reverse().find((d) => d.from === review.reviewer && d.verdict);
    const reply = winner
      ? { from: winner.meta.from, to: winner.meta.to, id: winner.meta.id, file: winner.file, type: winner.meta.type, subject: winner.meta.subject, verdict: winner.meta.verdict }
      : deliveredReply;
    if (winner) this.rememberReview(winner, true);
    if (reply?.verdict === "pass") {
      const segmentStart = this.state.reopened?.[this.state.reopened.length - 1]?.at ?? "";
      const recorded = reviewsInSegment(this.state.reviews ?? [], segmentStart).some((r) => r.id === reply.id || (r.id === undefined && r.reviewer === review.reviewer && r.verdict === "pass"));
      if (recorded) {
        this.finishReviewedDone(reply.file);
        return true;
      }
    }
    if (reply?.verdict === "changes_requested") {
      this.noteConsumed(reply.id);
      if ((review.send_backs ?? 0) >= MAX_REVIEW_SEND_BACKS) {
        const body = readMessageNoFollow(reply.file).body;
        this.closeHeldReview(`Review ended on changes_requested after ${review.send_backs} send-backs.`, body, reply.id);
        markReadIfUnread(reply.file);
      } else {
        review.send_backs = (review.send_backs ?? 0) + 1;
        delete review.pending_source;
        review.keep_session = true;
        this.saveState();
      }
      return true;
    }
    if (reply?.verdict === "fail") {
      this.noteConsumed(reply.id);
      this.closeHeldReview("Review verdict: fail.", readMessageNoFollow(reply.file).body, reply.id);
      markReadIfUnread(reply.file);
      return true;
    }
    const idx = batch.findIndex((a) => a.name === review.reviewer);
    if (idx < 0 || results[idx]?.ok !== true) return false;
    if ((review.nudges ?? 0) >= MAX_REVIEW_NUDGES) {
      this.closeHeldReview("The reviewer did not send a reply with a verdict.");
      return true;
    }
    review.nudges = (review.nudges ?? 0) + 1;
    this.saveState();
    fault("review:nudge");
    this.deliverReviewNudge(review.pending_source, review.nudges);
    return true;
  }

  /**
   * Apply a judged wake record. Terminal steps (publish, archive) are safe to repeat.
   * `pending_source` stays until the same save that writes the outcome.
   */
  private applyRecord(record: ReviewWakeRecord, faulting: boolean): boolean {
    const review = this.state.solo_review;
    if (!review?.pending_source || record.source !== review.pending_source) return false;
    if (record.terminal === "no-verdict" || this.legacyJudgedExhaustion(record)) {
      this.closeHeldReview(record.note ?? "The reviewer did not send a reply with a verdict.", undefined, undefined, faulting);
      return true;
    }
    if (!record.verdict || !record.reply) return false;
    const file = this.replyFileById(record.reply);
    if (file) {
      const reply = readMessageNoFollow(file);
      this.rememberReview({ meta: { id: reply.meta.id, from: reply.meta.from, verdict: reply.meta.verdict, subject: reply.meta.subject } });
    }
    if (record.verdict === "pass") {
      this.finishReviewedDone(file, faulting);
      return true;
    }
    if (record.verdict === "changes_requested") {
      if ((review.send_backs ?? 0) >= MAX_REVIEW_SEND_BACKS) {
        const body = file ? readMessageNoFollow(file).body : undefined;
        this.closeHeldReview(`Review ended on changes_requested after ${review.send_backs} send-backs.`, body, record.reply, faulting);
        return true;
      }
      this.noteConsumed(record.reply);
      review.send_backs = (review.send_backs ?? 0) + 1;
      delete review.pending_source;
      review.keep_session = true;
      this.saveState();
      return true;
    }
    const body = file ? readMessageNoFollow(file).body : undefined;
    this.closeHeldReview(record.note ?? "Review verdict: fail.", body, record.reply, faulting);
    return true;
  }

  /**
   * A v5 judged exhaustion saved before `terminal` existed: a note, no reply, no verdict, and the reminder counters already used up.
   * A pending review with no verdict is not this shape; that one still gets its reminder.
   */
  private legacyJudgedExhaustion(record: ReviewWakeRecord): boolean {
    const review = this.state.solo_review;
    if (!review || record.phase !== "judged" || record.reply || record.verdict || record.terminal || !record.note) return false;
    return record.sent >= MAX_REVIEW_NUDGES || (review.nudges ?? 0) >= MAX_REVIEW_NUDGES;
  }

  /** A successful reviewer wake with no verdict owes a reminder. Saved before the claim is committed, so a crash there still sends it. */
  private noteOwedReminder(batch: ResolvedAgent[], results: WakeOutcome[]): void {
    const review = this.state.solo_review;
    if (!review?.record) return;
    const record = review.record;
    if (record.phase !== "pending" || record.reply) return;
    if (!review.pending_source || record.source !== review.pending_source) return;
    const idx = batch.findIndex((a) => a.name === review.reviewer);
    if (idx < 0 || results[idx]?.ok !== true) return;
    if (record.owed !== record.sent) return;
    record.owed = record.sent + 1;
  }

  /** The reviewer woke with no verdict. The owed reminder was recorded before this count. */
  private countReminder(batch: ResolvedAgent[], results: WakeOutcome[]): boolean {
    const review = this.state.solo_review;
    const record = review?.record;
    if (!review?.pending_source || !record) return false;
    const idx = batch.findIndex((a) => a.name === review.reviewer);
    if (idx < 0 || results[idx]?.ok !== true) return false;
    if (record.sent >= MAX_REVIEW_NUDGES) {
      this.closeHeldReview("The reviewer did not send a reply with a verdict.");
      return true;
    }
    const n = record.sent + 1;
    if (record.owed < n) record.owed = n;
    record.sent = n;
    review.nudges = n;
    this.saveState();
    fault("review:nudge");
    this.deliverReviewNudge(review.pending_source, n);
    return true;
  }

  /** End a parked review as partial. `extra` is appended to the stored report (the reply body). `pending_source` stays until the terminal outcome is saved. */
  private closeHeldReview(note: string, extra?: string, replyId?: string, faulting = true): void {
    const file = path.join(this.runDir, "pending-done.md");
    const pending = parsePendingDone(fs.readFileSync(file, "utf8"), file);
    const n = (this.state.reopened?.length ?? 0) + 1;
    const merged = extra ? `${pending.report.trimEnd()}\n\n${extra.trim()}\n` : pending.report;
    const report = publishReviewReport(merged, "partial", note);
    atomicWrite(path.join(this.runDir, RESULT_FILE), report);
    atomicWrite(path.join(this.runDir, `done-${n}.md`), report);
    this.doneMessage = { subject: pending.subject, body: pending.body };
    this.doneOutcome = "partial";
    this.doneNote = note;
    const review = this.state.solo_review;
    if (replyId && review) this.noteConsumed(replyId);
    if (review?.record && review.pending_source && review.record.source === review.pending_source) {
      review.record.note = note;
      review.record.phase = "judged";
      if (replyId) review.record.reply = replyId;
      else review.record.terminal = "no-verdict";
    } else if (review?.pending_source && !review.record) {
      review.transition = { source: review.pending_source, reply: replyId ?? "", outcome: "partial", note };
    }
    this.endReason = "done";
    this.saveState();
    if (faulting) fault("review:settled");
    if (replyId) {
      const replyFile = this.replyFileById(replyId);
      if (replyFile) markReadIfUnread(replyFile);
    }
  }


  /** After a batch (or, on resume, before the first one): revert guarded edits, route mail, detect done / lead failure. */
  private async settle(batch: ResolvedAgent[], results: WakeOutcome[]): Promise<void> {
    const { say, runDir, project, log, state, guard, claims, attempts } = this;
    const violations = guard.check(batch);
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
    const route = routeOutboxes(project, this.routing(), state.solo_review?.record ? this.reviewAdmission(batch) : undefined);
    for (const m of route.delivered) {
      const a = m.verdict ? (project.agents[m.from] ?? project.agents[roleOfName(project.agents, m.from)]) : undefined;
      if (!m.verdict || !a) continue;
      if (state.solo_review && m.from === state.solo_review.reviewer) {
        const winner = state.solo_review.record?.reply;
        if (winner && winner !== m.id) continue;
      }
      this.rememberReview({ meta: { id: m.id, from: a.name, verdict: m.verdict, subject: m.subject } });
    }
    // A done that breaks the completion contract goes back to the lead (a limited number of times).
    let contract: DoneContract | undefined;
    if (route.done && state.solo_review?.pending_source && sourceIdOf(route.done.from, route.done.file) === state.solo_review.pending_source) {
      this.redeliverHeldReview(route.done);
      route.done = undefined;
    }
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
    if (route.done && contract && contract.missing.length === 0 && contract.outcome === "completed" && !state.solo_review) {
      const why = crossRuntimeBlock(project, state, this.opts.plan.mode === "worktree" ? "worktree" : "shared");
      if (why && (state.done_rejections ?? 0) < MAX_DONE_REJECTIONS) {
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
    this.noteOwedReminder(batch, results);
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
    if (route.done) {
      const handoffIdx = sharedIndex(project);
      const nowShared = handoffIdx && this.sharedAtStart !== undefined ? readIndex(handoffIdx) : undefined;
      if (nowShared !== undefined && nowShared === this.sharedAtStart) {
        this.note(
          nowShared.trim()
            ? `shared-not-updated: the lead did not change the handoff notes (${handoffIdx}) in this segment; a follow-up will see them as they are.`
            : `shared-not-updated: the lead did not write handoff notes (${handoffIdx}) in this segment, so a follow-up will start without handoff notes.`,
        );
      }
      this.doneMessage = { subject: route.done.subject, body: route.done.body };
      const resolved = resolveDoneOutcome(must(contract, "completion contract of the done report"), state.done_rejections ?? 0, state.blocked_integrations ?? [], verified?.failure, gateFailure);
      this.doneOutcome = resolved.outcome;
      this.doneNote = resolved.note;
      this.doneVerification = resolved.verification;
      if (verified) {
        const bad = verified.record.commands.find((c) => !commandPassed(c));
        const spec = bad ? project.verify?.commands.find((c) => c.name === bad.name) : undefined;
        this.dispatcherVerification = bad ? { passed: false, text: `FAILED: ${bad.name} (${spec?.run ?? "?"}) ${describeFailure(bad, spec?.timeout_sec)}` } : { passed: true, text: `passed (${verified.record.commands.map((c) => c.name).join(", ")})` };
      }
      const advisory = contract?.warnings.length ? `> [agent-lyceum] Format warning: this report has no ${contract.warnings.join(", ")} section (advisory; the report was accepted).\n\n` : "";
      if (advisory) {
        say(`  done report accepted without ${contract?.warnings.join(", ")} (advisory)`);
        log("done-advisory", { missing: contract?.warnings });
      }
      const report = `# ${route.done.subject}\n\n**Outcome:** ${this.doneOutcome}${this.doneNote ? ` (${this.doneNote})` : ""}\n\n${advisory}${route.done.body.trimEnd()}\n${verified ? `\n${verificationSection(verified.record, must(project.verify, "verify settings"), verified.cwd)}` : ""}`;
      if (state.solo_review && resolved.outcome === "completed") {
        this.holdDoneForReview(route.done, report);
        return;
      }
      this.openPrRequested = route.done.meta.open_pr === true;
      atomicWrite(path.join(runDir, RESULT_FILE), report);
      atomicWrite(path.join(runDir, `done-${(state.reopened?.length ?? 0) + 1}.md`), report);
      this.pendingDoneFile = route.done.file;
      log("done", { subject: route.done.subject });
      this.endReason = "done";
      return;
    }
    if (this.judgeHeldReview(batch, results, route.delivered)) return;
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
        trailers({
          implementers: state.implementers,
          lead: lead ? this.workerRef(lead) : undefined,
          reviews: state.solo_review ? reviewsInSegment(state.reviews ?? [], state.reopened?.[state.reopened.length - 1]?.at ?? "") : state.reviews,
          runId,
        }),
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
    this.reconcileReviewAttempt();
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
    // A reviewer wake that finished before the crash still owes its verdict or its reminder. Settle it before its mail is consumed.
    const reviewerName = this.state.solo_review?.reviewer;
    const readyReview = reviewerName ? rec.ready.filter((c) => c.agent === reviewerName) : [];
    const reviewBatch: ResolvedAgent[] = [];
    const reviewResults: WakeOutcome[] = [];
    for (const c of readyReview) {
      const agent = project.agents[c.agent];
      if (!agent) continue;
      this.claims.set(c.agent, c);
      reviewBatch.push(agent);
      reviewResults.push({ ok: true });
    }
    await this.settle(reviewBatch, reviewResults);
    // Wake-ups that had finished before the crash: their output is routed now, so their input is consumed.
    for (const c of rec.ready) commitClaim(runDir, c.id);
  }


  /**
   * A reviewer attempt can be `output_ready` while its claim is still `claimed`: the attempt is saved first.
   * Promote that claim before recovery abandons it, so the reply in the wake directory is routed.
   * An attempt that is still `started` is unfinished and is left for the normal abandon path.
   */
  private reconcileReviewAttempt(): void {
    const review = this.state.solo_review;
    const record = review?.record;
    if (!review?.reviewer || !record || record.bound !== true || !record.wake) return;
    if (record.phase !== "pending" || record.reply || record.verdict) return;
    let claim: ClaimRecord;
    try {
      claim = loadClaim(this.runDir, record.wake);
    } catch {
      return;
    }
    if (claim.agent !== review.reviewer || claim.status !== "claimed") return;
    const attempts = listAttempts(this.runDir).filter((a) => a.claim_id === claim.id);
    if (attempts.some((a) => a.status === "started")) return;
    if (!attempts.some((a) => a.status === "output_ready")) return;
    markOutputReady(this.runDir, claim.id);
  }

  /** The oldest verdict reply in this segment that has not been consumed. A later reply does not replace it. */
  private unconsumedReviewReply() {
    const review = this.state.solo_review;
    if (!review?.reviewer) return undefined;
    const segmentStart = this.state.reopened?.[this.state.reopened.length - 1]?.at ?? "";
    const readDir = path.join(inboxDir(this.project, this.project.lead), "read");
    const read = fs.existsSync(readDir) ? fs.readdirSync(readDir).filter((n) => n.endsWith(".md")).map((n) => readMessageNoFollow(path.join(readDir, n))) : [];
    const judged = new Set((this.state.reviews ?? []).filter((r) => r.consumed && r.id).map((r) => r.id as string));
    if (review.consumed_reply) judged.add(review.consumed_reply);
    const hits = [...listUnread(this.project, this.project.lead), ...read].filter((m) => m.meta.from === review.reviewer && m.meta.type === "reply" && m.meta.verdict && !judged.has(m.meta.id) && (!segmentStart || m.meta.created >= segmentStart));
    return hits.sort((a, b) => a.file.localeCompare(b.file))[0];
  }

  /** The reply was judged. Later replies in this segment must not elect it again. */
  private noteConsumed(id: string): void {
    if (this.state.solo_review) this.state.solo_review.consumed_reply = id;
    this.state.reviews = (this.state.reviews ?? []).map((r) => (r.id === id ? { ...r, consumed: true } : r));
  }

  /**
   * Record `reply` once. A fresh admission always appends a row.
   * `replay` recognizes a bare legacy row that already records this pass and does not add a second one.
   * An id is never written onto that bare row.
   */
  private rememberReview(reply: { meta: { id: string; from: string; verdict?: "pass" | "changes_requested" | "fail"; subject: string } }, replay = false): void {
    if (!reply.meta.verdict) return;
    const solo = this.state.solo_review !== undefined;
    const rows = this.state.reviews ?? [];
    if (solo && rows.some((r) => r.id === reply.meta.id)) return;
    if (solo && replay && rows.some((r) => !r.id && r.reviewer === reply.meta.from && r.verdict === reply.meta.verdict && r.subject === reply.meta.subject)) return;
    const agent = this.project.agents[reply.meta.from];
    this.state.reviews = [...rows, { reviewer: reply.meta.from, ...(agent && this.workerRef(agent).model ? { model: this.workerRef(agent).model } : {}), verdict: reply.meta.verdict, subject: reply.meta.subject, at: new Date().toISOString(), ...(solo ? { id: reply.meta.id } : {}) }];
  }

  private replyFileById(id: string): string | undefined {
    const root = inboxDir(this.project, this.project.lead);
    for (const dir of [root, path.join(root, "read")]) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".md") || name.startsWith(".")) continue;
        const file = path.join(dir, name);
        try {
          if (readMessageNoFollow(file).meta.id === id) return file;
        } catch {
          /* an unreadable file is not this reply */
        }
      }
    }
    return undefined;
  }

  /**
   * Resume can see a reply that was delivered before `state.reviews` was saved.
   * Judge that mail by its id. A recorded row is not proof the run already finished.
   */
  private adoptHeldVerdict(): void {
    const review = this.state.solo_review;
    if (review?.record) return;
    if (!review?.pending_source || review.transition) return;
    const reply = this.unconsumedReviewReply();
    if (!reply?.meta.verdict) return;
    this.rememberReview(reply, true);
    this.judgeHeldReview([], [], [{ from: reply.meta.from, to: reply.meta.to, id: reply.meta.id, file: reply.file, type: reply.meta.type, subject: reply.meta.subject, verdict: reply.meta.verdict }]);
  }

  /** Replay a transition that was saved before the terminal outcome. Does not clear `pending_source`. */
  private replaySettledReview(): void {
    const review = this.state.solo_review;
    if (review?.record) {
      if (review.record.phase === "judged") this.applyRecord(review.record, false);
      return;
    }
    const settled = review?.transition;
    if (!settled || !review?.pending_source || settled.source !== review.pending_source || this.endReason) return;
    const file = path.join(this.runDir, "pending-done.md");
    if (!fs.existsSync(file)) return;
    const pending = parsePendingDone(fs.readFileSync(file, "utf8"), file);
    const n = (this.state.reopened?.length ?? 0) + 1;
    const report = publishReviewReport(pending.report, settled.outcome, settled.note);
    atomicWrite(path.join(this.runDir, RESULT_FILE), report);
    atomicWrite(path.join(this.runDir, `done-${n}.md`), report);
    this.doneMessage = { subject: pending.subject, body: pending.body };
    this.doneOutcome = settled.outcome;
    this.doneNote = settled.note;
    this.doneVerification = pending.verification ?? this.doneVerification;
    if (settled.outcome === "completed") this.openPrRequested = pending.open_pr;
    this.endReason = "done";
  }

  /** The review task, or the nudge already counted, is still owed. */
  private ensureReviewTask(): void {
    const review = this.state.solo_review;
    const record = review?.record;
    if (record) {
      if (record.phase !== "pending" || record.reply || !review?.pending_source || record.source !== review.pending_source || !review.reviewer) return;
      if (record.owed > record.sent) {
        const n = record.sent + 1;
        if (n > MAX_REVIEW_NUDGES) {
          this.closeHeldReview("The reviewer did not send a reply with a verdict.", undefined, undefined, false);
          return;
        }
        this.deliverReviewNudge(record.source, n);
        record.sent = n;
        review.nudges = n;
        this.saveState();
        return;
      }
      if (record.sent > (record.floor ?? 0)) {
        this.deliverReviewNudge(record.source, record.sent);
        return;
      }
      if (unreadFiles(this.project, review.reviewer).length > 0) return;
      const file = path.join(this.runDir, "pending-done.md");
      if (!fs.existsSync(file)) return;
      this.deliverHeldReview(record.source, parsePendingDone(fs.readFileSync(file, "utf8"), file).report);
      return;
    }
    if (!review?.pending_source || !review.reviewer || review.transition) return;
    if (this.unconsumedReviewReply()) return;
    if (unreadFiles(this.project, review.reviewer).length > 0) return;
    const nudges = review.nudges ?? 0;
    if (nudges > 0) {
      this.deliverReviewNudge(review.pending_source, nudges);
      return;
    }
    const file = path.join(this.runDir, "pending-done.md");
    if (!fs.existsSync(file)) return;
    this.deliverHeldReview(review.pending_source, parsePendingDone(fs.readFileSync(file, "utf8"), file).report);
  }

  async run(): Promise<RunSummary> {
    if (this.resume) await this.recover();
    this.replaySettledReview();
    this.bindNote = this.bindMismatch();
    if (this.bindNote) this.note(this.bindNote);

    const { say, runId, runDir, wsMode, log, state, opts } = this;
    let project = this.project;
    // When the lead was the last one woken and left every mailbox empty without a `done`, remind it once instead of ending silently.
    let leadWasLast = false;
    let nudged = false;
    while (!this.endReason) {
      this.adoptHeldVerdict();
      if (this.endReason) break;
      this.ensureReviewTask();
      if (this.endReason) break;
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
    let { outcome, note: outcomeNote } = endOutcome(endReason, endReason === "done" ? { outcome: this.doneOutcome ?? "partial", note: this.doneNote } : undefined, this.failure);
    const parked = state.solo_review?.pending_source ? path.join(runDir, "pending-done.md") : undefined;
    if (parked && fs.existsSync(parked) && (endReason === "max_rounds" || endReason === "agent_failed" || endReason === "cancelled" || endReason === "idle")) {
      const pending = parsePendingDone(fs.readFileSync(parked, "utf8"), parked);
      outcomeNote = outcomeNote ? `${outcomeNote} review did not finish` : "review did not finish";
      atomicWrite(path.join(runDir, RESULT_FILE), publishReviewReport(pending.report, outcome, outcomeNote));
    }
    state.end_reason = endReason;
    state.outcome = outcome;
    state.outcome_note = outcomeNote;
    state.verification = this.doneVerification;
    state.ended_at = new Date().toISOString();
    if (endReason === "done" && state.solo_review?.record?.phase === "judged" && state.solo_review.pending_source === state.solo_review.record.source) {
      delete state.solo_review.pending_source;
      state.solo_review.record.phase = "settled";
    } else if (endReason === "done" && state.solo_review?.transition && !state.solo_review.record && state.solo_review.pending_source === state.solo_review.transition.source) {
      delete state.solo_review.pending_source;
    }
    const resultBranch = this.finishLead(endReason);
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

interface PendingDoneFile {
  subject: string;
  body: string;
  open_pr: boolean;
  report: string;
  /** `doneContract` verification text, so a resumed pass can put it back on the summary. */
  verification?: string;
}

function serializePendingDone(pending: PendingDoneFile): string {
  const front = YAML.stringify({
    subject: pending.subject,
    body: pending.body,
    open_pr: pending.open_pr,
    ...(pending.verification ? { verification: pending.verification } : {}),
  });
  const report = pending.report.endsWith("\n") ? pending.report : `${pending.report}\n`;
  return `---\n${front}---\n${report}`;
}

function parsePendingDone(text: string, file: string): PendingDoneFile {
  const matched = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!matched) throw new Error(`pending done report is missing its frontmatter (${file})`);
  const data = YAML.parse(matched[1] ?? "") as { subject?: unknown; body?: unknown; open_pr?: unknown; verification?: unknown };
  if (!data || typeof data.subject !== "string" || typeof data.body !== "string") {
    throw new Error(`pending done report is missing subject or body (${file})`);
  }
  return {
    subject: data.subject,
    body: data.body,
    open_pr: data.open_pr === true,
    report: matched[2] ?? "",
    ...(typeof data.verification === "string" ? { verification: data.verification } : {}),
  };
}

/** Replace the parked report's outcome line with the dispatcher's outcome and reason. */
function publishReviewReport(report: string, outcome: string, note?: string): string {
  const line = `**Outcome:** ${outcome}${note ? ` (${note})` : ""}`;
  if (report.includes("**Outcome:**")) return report.replace(/\*\*Outcome:\*\*[^\n]*/, line);
  return report;
}

/** `markRead` of a file that is already in `read/` would nest `read/read`. */
function markReadIfUnread(file: string): void {
  if (path.basename(path.dirname(file)) === "read") return;
  markRead([file]);
}

function parkDoneFile(file: string): void {
  if (!fs.existsSync(file)) return;
  const dest = path.join(path.dirname(file), "parked", path.basename(file));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(file, dest);
}
