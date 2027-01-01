import { runPolicy, taskPolicy } from "./solo-runtime-policy.js";
import { checkVersion, checkWorkspace, ignoredSnapshot, hasReadOnlyAuthority, recordAuthority, runAccess } from "./readonly-run.js";
import { currentPlan } from "./solo-plan.js";
import { revisionProblem, revisionQuestion } from "./revision-workflow.js";
import { askChoice, readChoice, saveChoice, type InstanceChoice } from "./instance-choice.js";
import { captureRunModels } from "./recovery-models.js";
import { randomUUID } from "node:crypto";
import { pauseRequested, requestPause } from "./run-pause.js";
import { replayWarning, mayActExternally, needsReconciliation, recordScope } from "./wake-effects.js";
import { assertRuntimeStopped, pendingInvocationCleanup } from "./adapters/temporary-lifecycle.js";
import { failureSignal, verificationSource, rejectionKey, recoverySource } from "./solo-selection.js";
import { semanticSkills, skillDelivery, recordSkillDelivery } from "./semantic-session.js";
import {openIntent,type IntentSession} from "./intent-session.js";
import { reconcileLocalTimeout } from "./timeout-receipt.js";
import {prefixEvidence} from "./cache-eval.js";
import { assertDoneMail } from "./mailbox.js";
import { evidenceSetup } from "./solo-evidence-stage.js";
import { refuseEvidence } from "./solo-evidence-admission.js";
import { pendingQuota, quotaDue } from "./quota-resume.js";
import { requestId } from "./review-ledger.js";
import { nextDeliveries, pinnedProject, reviewPreflight } from "./solo-delivery.js";
import { saveVerification, checkRecovery, followupEvidence, readRecovery, record, requiredText, startRecovery } from "./recovery.js";
import { currentHead, saveWorkspace, observe, policyDigest, transfer } from "./recovery-wake.js";
import { tidyAgent } from "./memory-tidy.js";
import fs from "node:fs";
import path from "node:path";
import { withScreenshots } from "./screenshots.js";
import { invokeWithSandboxChecks } from "./sandbox-invocation.js";
import { realInvoker, type Invoker, type WakeResult } from "./adapters/index.js";
import { projectForRun, resolveMemoryRetrievalSettings, type ResolvedAgent, type ResolvedProject } from "./config.js";
import { agentForCandidate, candidatesFor, Cooldowns, defaultSleep, deferredAttempts, planAttempts, runWithFallback, type Candidate, type Tried } from "./fallback.js";
import type { DispatcherSettings, VerifySettings } from "./schema.js";
import { dependencyGate, reviewRepairInputs, verificationGap, repairNote, recheckProduct, type MissingProduct } from "./dependency-install.js";
import { dependencyPreflight } from "./dependency-preflight.js";
import { compareWithLastRejection, repeatAction, repeatStopNote, stoppedInSegment, withRepeatLabel } from "./repeat-detect.js";
import { collectRequirements, inputDigest } from "./review-input.js";
import { digestOf as evidenceDigest } from "./review-evidence.js";
import { commandPassed, describeFailure, rejectionMessage, runVerify, verificationSection } from "./verify.js";
import { briefOf, digestOf, doneContract, mergeSteps, parseSteps, type DoneContract } from "./format.js";
import { otherCallPrefixes, proposalForeignPrefixes, ProtectedGuard, runsStartedAfter, type GuardOptions } from "./guard.js";
import { listRunLocks, lockHolderAlive } from "./project-lock.js";
import { addBatch, askersWithAnswers, askReplyPath, checkAnswers, describeCheck, isComplete, markDelivered, parseAskBody, readAskReply, renderAnswers, resolveOptionLetters, writeAskReply } from "./ask-reply.js";
import { deliver, deliverOnce, ensureAgentDirs, ensureProjectDirs, finishDone, listUnread, parseRaw, PENDING_DIR, readMessageNoFollow, rejectDone, routeOutboxes, teamRevisions, unreadFiles, type InstanceRouting, type Message, type RouteResult } from "./mailbox.js";
import { type InstanceContainment, instanceContainment } from "./instance-containment.js";
import { DEFAULT_MAX_INSTANCES, assertInstancesResumable, heldStallKey, instanceCap, ownersOf, parseSlotName, planAssignments, roleOfName, type HeldMsg } from "./instances.js";
import { abandonClaim, attemptLogDir, sourceIdOf, beginAttempt, listAttempts, markTimeoutPending, claimMessages, commitReadyBatch, fault, finishAttempt, loadClaim, markOutputReady, openClaimStatusOf, parkOutbox, previousClaim, recoverRunMail, setClaimReadOnly, RouteJournal, type AttemptRecord, type ClaimRecord } from "./message-store.js";
import { createRunLog } from "./run-log.js";
import { COMMIT_BLOCK_REPLY, mentionsCommitBlock } from "./commit-block.js";
import { endOutcome, resolveDoneOutcome } from "./run-outcome.js";
import { crossRuntimeBlock, SOLO_REVIEW_PENDING, soloGatePrompt } from "./review-gate.js";
import { unboundCommands } from "./task-bind.js";
import { capBatch, DEFAULT_MAX_AWAKE } from "./wake-cap.js";
import { wakeIsReadOnly } from "./playbook.js";
import { coordinatePolicy, ensureReviewerProposalDir, inboxDir, osSandboxAvailable, outboxDir, proposalsDir, readOnlyPolicy, repoDirFor, sandboxCaps, scratchCwd, sharedIndex } from "./policy.js";
import { environmentFactItems, resolveConfiguredProviders } from "./context-resolve.js";
import { taskReferences } from "./task-references.js";
import { contextItemBytes, type ContextItem } from "../packages/lyceum-ctx-tool/src/core/context-select.js";
import { memoryRetrievalIds, memoryRetrievalItems, memoryRetrievalQuery } from "./memory-retrieval-context.js";
import { classify } from "./classify.js";
import type { Plan } from "./plan.js";
import { checkpoint, checkCheckpoint } from "./session-checkpoint.js";
import { sessionBudget } from "./session-budget.js";
import { assignmentFocus, runtimeSkills } from "./runtime-skills.js";
import { roleSkills, skillManifestItem } from "./assemble.js";
import { discoverSkills, gateSkills, resolveSkills } from "./skills.js";
import { readContextCalls, closeIntentCall, type ContextCall, belowTopK, noteVersion, repoInstructionSources, retrievalGaps, skillVersion, wakeSources, wholeSource, type CallSource } from "./context-calls.js";
import { lookupClassifier } from "./context-lookups.js";
import { recordCalls } from "./context-record.js";
import { assembleWake, implementationRoleFilter, PIPELINE_MEMORY_DEFAULTS, skillRoots } from "./assemble-wake.js";
import { knowledgeFor, recordKnowledge } from "./knowledge.js";
import { buildManifest, sha256Of, type ContextManifest, sealManifest, writeManifest, type BuiltManifest } from "./context-manifest.js";
import { stageLogger } from "./stage-log.js";
import { memoryRetrievalRoots, retrieveMemory, splitTopK, withNearMisses, type MemoryRetrievalResult, type MemoryRoot } from "./memory-retrieval.js";
import { isInside } from "./paths.js";
import { EXECUTION_BOUNDARY, buildSystemPromptParts, buildUserPromptWithSelection, personaSource, pickMessages, readPersona } from "./prompt.js";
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
  wakeContextItemRef,
  wakeMetricsAddMs,
  wakeMetricsDurationMs,
  wakeMetricsNow,
} from "./wake-metrics.js";
import { buildWakeSkipRow, earlierState, emitWakeSkipBestEffort, reasonFromEarlier } from "./wake-skip.js";
import type { RunOutcome } from "./schema.js";
import { isCommitId, isVerdict, trailers, withTrailers, type WorkerRef } from "./attribution.js";
import { PendingRuntimeScratch, agentGit, assertApprovedWorkspace, planWorkspace, assertWorktreeRunnable, isGitRepo, beginCheckoutRun, checkoutHeadProblem, collectAgentChanges, commitWorkspace, dirtyPaths, existingAgentWorkspace, finishCheckoutBranch, finishLeadBranch, git, integrateAgentChanges, prepareAgentWorkspace, recutLeadWorkspace, refusedIntegration, remoteBaseNote, borrowedEdits, restoreWorkspaceEdits, rollbackCheckoutStart, snapshotBase, snapshotCheckout, snapshotCommit, snapshotHead, toplevel, workspaceDirty, workspaceStatusPaths, workingTreeHash, PINNED_CONFIG, type AgentWorkspace, type ChangeSet, type IntegrationResult, type ResultBranch, type WorkspacePlan, type WorkspaceMode } from "./worktree.js";
import { bindRunProject, CHECKOUT_SCHEMA_VERSION, newRunId, newRunState, roundsLabel, saveRunState, type EndReason, type InstanceTable, type RunFailure, type RunState, type SentTopic, type VerifyRecord, type TriedModel } from "./run-store.js";
import { newRoundOverride, roundLimit, type MaxRoundsRequest } from "./round-limit.js";
import { CONTINUED_NOTICE, contextFull, continuesSessions, freshWakeLimit, handoffPrompt, mayBeSessionFault, mergeShown, planSession, shownExcerpt, shownFile, wokenDispatches, type SessionPlan, type ShownSource, type WakeException } from "./session-continuity.js";
import { normalizeUsage, staleBaselines } from "./usage-normalize.js";
import { assertResumeRoster, selectSoloAgent, soloProject } from "./solo.js";
import { followupMessageBody, hasNoDiff, taskDirectives, TASK_FILE_MAX, TASK_INLINE_MAX, TASK_POINTER_PREFIX, taskMessageBody, type PreparedTask } from "./task.js";
import { beginWorkflow, checkStageVerification, stageEvidence, workflowFinal, workflowPrompt, workflowReadOnly, workflowStage } from "./solo-workflow.js";
import { must } from "./assert.js";
import { buildEvalSnapshot, recordOverridesInSnapshot, writeEvalSnapshot } from "./eval-snapshot.js";
import { availableTiers, modelForTier, wakeTier } from "./tiers.js";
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
  // The same ids the context selector uses, so a repeated `scope:file` stays two entries in the included/excluded accounting.
  const ids = memoryRetrievalIds(result);
  const metric: Exclude<WakeMemoryRetrievalMetric, { error: "exception" }> = {
    durationMs: Math.round(result.durationMs),
    candidates: result.candidates,
    retrieved: result.entries.map((e, n) => ({
      id: ids[n]!,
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
const sessionKeyOf = (agent: ResolvedAgent, c: Candidate): string => (c.primary && (agent.instance?.k ?? 1) === 1 ? agent.name : `${agent.name}@${c.key}`);

/** Backups and configurable extra slots use `name@runtime/model` to isolate retries across model changes. */
const ownsSessionKey = (agent: string, key: string): boolean => key === agent || key.startsWith(`${agent}@`);

/** Stable identity of the mail this wake is handling, so a saved session can be matched to that mail only. */
const mailTag = (ids: string[]): string => [...ids].sort().join("\n");

export function resetReviewOnResume(state: RunState, followup: boolean): void {
  // A follow-up or a resumed fix can produce a new head. The earlier review cannot cover it.
  if (followup || (state.review === "skipped" && state.review_reason === "fix-failed")) {
    state.review = undefined;
    delete state.skill_issue;
    delete state.selection_block;
    delete state.skill_delivery_issues;
    delete state.review_reason;
    delete state.runtime_skip;
    delete state.review_rounds;
    state.needs_human_review = undefined;
  }
}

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
type WakeOutcome = { quotaDueAt?: number; ok: boolean; cancelled?: boolean; error?: string; attempts?: number; tried?: TriedModel[] };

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
  /** Internal v6 gate. Public callers must not opt in before delivery enforcement. */
  evidenceLease?: import("./project-lock.js").ProjectLease;
  isolated?: boolean;
  project: ResolvedProject;
  /** Name for a new run: already decided and not used by another run of the project. */
  name?: string;
  /** Run only this member of the project, alone (`run --agent`). A resumed run uses the one recorded in its state. */
  soloAgent?: string;
  /** Override a new run’s Solo default with the full team. */
  team?: boolean;
  /** Mark a new run as a commit tidy (`run --tidy`). */
  tidy?: boolean;
  /** The task for a new run; omit when resuming. */
  task?: PreparedTask;
  /** Continue this earlier run (same run dir, sessions and counters) instead of starting a new one. */
  resume?: RunState;
  localReceipt?: string;
  selectionEvidence?: string;
  /** Where the run's agents work, decided by `planWorkspace` before the run's lock was taken; the session never recomputes it. */
  plan: WorkspacePlan;
  /**
   * A new checkout run (`plan.taskBranch`) that has not cut its branch yet. The state is saved first (without `task_sent`), then the
   * project checkout is switched to the task branch, then the task is delivered; a failure in between is taken back. The caller holds the run lock.
   */
  startCheckout?: boolean;
  /** Reopen a done run: this text becomes a new task for the lead. Only with `resume` of a run that ended `done`. */
  followup?: { text: string };
  reviewFix?: boolean;
  /** With `resume`: a person approved this many dispatches past `agent`'s wake limit. */
  allowWakes?: Omit<WakeException, "at">;
  /** `--max-rounds`: the round limit for this run only, in place of `dispatcher.max_rounds`. */
  maxRounds?: MaxRoundsRequest;
  runDir: string;
  /** Injected runtimes must enforce the supplied capabilities. Only assert
   * noExternalEffects after positively verifying that no external action ran. */
  invoker?: Invoker;
  /** Runs git and gh for the pull request. Tests pass a fake; the default is the real thing. */
  pr?: CommandRunner;
  /** Called once the run's state is saved and its task delivered, before the first wake-up. Must not throw. */
  onStarted?: () => void;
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


export class RunSession {
  private readonly opts: RunOptions;
  private readonly evidence?: ReturnType<typeof evidenceSetup>;
  private soloPlan?: Plan;
  private checkpointRoutedSteps?: () => Promise<void>;
  private readonly unresolvedEffects = new Map<string, { claim: ClaimRecord; timeout: boolean }>();
  private classificationChecked = false;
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
  private overLimit?: string;
  private implements?: (role: string) => boolean;
  private readonly noMoreInstances = new Set<string>();
  private readonly heldLogged = new Set<string>();
  private readonly ignoredNoted = new Set<string>();
  private instanceChoice?: InstanceChoice;
  /** Held mail the assigner left in `pending/` this round (read by the stall check). */
  private waiting: WaitingMail[] = [];
  private readonly wsMode: WorkspaceMode;
  /** D-17: the paths an instance would get against the shared memory of its role (writes nothing). */
  private readonly containment: InstanceContainment;
  private readonly instanceCheck: (role: string, k: number) => string | undefined;
  private readonly log: ReturnType<typeof createRunLog>;
  private readonly guard: ProtectedGuard;
  // RunState preserves extension fields. Keep artifact failures outside verify
  // so neither repeat detection nor rejection budgets see them.
  private readonly state: RunState & {
    dependency_checks?: { run: string; done: string; gap: MissingProduct; record: VerifyRecord }[];
    pending_repair?: number;
  };
  private endReason: EndReason | undefined;
  private doneMessage: RunSummary["doneMessage"];
  /** The lead's done file; it leaves the outbox only after the result and end state are stored. */
  private pendingDoneFile: string | undefined;
  private doneOutcome: RunOutcome | undefined;
  private doneNote: string | undefined;
  private quotaDueAt?: number;
  private failure: RunFailure | undefined;
  /** Models cooling down after a rate limit or quota error; one table for the run, shared by parallel wake-ups. */
  private readonly cooldowns: Cooldowns;
  private doneVerification: string | undefined;
  /** What the dispatcher's own verification of the accepted done came to (spec 27); set only when it ran. */
  private dispatcherVerification: { passed: boolean; text: string } | undefined;
  /** The accepted `done` carried `open_pr: true` (only the lead can send `done`). */
  private readonly intentCalls = new Map<string,ContextCall>();
  private readonly intent?: IntentSession;
  private readonly supplement?: ReturnType<typeof recoverySource>;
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
    if (resume) {
      assertRuntimeStopped(bindRunProject(opts.project, runDir, resume.mail_layout, resume.instances));
      if (pauseRequested(runDir, resume)) throw Error("Run has a pending user pause request. Resume refused.");
    }
    if (task && !opts.evidenceLease) refuseEvidence(task.content);
    if (opts.followup) refuseEvidence(opts.followup.text);
    if (resume && (Object.hasOwn(resume, "verify_done") || resume.schema_version === 6 || opts.evidenceLease) &&
        !(resume.schema_version === 6 && resume.verify_done && opts.evidenceLease)) throw new Error("Cannot resume with verify_done");
    if (resume && !opts.evidenceLease) {
      const file = path.join(runDir, "task.md");
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      // Legacy mail can use its preview. Evidence runs always have a workflow.
      const previewOnly = entry?.isSymbolicLink() && !resume.workflow && !opts.followup;
      if (entry && !previewOnly) {
        const original = readRegularFileCappedNoFollow(file, TASK_FILE_MAX);
        if (!original.ok || original.truncated) throw Error("Cannot check verify_done in " + file);
        refuseEvidence(original.buf.toString("utf8"));
      }
    }
    if (resume) {
      assertResumeRoster(opts.project, resume);
      opts = { ...opts, project: projectForRun(opts.project, resume) };
    }
    const approval = opts.project.verify?.approval;
    if (approval || resume?.local_approval) {
      const expected = planWorkspace(opts.project, resume);
      const plan = opts.plan;
      if (plan.baseSha !== expected.baseSha || plan.baseRef !== expected.baseRef || plan.mode !== "worktree" ||
          !plan.leadWorktree || plan.taskBranch || plan.originUrl || opts.startCheckout) throw new Error("Unapproved local workspace plan");
    }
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
    const soloName = resume ? resume.solo_agent : selectSoloAgent(opts.project, opts.soloAgent, opts.team);
    const base = soloName ? soloProject(resume ? pinnedProject(opts.project, resume) : opts.project, soloName) : opts.project;
    const requestedWorkflow = task ? beginWorkflow(task.content) : opts.followup && !opts.reviewFix ? beginWorkflow(opts.followup.text) : undefined;
    const workflow = requestedWorkflow ?? resume?.workflow;
    if (workflow) {
      if (!soloName || !base.pipeline.enabled || reviewTarget || opts.tidy || resume?.tidy) throw new Error("workflow requires an enabled solo pipeline run");
      if (workflow.name !== "investigate" && (!base.pipeline.reviewer || !base.verify?.commands.length)) throw new Error("workflow requires an independent reviewer and configured verify.commands");
      if (!opts.invoker && (!osSandboxAvailable() || base.agents[soloName]?.runtime === "cursor")) throw new Error("workflow requires an OS-enforced read-only runtime");
    }
    if (opts.evidenceLease) {
      if (!workflow || (resume && (workflow.name !== resume.workflow?.name || resume.verify_done?.epoch !== (resume.reopened?.length ?? 0) + 1)))
        throw Error("Invalid verify_done workflow or epoch");
      this.evidence = evidenceSetup(base, runDir, opts.evidenceLease, currentHead(base), resume?.verify_done, opts.followup?.text, task?.content, resume?.workspace_mode === "checkout", resume?.base_sha ?? opts.plan.baseSha, resume?.verify);
    }
    if (resume) reviewPreflight(base, runDir, { ...resume, workflow }, opts.reviewFix ? undefined : opts.followup?.text, say);
    if (resume?.recovery) checkRecovery(runDir, resume, policyDigest(base, base.lead));
    const cfg = base.dispatcher;
    // Checked before anything is written.
    const roundOverride = opts.maxRounds && newRoundOverride(opts.maxRounds, resume ?? { rounds: 0 }, { projectMax: cfg.max_rounds, followup: !!opts.followup });
    const runId = path.basename(runDir);
    const layout = resume ? resume.mail_layout : "run";
    if (resume?.instance_question) {
      if (resume.end_reason !== "waiting" || opts.signal?.aborted) throw new Error("Instance setup interrupted");
      this.instanceChoice = saveChoice(base, runDir, resume.instance_question);
    } else if (!resume?.tidy && resume?.instances && Object.values(resume.instances.roles).some(slots => slots.length > 1)) {
      this.instanceChoice = readChoice(base);
    }
    // Each run gets its own memory directory per agent and (new runs) its own mailboxes.
    const project = bindRunProject(base, runDir, layout, resume?.instances, this.instanceChoice);
    this.intent = openIntent(project, resume?.reopened?.length ?? 0, task?.content, opts.followup?.text, opts.reviewFix);
    if (opts.selectionEvidence !== undefined) {
      if (!this.intent || !resume?.solo_agent || !resume.skill_issue || resume.end_reason !== "paused" || opts.followup)
        throw Error("Selection evidence requires a paused structured Solo selection.");
      this.supplement = recoverySource(opts.selectionEvidence, runId, this.intent.root.intent.contract.revision);
    }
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
    if (resume && pendingInvocationCleanup(project)) {
      say("  Temporary cleanup pending: release by all users is unconfirmed. Files retained.");
    }
    // A resume without confirmation must not create a second closing commit
    // or overwrite the failed attempt count before the receipt can be checked.
    if (resume?.recovery && resume.solo_agent && !opts.localReceipt) {
      const pending = listAttempts(runDir).find(a => a.timeout_pending);
      if (pending) {
        const claim = loadClaim(runDir, pending.claim_id);
        if (claim.status === "abandoned" && listUnread(project, project.lead).some(m => claim.message_ids.includes(m.meta.id))) {
          if (!resume.result_branch) {
            throw Error("No saved timeout result. Inspect the retained workspace and reconcile external effects before a new authorized run.");
          }
          throw Error(replayWarning(pending.id, true) + " After independent local-only confirmation, resume with --local-receipt.");
        }
      }
    }
    if (concurrent && resume) {
      leadSpace = existingAgentWorkspace(project, runId, project.lead);
      if (!leadSpace) throw new Error(`Run ${runId} has no worktree for ${project.lead} (was it cleared?), so it cannot be resumed.`);
      // Recutting a merged branch replaces base-0 and the worktree pinned by local approval.
      if (opts.followup && !approval) {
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
    if (approval) assertApprovedWorkspace(project, runDir, leadSpace);
    if (!resume && plan.mode === "worktree" && concurrent && plan.reason) say(`  ${project.lead} works in its own git worktree (${plan.reason})`);

    if (opts.localReceipt !== undefined) {
      if (!resume || !leadSpace || opts.followup || opts.allowWakes || opts.maxRounds) throw new Error("Invalid local recovery options.");
      reconcileLocalTimeout(opts.localReceipt, resume, project, runDir, leadSpace.dir);
      log("local_timeout_reconciled", { receipt: opts.localReceipt });
    }
    let state: RunState;
    if (resume) {
      const ticket = pendingQuota(resume);
      state = { ...resume, instance_question: undefined, ...(ticket ? { quota_resume: { ...ticket, status: "consumed" } } : {}), pid: process.pid, ended_at: undefined, end_reason: undefined, failure: undefined, workspace_mode: stateMode, outcome: undefined, outcome_note: undefined, verification: undefined, active: {}, wakes: [...resume.wakes], usage_baselines: staleBaselines(resume.usage_baselines, resume.usage_wakes, resume.wakes.length, Object.keys(resume.active ?? {})) };
      if (ticket) log("quota_wait_end", { reason: "resume" });
      if (opts.allowWakes) {
        const exception = { ...opts.allowWakes, at: new Date().toISOString() };
        state.wake_exceptions = [...(resume.wake_exceptions ?? []), exception];
        state.notes = [...(resume.notes ?? []), `Approved ${exception.extra} wake-up(s) past ${exception.agent}'s limit: ${exception.reason}`];
        log("wake_exception", { ...exception });
      }
      // A wake that was running when the process died never finished; keep it in the history as interrupted.
      for (const [agent, a] of Object.entries(resume.active ?? {})) {
        state.wakes.push({
          round: a.round,
          agent,
          at: new Date().toISOString(),
          duration_ms: Date.now() - Date.parse(a.since),
          ok: false,
          handling: a.handling,
          ...(a.runtime ? { runtime: a.runtime } : {}),
          ...(a.read_only === true ? { read_only: true as const } : {}),
          error: "interrupted",
        });
      }
      if (state.usage_baselines) state.usage_wakes = state.wakes.length; // only a run holding a baseline carries it
      if (soloName && base.crossRuntimeSetting) state.solo_project_cross = true;
      if (soloName && runPolicy(base, state, runDir, opts.reviewFix ? undefined : opts.followup?.text).task) state.solo_task_cross = true;
      resetReviewOnResume(state, !!opts.followup);
      if (opts.followup) {
        if (workflow) {
          state.schema_version = 5;
          const accepted = opts.reviewFix ? workflow.accepted.filter(e => ["reproduction", "requirements", "design", "baseline"].includes(e.stage)) : [];
          state.workflow = { name: workflow.name, accepted };
        }
        if (!opts.reviewFix && resume.deliveries) state.deliveries = nextDeliveries(resume, opts.followup.text);
        state.reopened = [...(resume.reopened ?? []), { at: new Date().toISOString(), review_fix: !!opts.reviewFix }];
        // A user can keep the run but explicitly discard its prior task. Invalidate every instance, including idle ones.
        if (!opts.reviewFix && /^(?:discard the previous work[.!]?\s*|unrelated task\s*[:：]|改做(?:另一個|一個)?(?:不相關|無關)的?任務|忽略(?:先前|之前|上一個)的?任務)/iu.test(opts.followup.text.trimStart()))
          state.task_epoch = (resume.task_epoch ?? 0) + 1;
        const references = taskReferences(opts.followup.text);
        state.followup_references = references.length ? references : undefined;
        // Automatic fixes still belong to the current request and share its budget.
        if (!opts.reviewFix) state.round_floor = resume.rounds;
        state.result_branch = undefined;
        state.done_rejections = 0;
        state.commit_block = undefined;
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
        max_rounds: cfg.max_rounds, // the limit in force is set below
        pid: process.pid,
        task_summary: t.subject,
        ...(reviewTarget ? { review_target: reviewTarget } : {}),
        mail_layout: layout,
        workspace_mode: stateMode,
        ...(opts.isolated ? { isolated: true } : {}),
        solo_agent: soloName,
        lead_workspace: concurrent ? true : undefined,
        ...(approval ? { local_approval: approval.digest } : {}),
        ...(plan.taskBranch !== undefined
          ? { task_branch: plan.taskBranch, base_ref: plan.baseRef, base_sha: plan.baseSha, origin_url: plan.originUrl, ...(plan.checkoutFrom !== undefined ? { checkout_from: plan.checkoutFrom } : {}) }
          : plan.baseSha !== undefined
            ? { base_ref: plan.baseRef, base_sha: plan.baseSha, ...(plan.originUrl !== undefined ? { origin_url: plan.originUrl } : {}) }
            : {}),
      });
      // Only a checkout run is written as v4 (it must not be started by a binary that does not know its branch); the others stay as they were.
      if (plan.taskBranch !== undefined) state.schema_version = CHECKOUT_SCHEMA_VERSION;
      if (workflow) {
        state.workflow = workflow;
        state.schema_version = 5;
      }
      if (soloName) {
        state.deliveries = [requestId(task!.content)];
        if (base.crossRuntimeSetting) state.solo_project_cross = true;
        if (taskPolicy(task!.content) === "required") state.solo_task_cross = true;
        const { runtime, model, effort } = base.agents[soloName]!;
        if (runtime && project.pipeline.enabled && project.pipeline.reviewer) state.solo_pin = { runtime, model, effort };
      }
      if ((workflow && workflow.name !== "investigate") || state.solo_task_cross || (state.solo_project_cross && base.verify?.commands.length)) reviewPreflight(base, runDir, state, undefined, say);
      if (soloName && project.pipeline.enabled) state.recovery = startRecovery(runDir, policyDigest(base, soloName), captureRunModels(base, soloName));
      const seed = parseSteps(task!.content, false);
      if (seed.length) state.steps = seed;
      // What the team ran with, kept for eval only (never given to an agent). A failure here must not stop the run.
      try {
        writeEvalSnapshot(runDir, { ...buildEvalSnapshot(project), ...(roundOverride ? { max_rounds_overrides: [roundOverride] } : {}) });
      } catch (e) {
        state.notes = [...(state.notes ?? []), `Could not write the eval snapshot: ${e instanceof Error ? e.message : String(e)}`];
      }
    }
    if (roundOverride) {
      state.max_rounds_overrides = [...(resume?.max_rounds_overrides ?? []), roundOverride];
      log("max_rounds_override", { ...roundOverride });
    }
    if (this.intent && !opts.reviewFix && (!resume || opts.followup)) {
      const document = opts.followup?.text ?? task!.content;
      recordAuthority(state, document);
      if (followupReviewTarget || reviewTarget) {
        const url = parseRaw(document).data.review_url;
        state.review_url = typeof url === "string" ? url : undefined;
        state.review_version = undefined;
      }
    }
    state.max_rounds = roundLimit(state, cfg.max_rounds);
    if (this.evidence) {
      state.schema_version = 6;
      state.verify_done = this.evidence.marker;
    }
    // A failed selection left its input unread. Resume will select again.
    if (resume?.end_reason === "paused") {
      const pending = Object.values(state.skill_delivery_issues ?? {})[0];
      if (pending) state.skill_issue = pending;
      else delete state.skill_issue;
    }
    state.pause_epoch = randomUUID().replaceAll("-", "");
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
        fs.writeFileSync(path.join(runDir, "followups", `${n}.md`), this.evidence ? opts.followup.text : `${opts.followup.text.trimEnd()}\n`);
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
          body: followupMessageBody({
            text: opts.followup.text,
            acceptance: followupAcceptance(path.join(runDir, "task.md")),
            taskFile: path.join(runDir, "task.md"),
            reportFile: path.join(runDir, `done-${n}.md`),
            handoffLine,
            hasSteps: Boolean(state.step_base?.length),
          }),
        });
        if (state.recovery) followupEvidence(runDir, n, state.rounds, !!opts.reviewFix);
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
    if (resume && roundOverride) {
      try {
        recordOverridesInSnapshot(runDir, state.max_rounds_overrides ?? []);
      } catch (e) {
        state.notes = [...(state.notes ?? []), `Could not add the round limit override to the eval snapshot: ${e instanceof Error ? e.message : String(e)}`];
        saveState();
      }
    }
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
    if (this.intent && resume?.workflow?.accepted.length) {
      const { rows, unreadable } = readContextCalls(runDir);
      for (const accepted of unreadable ? [] : resume.workflow.accepted) {
        const pin = readRegularFileCappedNoFollow(this.stagePin(accepted.source), 128, { singleLink: true });
        if (!pin.ok || pin.truncated) continue;
        const matches = rows.filter(row => this.stageProof(accepted, row) === pin.buf.toString());
        if (matches.length === 1 && matches[0]!.skill_tasks?.some(t => !t.closed)) {
          try { closeIntentCall(runDir, matches[0]!); }
          catch { log("context-call-unrecorded", { call: matches[0]!.call, error: "missing phase receipt" }); }
        }
      }
    }
    this.cooldowns = Cooldowns.from(state.cooldowns);
    // Only a segment that starts here has a baseline: a fresh run or a follow-up reopen. A plain resume continues one begun by an earlier process.
    this.sharedAtStart = !resume || opts.followup ? readIndex(sharedIndex(project)) : undefined;
    opts.onStarted?.();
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
    const markWorkflowViolation = (reason: string) => {
      if (!this.state.workflow) return;
      this.state.workflow.readOnlyViolation = reason;
      this.saveState();
      log("workflow-read-only-violation", { reason });
    };
    const sandboxOff = agent.runtime === "cursor" || ((agent.runtime === "claude-code" || agent.runtime === "codex") && !osSandboxAvailable());
    if (sandboxOff) log("read-only-unenforced", { agent: agent.name, runtime: agent.runtime });
    const snap = this.roSnaps.get(agent.name) ?? (claim.head ? { head: claim.head, dirty: claim.dirty ?? [] } : undefined);
    this.roSnaps.delete(agent.name);
    // Recovery can find new edits after the wake was saved. Never upgrade
    // missing evidence or erase an earlier violation when restoring the tree.
    if (hasReadOnlyAuthority(this.state)) {
      const wake = [...this.state.wakes].reverse().find(w => w.agent === agent.name);
      if (wake?.workspace_check === "clean") {
        const check = checkWorkspace(args => ws ? agentGit(ws, args) : git(project.dir, args), snap?.head,
          ws ? undefined : this.state.ignored_baseline);
        if (check !== "clean") {
          wake.workspace_check = check;
          this.saveState();
        }
      }
    }
    if (!snap) return;
    if (!ws) {
      let drift: { headMoved: boolean; paths: string[] };
      try {
        drift = borrowedEdits(project.dir, snap);
      } catch (e) {
        const message = (e as Error).message.split("\n")[0] ?? (e as Error).message;
        markWorkflowViolation("Could not compare read-only checkout");
        this.note(`Could not compare ${agent.name}'s checkout with the start of the wake: ${message}. The project folder was left as it is.`);
        return;
      }
      if (!drift.headMoved && !drift.paths.length) return;
      markWorkflowViolation("Read-only wake changed a borrowed checkout");
      log("read-only-left", { agent: agent.name, files: drift.paths, headMoved: drift.headMoved });
      const moved = drift.headMoved ? " HEAD moved." : "";
      const listed = drift.paths.length ? ` Paths: ${drift.paths.join(", ")}.` : "";
      this.note(`${agent.name}'s wake has no worktree of its own. Changes in the project folder were left as they are, because this run cannot tell your edits from the agent's.${moved}${listed}`);
      return;
    }
    let restored: string[] = [];
    try {
      if (this.state.workflow && agentGit(ws, ["rev-parse", "HEAD"]) !== snap.head) markWorkflowViolation("Read-only wake moved HEAD");
      restored = restoreWorkspaceEdits(ws, snap);
    } catch (e) {
      const message = (e as Error).message.split("\n")[0] ?? (e as Error).message;
      if (agent.name === project.lead) this.note(`Could not put ${agent.name}'s checkout back: ${message}`);
      else this.refuseMember(agent, message);
      markWorkflowViolation("Could not restore read-only checkout");
      return;
    }
    if (!restored.length) return;
    markWorkflowViolation("Read-only wake changed repository files");
    log("read-only-restored", { agent: agent.name, files: restored, sandbox: sandboxOff ? "off" : "on" });
    const leadWake = agent.name === project.lead && !project.solo;
    deliverOnce(project, this.journal(), "read-only:" + claim.id, {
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
    this.project = withCapability(tidyRunProject(bindRunProject(this.base, this.runDir, this.layout, this.state.instances, this.instanceChoice), this.state.tidy === true), this.wsMode, this.instanceCheck, this.state.instances);
  }

  /** What the router needs to hold and place mail for roles with several instances (spec 23.7.1). */
  private routing(): InstanceRouting {
    const { state, log } = this;
    return {
      cap: (role) => instanceCap(this.project, this.wsMode, role, this.instanceCheck, state.instances?.roles[role] ?? []),
      held: (role) => !!state.instances?.roles[role],
      enable: (role) => {
        // Durable before any file of the mail that opens the role's instances exists; a crash after this replays into `pending/`.
        if (state.schema_version < CHECKOUT_SCHEMA_VERSION) state.schema_version = 3;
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

  private ensureInstanceChoice(): boolean {
    if (this.state.tidy || this.instanceChoice) return true;
    this.instanceChoice = readChoice(this.base);
    if (this.instanceChoice) {
      this.rebind();
      return true;
    }
    this.state.instance_question = askChoice(this.runDir, this.state.rounds);
    this.log("ask", { questions: readAskReply(this.runDir)?.questions.filter(q => !q.delivered).map(q => q.id) });
    this.say(`  waiting for subsequent instance settings: ${askReplyPath(this.runDir)}`);
    this.endReason = "waiting";
    return false;
  }

  /** The one round of placing held mail, at the top of the loop (spec 23.7.2). Leaves what it could not place in `this.waiting`. */
  private assignHeld(): void {
    this.waiting = [];
    for (const role of Object.keys(this.state.instances?.roles ?? {}).sort()) {
      this.assignRole(role);
      if (this.endReason) return;
    }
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
    if (plan.assign.some(a => a.open) && !this.ensureInstanceChoice()) return;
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
    if (runAccess(state) === "read_only") return undefined;
    if (!project.solo) return crossRuntimeBlock(project, state, mode);
    // The solo pipeline reviews the delivery itself once the run has ended, so the run does not wait for a review.
    if (project.pipeline.enabled) return undefined;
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
    if (changed && (project.verify?.require_solo_review || state.solo_task_cross || state.solo_project_cross)) return SOLO_REVIEW_PENDING;
    return crossRuntimeBlock(project, {
      ...state,
      implementers: changed ? [{ agent: project.lead, at: new Date().toISOString() }] : [],
    }, mode);
  }

  /** The original task copied into the run folder. */
  private userTask(): { text: string; file: string } | undefined {
    const file = path.join(this.runDir, "task.md");
    const got = readRegularFileCappedNoFollow(file, 64 * 1024);
    const text = got.ok ? got.buf.toString("utf8") : undefined;
    return text?.trim() ? { text, file } : undefined;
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
    // Preserve unread input when a crash left no trustworthy completion receipt.
    for (const [attempt, { claim: pending, timeout }] of this.unresolvedEffects) {
      if (pending.agent !== agent.name || !unread.some(m => pending.message_ids.includes(m.meta.id))) continue;
      const error = replayWarning(attempt, timeout);
      log("recovery_blocked", { agent: agent.name, attempt, reason: timeout ? "timeout_unconfirmed" : "external_unconfirmed" });
      return { ok: false, error, attempts: listAttempts(runDir).filter(a => a.claim_id === pending.id).length };
    }
    const claim = claimMessages(runDir, agent.name, unread);
    claims.set(agent.name, claim);
    const workDir = path.join(runDir, "agents", agent.name);
    const spaces = this.leadSpace ? { ...this.batchSpaces, [project.lead]: this.leadSpace } : this.batchSpaces;
    const aproject = Object.keys(spaces).length ? { ...project, workspaces: spaces } : project;
    const coordinate = agent.name === project.lead && !project.solo;
    const receipt = project.solo && unread.length === 1
      ? this.journal().byFile(path.basename(unread[0]!.file)) : undefined;
    const savedHead = receipt?.delivered && receipt.source.startsWith("local-timeout:")
      ? receipt.source.split(":")[3] : undefined;
    const verifyOnly = !!savedHead;
    if (verifyOnly && (!this.leadSpace || workspaceDirty(this.leadSpace) || currentHead(project, this.leadSpace) !== savedHead)) {
      throw Error("Timeout result changed or dirty. Inspect the saved worktree before continuing.");
    }
    const restricted = workflowReadOnly(state.workflow) || coordinate || Boolean(project.solo && state.review_target) || (agent.name !== project.lead && wakeIsReadOnly(unread.map((m) => ({ type: m.meta.type, playbook: m.meta.playbook, read_only: m.meta.read_only }))));
    const repoDir = repoDirFor(aproject, agent.name);
    const bindIntent = () => this.intent?.resolve(project, agent.name, unread, claim.id, restricted, repoDir, state.workflow ? workflowStage(state.workflow) : undefined);
    const grantsAtStart = bindIntent();
    const readOnly = verifyOnly || restricted || (grantsAtStart?.every(f => f.readOnly) ?? false);
    const joinParts = (parts: ReadonlyArray<{ text: string }>) => parts.map((p) => p.text).join("");
    // Base assembly boundary (system + user Parts, plus the system join the invoker needs). Metrics-only clocks.
    // Wake-local collector: base-build failures are reported on the first actual attempt only (not shared across wakes).
    const baseFailures = createWakeMetricsFailureCollector();
    const baseBuildStart = wakeMetricsNow(baseFailures);
    let systemParts = buildSystemPromptParts(aproject, agent, { readOnly });
    // #213: re-resolve per wake in this agent's repo dir (no cache; resume does not reuse stale facts).
    // S3: time each configured provider inside resolveConfiguredProviders (single dispatch); field omitted when unset/[].
    const configuredProviders = project.dispatcher.context_providers;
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
    // For the call record (#290): digest and scope of the notes themselves, what matched but was not selected, and why the list may lack some.
    const sourceFacts = new Map<string, { version: string | null; scope?: string }>();
    const notSelected: CallSource[] = [];
    const sourceGaps: string[] = [];
    let personaRoots: string[] = [];
    let personaMemory: MemoryRoot[] = [];
    // By file: the ids this wake gave its notes, so a later read of one is recorded under the same id.
    const sourceIds = new Map<string, string>();
    const shownSources = new Map<string, () => ShownSource>();
    let memoryRetrievalMetric: WakeMemoryRetrievalMetric | undefined;
    // The solo pipeline picks a persona and loads memory per task instead of every MEMORY.md index.
    const pipelineAssemble = project.solo === "run" && project.pipeline.enabled && !readOnly && opts.tidy !== true && state.tidy !== true;
    let assembledPersona: { name: string; source: string; text: string } | undefined;
    let assembledSkills: { name: string; dir: string; file: string; text: string; truncated: boolean; noDiff?: true }[] = [];
    let excludedSkills: string[] = [];
    const role = roleOfName(project.agents, agent.name);
    // A read-only assignment still needs its instructions. Keep write policy independent.
    const plainSolo = project.solo === "run" && !project.pipeline.enabled;
    const useKnowledge = !opts.tidy && !state.tidy && project.solo !== "call" && !state.review_target;
    const implementation = useKnowledge && implementationRoleFilter(project)(role);
    const member = (plainSolo || !project.solo) && !coordinate && implementation;
    // Match the full run-local task even on member wakes with no initial pointer in the inbox.
    let originalTask: string | undefined;
    const readOriginal = () => {
      if (originalTask === undefined) {
        const task = readRegularFileCappedNoFollow(path.join(runDir, "task.md"), TASK_FILE_MAX);
        originalTask = task.ok ? task.buf.toString("utf8") : (userTask?.text ?? "");
      }
      return originalTask;
    };
    const readTaskContext = () => {
      // Read from the run's own copy of the task, so a wake after review feedback or a resume keeps the same override.
      // The original task's lines plus every follow-up's (`resume --task-file`; an automatic fix follow-up has none and changes nothing).
      // Read with the task-file cap, not the 64 KB prompt cap: a long task must not push its closing `---` out of view.
      const readDirective = (f: string) => readFileCapped(f, TASK_FILE_MAX)?.text ?? "";
      let followupFiles: string[] = [];
      try {
        followupFiles = fs.readdirSync(path.join(runDir, "followups")).filter((f) => /^\d+\.md$/.test(f)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
      } catch {
        // No follow-ups, or a folder that cannot be listed: the original task's lines still apply.
      }
      const original = readOriginal();
      const followups = followupFiles.map((f) => readDirective(path.join(runDir, "followups", f)));
      return { original, followups, directives: taskDirectives(original, followups) };
    };
    // The plan judged the original task, so its exclusions end when the user follows up with other work. A review fix is still the same task.
    const planForWake = (): Plan | undefined => {
      const plan = this.soloPlan;
      if (!plan || !state.reopened?.some((r) => !r.review_fix)) return plan;
      return { ...plan, choice: { ...plan.choice, exclude: undefined } };
    };
    // The words that count are those of the work at hand: the latest follow-up, or the original task when there is none.
    const saysNoDiff = () => {
      const last = state.reopened?.at(-1);
      if (!last) return hasNoDiff(readOriginal());
      if (last.review_fix) return false; // the reviewed change is there
      const text = readFileCapped(path.join(runDir, "followups", `${state.reopened!.length}.md`), TASK_FILE_MAX);
      return Boolean(text && !text.truncated && hasNoDiff(text.text, true));
    };
    const noDiff = project.solo === "run" && saysNoDiff();
    const memorySettings = opts.tidy || state.tidy ? null : (resolveMemoryRetrievalSettings(project) ?? (pipelineAssemble ? PIPELINE_MEMORY_DEFAULTS : null));
    const roots = useKnowledge && !coordinate ? skillRoots(project, implementation ? undefined : role) : [];
    let extraManifest: BuiltManifest | undefined;
    if (member && !this.intent) {
      const explicit = readTaskContext().directives.skills;
      const assigned = { name: role, dir: path.dirname(agent.agentMd), text: readPersona(agent) };
      const warnings: string[] = [];
      const taskQuery = memoryRetrievalQuery(unread, this.initialPointerTaskText(unread));
      const skills = roleSkills(assigned, taskQuery, roots, explicit.length > 0, warnings);
      const resolved = resolveSkills([...explicit, ...skills], roots);
      const gated = gateSkills(resolved.found, explicit, { noDiff });
      assembledSkills = gated.loaded;
      excludedSkills = gated.excluded.map((e) => e.skill.name);
      if (resolved.found.length || resolved.missing.length || warnings.length) {
        extraManifest = buildManifest({
          round: state.rounds + 1, candidates: [], missingSkills: resolved.missing, warnings,
          items: [
            ...gated.loaded.map(s => skillManifestItem({ ...s, reason: explicit.includes(s.name) ? "task" : "persona" })),
            ...gated.excluded.map(({ skill, exclusion }) => ({ ...skillManifestItem({ ...skill, reason: "persona" }), exclusion })),
          ],
        });
      }
      if (warnings.length || resolved.missing.length) log("skill-warning", { role, warnings, missing: resolved.missing });
    }
    let assembled: { manifest: BuiltManifest; stageDir: string } | undefined;
    if (memorySettings) {
      try {
        const query = memoryRetrievalQuery(unread, this.initialPointerTaskText(unread));
        let retrieved: MemoryRetrievalResult;
        if (pipelineAssemble) {
          const { original, directives } = readTaskContext();
          const taskPersona = directives.persona;
          const input = {
            project, agent, runDir, query, roots: this.intent ? [] : roots, settings: memorySettings, repoDir,
            round: state.rounds + 1,
            taskText: userTask?.text ?? query,
            ...(taskPersona ? { override: taskPersona } : {}),
            taskSkills: this.intent ? [] : directives.skills,
            noDiff,
          };
          if (!this.soloPlan && !this.classificationChecked) {
            this.classificationChecked = true;
            // Old runs without a plan keep their original assembly behaviour on resume.
            if (!this.resume || fs.existsSync(path.join(runDir, "plan.json"))) {
              try {
                this.soloPlan = await classify({ ...input, isolated: state.isolated, taskText: original || input.taskText }, log, invoke, opts.signal);
              } catch (error) {
                stageLogger(log).end("classify", { error: String(error) });
              }
            }
          }
          stageLogger(log).start("assemble", { agent: agent.name, round: state.rounds + 1 });
          const a = assembleWake({ ...input, plan: planForWake() });
          retrieved = a.retrieved;
          retrievedMemories = a.memoryItems;
          excludedSkills = a.excludedSkills;
          for (const [id, fact] of a.noteFacts) sourceFacts.set(id, fact);
          for (const m of a.manifest.items) if (m.kind === "memory") sourceIds.set(m.source, m.id);
          notSelected.push(...a.below);
          personaRoots = a.personaRoots;
          personaMemory = a.personaMemory;
          if (a.persona) assembledPersona = { name: a.persona.name, source: a.persona.agentMd, text: a.persona.text };
          // The selected block supplies the guidance once. Keep the executor's protocol and permissions.
          if (a.persona?.inferred || a.persona?.name === agent.name) systemParts = systemParts.filter((part) => part.source !== "persona");
          assembledSkills = a.skills;
          assembled = { manifest: a.manifest, stageDir: a.stageDir };
        } else {
          const { selected, below } = splitTopK(retrieveMemory(query, agent, withNearMisses(memorySettings)), memorySettings.topK);
          retrieved = selected;
          retrievedMemories = memoryRetrievalItems(retrieved, "wake");
          const entries = [...selected.entries, ...below];
          const ids = memoryRetrievalIds({ ...selected, entries });
          for (const [n, e] of entries.entries()) {
            sourceIds.set(e.path, ids[n]!);
            if (n < selected.entries.length) sourceFacts.set(ids[n]!, { version: noteVersion(e), scope: e.scope });
            else notSelected.push(belowTopK(ids[n]!, e.scope, noteVersion(e), memorySettings.topK));
          }
        }
        for (const [n, e] of retrieved.entries.entries()) {
          const root = memoryRetrievalRoots(agent).some((r) => isInside(r.dir, e.path)) ? undefined : personaRoots.find((dir) => isInside(dir, e.path));
          shownSources.set(retrievedMemories[n]!.id, () => ({ ...shownExcerpt(e.path, e.excerpt, e.excerptTruncated), ...(root ? { root } : {}) }));
        }
        memoryRetrievalMetric = memoryRetrievalMetricFromResult(retrieved);
        sourceGaps.push(...retrievalGaps(retrieved));
      } catch {
        sourceGaps.push("memory retrieval failed");
        retrievedMemories = [];
        memoryRetrievalMetric = { error: "exception" };
      }
    }
    if (useKnowledge) {
      const query = readOriginal() + "\n" + memoryRetrievalQuery(unread, this.initialPointerTaskText(unread));
      const knowledge = knowledgeFor(project, query, [...assembledSkills.map(s => s.name), ...excludedSkills], implementation ? undefined : role, coordinate, this.intent ? [] : roots,
        { exclude: pipelineAssemble ? planForWake()?.choice.exclude : undefined, noDiff });
      for (const item of [...knowledge.items, ...knowledge.excluded]) sourceFacts.set(item.id, { version: item.version, scope: item.scope });
      sourceGaps.push(...knowledge.gaps);
      notSelected.push(...knowledge.below);
      if (knowledge.items.length || knowledge.excluded.length || knowledge.warnings.length) {
        retrievedMemories.push(...knowledge.items);
        for (const item of knowledge.items) shownSources.set(item.id, () => shownFile(item.file));
        const manifest = assembled?.manifest ?? extraManifest ?? buildManifest({ round: state.rounds + 1, items: [], candidates: [] });
        if (!assembled) extraManifest = manifest;
        recordKnowledge(manifest, knowledge);
      }
    }
    // With structured authority even declared methods are deferred until
    // the actual runtime and its permitted headers are known.
    const preloaded = this.intent && (member || pipelineAssemble) ? [
      ...roleSkills({name: assembledPersona?.name ?? role, dir: path.dirname(assembledPersona?.source ?? agent.agentMd),
        text: assembledPersona?.text ?? readPersona(agent)}, "", [], true),
      ...(pipelineAssemble && planForWake()?.source === "common-agent" ? planForWake()!.choice.skills : []),
    ] : [];
    const userBuilt = buildUserPromptWithSelection(
      project,
      agent,
      queue,
      unread.length,
      (state.reopened?.length ?? 0) > 0,
      userTask,
      {
        intentRoot: this.intent?.root,
        maxOptionalBytes: project.dispatcher.max_optional_bytes ?? null,
        environmentFacts,
        retrievedMemories,
        ...(pipelineAssemble && memorySettings ? { skipMemoryIndex: true } : {}),
        ...(assembledPersona ? { persona: assembledPersona } : {}),
        ...(assembledSkills.length ? { skills: assembledSkills } : {}),
        includeOriginalTask: Boolean(project.solo) || (readOnly && !coordinate),
        reviewTarget: state.review_target,
        completionGate: state.workflow ? workflowPrompt(state.workflow) + (this.evidence?.prompt ?? "") : project.solo ? (readOnly ? undefined : soloGatePrompt(this.completionBlock(true)))
          : coordinate && state.implementers?.length ? this.completionBlock() : undefined,
      },
    );
    if (extraManifest) {
      const dropped = new Set(userBuilt.selection.excluded.map(x => x.id));
      const dir = path.join(runDir, "stages", "knowledge-r" + (state.rounds + 1), agent.name);
      try {
        writeManifest(dir, sealManifest(extraManifest, dropped));
      } catch {
        log("warning", { message: "Could not persist optional knowledge manifest" });
      }
    }
    let recoveryManifest: ContextManifest | undefined;
    if (assembled) {
      // The selector runs after assembly. Seal the manifest with what it dropped and write it once: the record on disk never claims
      // content was shown that the agent did not get. A manifest that cannot be written is reported, and the run goes on.
      const dropped = new Set(userBuilt.selection.excluded.map((x) => x.id));
      const sealed = sealManifest(assembled.manifest, dropped);
      const { snapshots: _privateContent, ...metadata } = sealed;
      recoveryManifest = metadata;
      let manifest: string | undefined;
      let manifestError: string | undefined;
      try {
        manifest = writeManifest(assembled.stageDir, sealed);
      } catch (e) {
        manifestError = (e as Error).message.split("\n")[0];
      }
      stageLogger(log).end("assemble", {
        agent: agent.name,
        persona: assembledPersona?.name ?? null,
        skills: sealed.items.filter((x) => x.kind === "skill" && x.shown).map((x) => x.id.slice("skill:".length)),
        missing_skills: sealed.missing_skills,
        warnings: sealed.warnings,
        // Everything the selector dropped, manifest item or not (a provider block, a queued mail title).
        dropped: sealed.dropped,
        context_sha256: sealed.context_sha256,
        ...(manifest ? { manifest } : { manifest_error: manifestError ?? "unknown" }),
      });
    }
    if (state.recovery && this.soloPlan) {
      const text = requiredText(path.join(runDir, "plan.json"));
      record(runDir, "plan", "plan", { round: 0 }, { text, digest: sha256Of(text) });
    }
    const userParts = userBuilt.parts;
    const userPartsBeforeSelection = userBuilt.partsBeforeSelection;
    const contextSelection = userBuilt.selection;
    const indexRoots = memoryRetrievalRoots(agent);
    const includedContext = contextSelection.included.map(item => wakeContextItemRef(item, indexRoots));
    if (contextSelection.excluded.length) {
      log("note", { text: `Context excluded: budget (${contextSelection.excluded.length} items, ${agent.name})` });
    }
    const systemPrompt = joinParts(systemParts);
    // Before the first call of this wake is recorded in state: retries belong to the same phase.
    const callPhase = state.wakes.some((w) => w.agent === agent.name) ? "during" as const : "start" as const;
    // Stays empty when it cannot be built. The record is still written, and says that it is incomplete.
    let callSources: CallSource[] = [];
    try {
      const protocol = joinParts(systemParts.filter((p) => p.source !== "persona")).trim();
      const available = this.intent ? [] : discoverSkills(roots);
      const repoFiles = repoInstructionSources(repoDir);
      callSources = wakeSources({
        built: {
          selection: contextSelection,
          sources: [
            // The persona comes first in the system prompt, so the rest is one block.
            { id: "protocol:system", kind: "protocol", required: true, version: sha256Of(protocol), selected: true, text: protocol },
            ...(systemParts.some((p) => p.source === "persona") ? personaSource(agent.name, agent.agentMd, readPersona(agent)) : []),
            ...userBuilt.sources,
          ],
        },
        manifest: recoveryManifest ?? extraManifest,
        // The manifest hashes the repo's instruction files untrimmed; a record gives them the version every other call does.
        facts: new Map([...sourceFacts, ...repoFiles.map((s) => [s.id, { version: s.version }] as const), ...available.map((s) => [`skill:${s.name}`, { version: skillVersion(s), scope: s.scope }] as const)]),
        taskSkills: pipelineAssemble || member ? readTaskContext().directives.skills : [],
        candidates: [
          ...repoFiles,
          ...notSelected,
          ...available.map((s): CallSource => ({ id: `skill:${s.name}`, kind: "skill", scope: s.scope, required: false, version: skillVersion(s), selected: false,
            loss: { stage: "selection", reason: "not named by the task, the plan, the role or a keyword" } })),
        ],
      });
    } catch (e) {
      const error = (e as Error).message.split("\n")[0];
      sourceGaps.push(`the sources could not be collected: ${error}`);
      log("context-sources-incomplete", { agent: agent.name, error });
    }
    const baseBuildMs = wakeMetricsDurationMs(baseBuildStart, undefined, baseFailures);
    const base = {
      project: aproject,
      agent,
      workDir,
      ...(state.isolated ? { isolated: "implement" as const } : {}),
      workspace: spaces[agent.name],
      systemPrompt,
      // Always overridden per attempt with redo/retry assembly; keep the field for WakeInput typing.
      userPrompt: "",
      timeoutSec: project.runWakeTimeoutSec,
      policy: coordinate ? coordinatePolicy(aproject, agent) : readOnly ? readOnlyPolicy(aproject, agent) : undefined,
    };
    // First actual attempt of this wake owns the one-time base prompt construction time.
    let baseAttributed = false;
    let handedOver = false;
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
          // Retain the first borrowed checkout baseline across retries and resumes.
          if (snap && hasReadOnlyAuthority(state) && !state.ignored_baseline) {
            state.ignored_baseline = ignoredSnapshot(args => git(project.dir, args));
            this.saveState();
          }
          if (snap) {
            this.roSnaps.set(agent.name, snap);
            setClaimReadOnly(runDir, claim.id, snap.head, snap.dirty);
          } else setClaimReadOnly(runDir, claim.id);
        }
      } catch (e) {
        const message = (e as Error).message;
        if (this.intent) throw Error("Intent read-only snapshot failed");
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
    // Never resume a transcript carrying a previous grant or a now-withdrawn excerpt.
    const contextKey = memorySettings || project.domains?.length
      ? sha256Of(JSON.stringify([agent.memory, agent.sharedMemory, project.domains, memorySettings,
          contextSelection.included.map(item => [item.id, item.content])]))
      : undefined;
    const tag = mailTag(messageIds) + (contextKey ? "\ncontext:" + contextKey : "");
    // A new mail drops every stored transcript. A redo keeps only a session saved for this same mail.
    if (agent.resume) {
      const opening = priorFailedAttempts(runDir, agent.name, messageIds, "wake");
      if (opening.prior.length > 0) retainSessionsForMail(state, agent.name, tag);
      else dropAgentSessions(state, agent.name);
    }
    const continues = this.mayContinue(agent, readOnly);
    const sessionScope = { taskEpoch: state.task_epoch, stage: state.workflow && workflowStage(state.workflow) };
    const grants = sha256Of(JSON.stringify([agent.memory, agent.sharedMemory, project.domains, memorySettings,
      ...(grantsAtStart ? [grantsAtStart.map(f => f.binding)] : [])]));
    const shownNow = contextSelection.included.flatMap((item) => shownSources.get(item.id)?.() ?? []);
    const sessionCwd = base.policy ? scratchCwd(workDir) : repoDir;
    const mailTier = agent.tiers && agent.tiers.length >= 2 ? wakeTier(unread.map((m) => m.meta.tier)) : undefined;
    const ladder = pipelineAssemble ? availableTiers(agent.tiers, agent.model) : undefined;
    const planTier = ladder ? this.soloPlan?.choice.tier : undefined;
    const tier = mailTier ?? planTier ?? undefined;
    let all = candidatesFor(agent, tier && agent.tiers ? modelForTier(ladder ?? agent.tiers, tier) : undefined);
    if (state.workflow || (state.solo_agent && project.pipeline.enabled && project.pipeline.reviewer && (!readOnly || verifyOnly))) {
      all = all.filter(candidate => {
        if (candidate.runtime === agent.runtime) return true;
        say(`Skipping fallback ${candidate.runtime} to preserve independent review. Retry on ${agent.runtime} or seek human review.`);
        return false;
      });
    }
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
    const unresolvedTimeout = (r: WakeResult) =>
      !r.ok && (r.timedOut || r.kind === "timeout") && r.noExternalEffects !== true;
    let blockedAttempt: string | undefined;
    const outcome = await runWithFallback<WakeResult>({
      mayRetry: result => !blockedAttempt && !unresolvedTimeout(result) && !pauseRequested(runDir, state),
      candidates,
      deferred,
      legacy: !chain,
      retry: cfg.retry,
      cooldowns,
      cooldownSec: cfg.fallback_cooldown_sec,
      signal: opts.signal,
      sleep: opts.sleep,
      beforeAttempt: (_c, ctx) => {
        if (pauseRequested(runDir, state)) return "stop";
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
        // Until the checked invoker enters, a handoff/preflight failure has
        // performed no runtime work. Persist this before any early return.
        recordScope(runDir, att, "not-started");
        // Looked up again for every call: a retry sees what the attempt before it just set aside.
        const redo = this.redoContext(agent.name, messageIds, att.id, attempt);
        const retryN = chain ? ctx.candidateAttempt : attempt;
        say(`[round ${roundsLabel(state.rounds, state.max_rounds)}] waking ${agent.name} (${chain ? modelLabel(c) : agent.runtime}${c.tiered ? `, tier ${tier}` : ""})${retryN ? ` — retry ${retryN}` : ""}`);
        // Retry and redo load the session stored before this attempt. A new mail stored nothing (it was dropped above).
        const repeat = attempt > 0 || redo.prior.length > 0;
        const previousThread = state.sessions[sessionKey];
        const saved = state.mail_sessions?.[agent.name];
        const ownMail = agent.resume && repeat && !continues && !state.review_target && !readOnly
          ? state.sessions[sessionKey] : undefined;
        let session: SessionPlan = !continues
          ? { kind: "fresh" }
          : planSession({ ...sessionScope, saved, repeat, resumeRepeats: agent.resume, runtime: must(c.runtime, "runtime"), model: c.model, cwd: sessionCwd, grants, roots: personaRoots });
        const attemptBuildStart = wakeMetricsNow(attemptFailures);
        const loc = { round, attempt: att.id, head: state.recovery ? currentHead(project, ws) : undefined };
        const cwd = ws?.dir ?? project.dir;
        const instructions = state.recovery ? Object.fromEntries([
          ["system", sha256Of(systemPrompt)],
          ...(recoveryManifest?.items ?? []).filter((i) => i.kind !== "memory" && !i.exclusion).map((i) => [i.id, i.sha256]),
        ]) : {};
        const beforeTree = state.recovery ? await workingTreeHash(project, ws) : undefined;
        const warnNotes = (message: string) => {
          if (!state.notes?.includes(message)) {
            this.note(message);
            this.saveState();
          }
        };
        const handover = state.recovery ? transfer(runDir, agent.memory.task!, cwd, loc, redo.prior[0]?.id, state, instructions, beforeTree, warnNotes) : undefined;
        if (handover) log("checkpoint", { attempt: att.id, status: handover.status });
        const current = memoryRetrievalQuery(unread, this.initialPointerTaskText(unread));
        this.intentCalls.delete(claim.id);
        const facts = bindIntent();
        const inspect = () => {
          this.intent?.assertCurrent();
          if (verifyOnly && (!ws || agentGit(ws, ["rev-parse", "HEAD"]) !== savedHead || workspaceDirty(ws))) {
            throw Error("Timeout result changed or dirty. Reconcile the worktree before continuing.");
          }
          if (!this.intent || (readOnly && !verifyOnly)) return;
          const head = ws ? agentGit(ws, ["rev-parse", "HEAD"]) : git(repoDir, ["rev-parse", "HEAD"]);
          const base = ws?.base ?? state.base_sha ?? startHead;
          this.intent.check(claim.id, repoDir, ws, {base,head});
        };
        const startHead = this.intent && !readOnly && !ws ? git(repoDir, ["rev-parse", "HEAD"]) : "";
        // Failed isolated output stays private. Only the original instance
        // retrying the same mail may clean it up before the integration gate.
        const isolatedMember = ws && agent.name !== project.lead;
        const prior = isolatedMember && this.intent && !readOnly && redo.prior[0]
          ? loadClaim(runDir, redo.prior[0].claimId) : undefined;
        const retrying = prior && prior.agent === agent.name && !prior.read_only &&
          (prior.id === claim.id || prior.status === "abandoned") &&
          messageIds.length > 0 && prior.message_ids.length === messageIds.length &&
          messageIds.every((id, index) => id === prior.message_ids[index]);
        const checkScope = !isolatedMember || (!retrying && !state.blocked_integrations?.some(b => b.agent === agent.name));
        if (checkScope) inspect();
        const skillInput = {
          preloaded,
          runtime: c.runtime, project: project.name, home: project.home, role,
          reviewer: implementation ? undefined : role, task: this.intent || !useKnowledge || coordinate ? "" : current || readOriginal(),
          assignment: !this.intent && unread.length === 1 && unread[0]!.meta.type === "task"
            ? assignmentFocus(unread[0]!.meta.subject, unread[0]!.body, unread[0]!.meta.from === "user") : undefined, roots,
          explicit: implementation ? readTaskContext().directives.skills : [],
          injectedTexts: assembledSkills.filter(s => !s.truncated).map(s => s.text),
          loaded: new Set([...assembledSkills.map(s => s.name), ...excludedSkills, ...callSources.filter(s => s.selected && s.kind === "skill").map(s => s.id.slice(6))]),
          budget: Math.max(0, (project.dispatcher.max_optional_bytes ?? 16384) - contextSelection.optionalBytes),
          gate: { noDiff, exclude: pipelineAssemble ? planForWake()?.choice.exclude : undefined },
        };
        // Team notifications can have no assignment. Once assigned, an empty snapshot must still fail.
        const needsSelection = this.intent && !project.solo ? facts?.length !== 0 : !coordinate;
        const units = useKnowledge && needsSelection && this.intent
          ? this.intent.semanticUnits(facts ?? [], c.runtime, unread) : [];
        const last = state.verify?.at(-1);
        if (units.length && state.solo_agent && last && !last.passed && project.verify && state.verify_rejected?.includes(last.source)) {
          const tree = await workingTreeHash(project, ws, { signal: opts.signal });
          let requirements: string | undefined;
          try {
            if (tree) requirements = inputDigest(collectRequirements(runDir, project.dir, tree).parts);
          } catch { /* No matching requirement snapshot. */ }
          const source = verificationSource(state, tree, requirements, evidenceDigest(project.verify.commands), Date.now());
          if (source) for (const unit of units) unit.sources.push(source);
          else log("selection_evidence_gap", { round, reason: "verification binding unavailable or stale" });
        }
        if (this.supplement) for (const unit of units) unit.sources.push(this.supplement);
        const auto: Partial<Awaited<ReturnType<typeof semanticSkills>>> & Pick<ReturnType<typeof runtimeSkills>, "sources" | "roots" | "notes"> = useKnowledge && needsSelection
          ? this.intent ? await semanticSkills(this.intent, skillInput,
              units,
              { home:project.home, runtime:c.runtime, model:c.model, signal:opts.signal,
                timeoutSec:project.dispatcher.wake_timeout_sec, isolated:state.isolated },
              state.solo_agent ? { round, previous: state.selection_block, issue: this.resume?.skill_issue } : undefined)
            : runtimeSkills(skillInput)
          : {sources: [], roots: [], notes: []};
        if (this.intent && checkScope) inspect();
        if (state.solo_agent && "summary" in auto && !opts.signal?.aborted) {
          if ("block" in auto && typeof auto.block === "string") state.selection_block = auto.block;
          else delete state.selection_block;
          if ("trace" in auto && auto.trace) log("selection_blocked", { round, attempt: att.id, units: auto.trace });
        }
        if (auto.notes.length) log("skill_selection", { agent: agent.name, runtime: c.runtime, round, reasons: auto.notes, selected: auto.sources.map(s => ({id:s.id, version:s.version})) });
        if ("summary" in auto) say(`  ${agent.name} (${c.runtime}) ${auto.summary}`);
        if ("failure" in auto && typeof auto.failure === "string" && !opts.signal?.aborted) {
          state.skill_issue = auto.failure;
          this.note(auto.failure + "，請排除原因後續跑。");
          requestPause(runDir, state);
          finishAttempt(runDir, att.id, "failed", { error: auto.failure, parked: [] });
          return { ok: false, cancelled: true, timedOut: false, exitCode: null, text: "", error: auto.failure };
        }
        const skillParts = auto.sources.map(s => ({source: "persona" as const, text: s.text!}));
        const unavailable = auto.notes.filter(note => /^required skill unavailable: [a-zA-Z0-9_.-]+$/.test(note));
        if (unavailable.length) {
          skillParts.push({
            source: "persona",
            text: ["Report these limitations in your reply. Do not assume additional permissions or install tools.", ...unavailable].join("\n"),
          });
        }
        // Budget the same rendered text we send, including checkpoint, skills and retry details.
        const buildPrompt = (notice: string) => {
          const sessionParts = [
            ...(handover ? [{ source: "redo" as const, text: handover.prompt }] : []),
            ...(notice ? [{ source: "redo" as const, text: notice }] : []),
          ];
          const finalUserParts = redoUserPromptParts([...userParts, ...skillParts, ...sessionParts], {
            attempt,
            error: ctx.previous?.error,
            prior: redo.prior,
            drafts: redo.drafts,
            taskMemory: agent.memory.task,
          });
          const userPrompt = joinParts(finalUserParts);
          const budget = sessionBudget(saved?.context_tokens, saved?.context_window,
            Buffer.byteLength(systemPrompt) + Buffer.byteLength(userPrompt), project.dispatcher.session_budget);
          return { sessionParts, finalUserParts, userPrompt, budget };
        };
        const plannedKind = session.kind;
        const candidate = plannedKind === "handoff" ? undefined : buildPrompt(plannedKind === "resume" ? CONTINUED_NOTICE : "");
        const budget = candidate?.budget;
        if (session.kind === "resume") {
          if (budget?.action === "rotate") session = { kind: "handoff", reason: "context-limit" };
          if (budget?.action === "unknown") session = { kind: "fresh", reason: "context-unknown" };
        }
        const identityKey = {run:state.run_id, agent:agent.name, task:readOriginal(), grants, cwd:ws?.dir ?? project.dir};
        const evidence = async (phase:"before"|"after", id?:string, routed = false) => {
          const head = currentHead(project,ws);
          const tree = head ? await workingTreeHash(project,ws) : undefined;
          const ref = checkpoint(runDir,{...identityKey,phase,session:id,round,attempt:routed ? att.id + ":steps" : att.id,head,tree,
            messages:messageIds,followups:readTaskContext().followups,steps:state.steps ?? [],
            verification:agent.name === project.lead ? state.verify?.at(-1) : undefined});
          log(routed ? "session_checkpoint_steps" : "session_checkpoint",{agent:agent.name,round,attempt:att.id,phase,...ref});
          return {ref,head,tree};
        };
        if (continues && saved && (session.kind === "handoff" || budget?.action === "prepare")) {
          const before = await evidence("before",saved.session_id);
          const validity = saved.checkpoint ? checkCheckpoint(runDir,identityKey,saved.checkpoint,before.head,before.tree,saved) : "unavailable";
          log("session_checkpoint_check",{agent:agent.name,round,attempt:att.id,validity});
          if (validity !== "verified" && session.kind === "resume") session = {kind:"handoff",reason:"resume-failed"};
        } else if (continues && saved && session.kind === "resume") {
          // Other workers may have advanced the tree. Only verify this session's identity here.
          const integrity = saved.checkpoint
            ? checkCheckpoint(runDir,identityKey,saved.checkpoint,undefined,undefined,saved)
            : "unavailable";
          if (integrity === "invalid" || integrity === "unavailable") {
            log("session_checkpoint_check",{agent:agent.name,round,attempt:att.id,validity:integrity});
            session = {kind:"handoff",reason:"resume-failed"};
          }
        }
        let handoff = "";
        if (session.kind === "handoff") {
          try {
            handoff = this.handoff(agent.name, session.reason, queue.slice(unread.length), ws);
          } catch (e) {
            const error = (e as Error).message;
            log("handoff_failed", { agent: agent.name, round, error: error.split("\n")[0] });
            finishAttempt(runDir, att.id, "failed", { error, parked: [] });
            // A retry or another model cannot restore missing handoff records.
            return { ok: false, kind: "config", error, text: "", exitCode: 1, timedOut: false };
          }
        }
        const context = { context_tokens: saved?.context_tokens, context_window: saved?.context_window };
        if (session.kind === "handoff") {
          // Once per wake: a retry hands the same session over again.
          if (!handedOver) state.session_handoffs = [...(state.session_handoffs ?? []), { agent: agent.name, round, at: new Date().toISOString(), reason: session.reason, ...context }];
          handedOver = true;
          log("session_handoff", { agent: agent.name, round, reason: session.reason, ...context, bytes: Buffer.byteLength(handoff) });
          say(`  ${agent.name} starts a new session with a handoff (${session.reason})`);
        } else if (session.kind === "fresh" && session.reason) {
          log("session_fresh", { agent: agent.name, round, reason: session.reason });
        }
        const sessionId = ownMail ?? (session.kind === "resume" ? session.sessionId : undefined);
        const continued = session.kind === "resume";
        const { sessionParts, finalUserParts, userPrompt, budget: sentBudget } =
          candidate && session.kind === plannedKind ? candidate : buildPrompt(handoff);
        log("session_plan", { agent: agent.name, round, attempt:att.id, runtime: c.runtime, budget: sentBudget,
          handoffBytes: Buffer.byteLength(handoff),
          checkpointReloadBytes: Buffer.byteLength(handover?.prompt ?? ""),
          ...(candidate && plannedKind === "resume" && !continued ? { resumeBudget: candidate.budget } : {}),
          previous: saved && sha256Of(saved.session_id), decision: ownMail ? "retry" : session.kind,
          reason: ownMail ? "retry" : session.kind === "resume" ? "continuous" : session.reason ?? (continues ? "first-wake" : "isolated") });
        if (state.recovery && handoff) record(runDir, "handoff", att.id, loc, { agent: agent.name, ...context, text: handoff, digest: sha256Of(handoff) });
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
        state.active[agent.name] = {
          round, since: new Date(started).toISOString(), handling: activeHandling,
          ...(state.solo_agent ? { runtime: c.runtime, ...(readOnly ? { read_only: true as const } : {}) } : {}),
        };
        // Write-ahead: until this attempt finishes and stores the thread's new counts, the old baseline is stale. A crash,
        // a kill or a throwing invoker then leaves it stale, so the next resume reports n/a rather than a wrong delta.
        const usageBaseline = c.runtime === "codex" ? state.usage_baselines?.[sessionKey] : undefined;
        if (usageBaseline && !usageBaseline.stale) state.usage_baselines![sessionKey] = { ...usageBaseline, stale: true };
        // Codex continues in the same thread, so its context is unknown until this turn reports, also after a crash or a cancel.
        const sameThread = continues && c.runtime === "codex" && saved !== undefined && sessionId === saved.session_id;
        if (sameThread) {
          const { context_tokens: _t, context_window: _w, ...rest } = saved;
          state.mail_sessions = { ...state.mail_sessions, [agent.name]: { ...rest, shown: mergeShown(saved.shown, shownNow) } };
        }
        this.saveState();
        let runtimeMs: number | undefined;
        let evidenceFailure: unknown;
        // Innermost wrapper: it sees the prompt the adapter really builds, with or without recovery evidence, once per process start.
        let processes = 0;
        let external = false;
        let observedExternal = false;
        const recordedInvoke = recordCalls(input => invoke({
          ...input,
          observeTool: event => {
            // Positive tool evidence overrides an unexpected local declaration.
            // Missing/truncated streams never clear a pending disposition.
            const tool = (event as { tool?: unknown } | null)?.tool;
            if (tool === "mcp_tool_call" || tool === "web_search") {
              observedExternal = true;
              if (!external) {
                external = true;
                recordScope(runDir, att, "unconfirmed");
              }
            }
            input.observeTool?.(event);
          },
        }), {
          onRequest:(call,system)=>log("prompt_prefix",{agent:agent.name,round,attempt:att.id,call,
            runtime:c.runtime,model:c.model,prefix:prefixEvidence(system,EXECUTION_BOUNDARY)}),
          dir: runDir,
          call: () => `${att.id}/${++processes}`,
          meta: { purpose: "wake", round, attempt: attempt + 1, agent: agent.name, runtime: c.runtime ?? null, model: c.model ?? null, phase: callPhase },
          expected: "expected" in auto ? auto.expected : undefined,
          pending: row => this.intentCalls.set(claim.id, row),
          plans: "plans" in auto ? auto.plans : undefined,
          sources: [...callSources.filter(s => !auto.sources.some(a => a.id === s.id)), ...auto.sources,
            ...(handoff ? [wholeSource("handoff:session", "handoff", handoff)] : []),
            ...(handover?.prompt ? [wholeSource("handoff:recovery", "handoff", handover.prompt)] : []),
          ],
          gaps: sourceGaps,
          classifier: () => lookupClassifier({ project, agent, extra: personaMemory, skillRoots: [...new Set([...roots,...auto.roots])], ids: sourceIds, ...(implementation || !useKnowledge ? {} : { reviewer: role }) }),
          log,
        });
        const timedInvoke: Invoker = async (input) => {
          if (pauseRequested(runDir, state)) {
            return { ok: false, cancelled: true, timedOut: false, exitCode: null, text: "", error: "paused before invocation" };
          }
          external = mayActExternally(input, invoke === realInvoker);
          recordScope(runDir, att, external ? "unconfirmed" : "local");
          const t0 = wakeMetricsNow(attemptFailures);
          try {
            if (!state.recovery) return await recordedInvoke(input);
            return await observe(runDir, "impl", loc, {
              cwd, instructions, messageIds, verify: project.verify?.commands.map((cmd) => ({ name: cmd.name, digest: evidenceDigest(cmd) })), pipeline: project.pipeline, strict: project.dispatcher.strict,
              manifest: recoveryManifest, providers: resolutionProviders,
              included: contextSelection.included.map(({ id, source, content }) => ({ id, source, digest: sha256Of(content) })),
              excluded: contextSelection.excluded.map(({ id, source, content }) => ({ id, source, bytes: Buffer.byteLength(content), digest: sha256Of(content) })),
              parts: [...systemParts, ...finalUserParts].map(({ source, text }) => ({ source, bytes: Buffer.byteLength(text), digest: sha256Of(text) })),
              fix: state.reopened?.at(-1)?.review_fix, fallback: !c.primary && !c.tiered, prior: redo.prior.map((a) => a.id),
              tree: beforeTree,
            }, recordedInvoke, (error) => { evidenceFailure = error; })(input);
          } finally {
            // Must not replace the invoker's return or exception: bookkeeping itself cannot throw.
            try {
              runtimeMs = wakeMetricsDurationMs(t0, undefined, attemptFailures);
            } catch {
              runtimeMs = undefined;
            }
          }
        };
        const response: WakeResult = await invokeWithSandboxChecks(
          input => withScreenshots(input, timedInvoke),
          {
            ...base,
            agent: runAs,
            signal: opts.signal,
            logDir: attemptLogDir(runDir, att.id),
            recoveryFile: handover?.recoveryFile,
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
        if (response.ok && "summary" in auto) {
          const { loaded, issue } = skillDelivery(this.intentCalls.get(claim.id), "plans" in auto ? auto.plans : undefined, skillInput.explicit, auto.waived);
          log("skill_delivery", { agent: agent.name, runtime: c.runtime, round, loaded, issue });
          recordSkillDelivery(state, agent.name, facts?.map(f => f.binding.taskId) ?? [], loaded, issue);
          if (issue) {
            say("  " + issue);
            this.note(issue);
          } else if (loaded.length) say("  已載入 Skill " + loaded.join(", "));
        }
        // Persist the disposition before Intent can reject the workspace.
        const unsafe = observedExternal || (external && (response.timedOut || response.kind === "timeout"));
        const result = unsafe ? { ...response, noExternalEffects: undefined } : response;
        if (result.noExternalEffects === true) recordScope(runDir, att, "no-external-effects");
        if (external && !result.ok && result.noExternalEffects !== true) blockedAttempt = att.id;
        if (unresolvedTimeout(result)) markTimeoutPending(runDir, att);
        // Successful isolated members are checked in integrateMember, including on recovery.
        let scopeError: string | undefined;
        try {
          if (!isolatedMember) inspect();
        } catch (error) {
          if (!state.recovery) throw error;
          scopeError = (error as Error).message || "Workspace inspection failed";
        }
        if (state.recovery) {
          const tree = await workingTreeHash(project, ws).catch(() => undefined);
          const snapshotGap = !tree && (ws || scopeError) ? "Workspace snapshot unavailable" : undefined;
          saveWorkspace(runDir, agent.memory.task!, cwd, loc, {
            tree, ok: result.ok && !scopeError && !snapshotGap, kind: result.kind, scopeError, snapshotGap,
          }, warnNotes);
          if (evidenceFailure) throw evidenceFailure;
          if (scopeError || snapshotGap) {
            const error = [scopeError, snapshotGap, "Inspect the retained workspace before continuing."].filter(Boolean).join(". ");
            const parked = parkOutbox(runDir, outboxDir(project, agent.name), att.id);
            finishAttempt(runDir, att.id, "failed", { error, parked });
            abandonClaim(runDir, claim.id);
            delete state.active[agent.name];
            state.wakes.push({ round, agent: agent.name, at: new Date().toISOString(), duration_ms: Date.now() - started,
              handling, ok: false, error, kind: result.kind, runtime: c.runtime, ...(readOnly ? { read_only: true as const } : {}) });
            state.failure = { agent: agent.name, attempts: calls, error };
            this.saveState();
            throw Error(error);
          }
        }
        if (result.ok && result.sessionId && agent.resume) {
          state.sessions[sessionKey] = result.sessionId;
          state.session_mail = { ...state.session_mail, [sessionKey]: tag };
        }
        if (continues) {
          const known = { context_tokens: result.contextTokens, context_window: result.contextWindow, compacted: result.contextCompacted };
          // A sibling wake can finish while we await the checkpoint. Snapshot the
          // session map only after that await so its new session is retained.
          const after = result.ok && result.sessionId && await evidence("after", result.sessionId).catch(() => {
            delete state.sessions[sessionKey];
            if (state.session_mail) delete state.session_mail[sessionKey];
            log("session_checkpoint_check", { agent: agent.name, round, attempt: att.id, phase: "after", validity: "unavailable" });
          });
          const kept = { ...state.mail_sessions };
          if (result.ok) {
            // The reply is already in the outbox. Losing continuity must not replay this wake.
            if (result.sessionId && after) {
              kept[agent.name] = { ...sessionScope, checkpoint: after.ref, session_id: result.sessionId, runtime: must(c.runtime, "runtime"), ...(c.model ? { model: c.model } : {}), cwd: sessionCwd, grants, round,
                shown: continued || (ownMail && saved?.session_id === ownMail) ? mergeShown(saved?.shown, shownNow) : shownNow, ...known };
              // Only routing can accept the lead's checklist. Preserve the immutable
              // wake record and bind the session to the accepted progress separately.
              if (agent.name === project.lead) {
                const id = result.sessionId;
                this.checkpointRoutedSteps = async () => {
                  const entry = state.mail_sessions?.[agent.name];
                  if (entry?.checkpoint?.key !== after.ref.key) return;
                  try {
                    entry.checkpoint = (await evidence("after", id, true)).ref;
                  } catch {
                    delete entry.checkpoint;
                    entry.broken = true;
                    log("session_checkpoint_check", { agent: agent.name, round, attempt: att.id, phase: "after", validity: "unavailable" });
                  }
                };
              }
              if (result.contextTokens && result.contextWindow && contextFull(result.contextTokens, result.contextWindow)) {
                say(`  ${agent.name} used ${Math.floor((result.contextTokens * 100) / result.contextWindow)}% of its context: its next mail starts a new session`);
              }
            } else delete kept[agent.name];
          } else if (saved) {
            if (sameThread) kept[agent.name] = { ...kept[agent.name]!, ...known }; // Codex has no fork: a failed turn stays in the thread
            if (continued && !result.cancelled && mayBeSessionFault(result.kind)) kept[agent.name] = { ...kept[agent.name]!, broken: true };
          }
          if (Object.keys(kept).length || state.mail_sessions) state.mail_sessions = kept;
        }
        // One per-attempt usage feeds state.json, `status` and wake metrics; a failed normalization is absent usage, not a failed wake.
        // Billing follows the thread actually reported by the adapter. A retry may
        // report the saved thread even if the dispatcher requested a fresh start.
        const reportedThread = result.killedUsage?.sessionId ?? result.sessionId;
        const reportedRepeat = repeat && reportedThread !== undefined && reportedThread === previousThread;
        const normalized = normalizeUsage({ result, resumed: sessionId !== undefined || reportedRepeat, baseline: usageBaseline });
        log("session_result", { agent: agent.name, round, attempt:att.id, runtime: c.runtime,
          session: result.sessionId && sha256Of(result.sessionId), ok: result.ok, calls:processes,
          model:result.reportedModel === undefined ? c.model : result.reportedModel,
          model_source:result.reportedModel === null ? "ambiguous" : result.reportedModel ? "runtime" : c.model ? "configured" : "unknown",
          usage:normalized.usage,
          accounting:result.sessionCumulative?"thread-delta":"attempt",
          cache_phase:processes!==1?"unknown":sessionId?"resume":saved?"rotation":"fresh",
          ...(result.contextCompacted ? { compacted: true } : {}),
          context_tokens: result.contextTokens, context_window: result.contextWindow });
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
        // Matched comparisons need the attempted model even when there is no fallback chain.
        const identity = chain || c.model ? { runtime: c.runtime, model: c.model } : {};
        const fallback = chain ? { fallback_from: c.primary || c.tiered ? undefined : modelLabel(replaced ?? ceiling), kind: result.kind } : {};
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
          ...(state.solo_agent ? { runtime: c.runtime } : {}),
          ...identity,
          ...fallback,
          ...(tier ? { tier } : {}),
          ...(readOnly ? { read_only: true as const } : {}),
          ...(readOnly && state.readonly_epochs ? {
            workspace_check: checkWorkspace(args => ws ? agentGit(ws, args) : git(project.dir, args),
              ws?.base ?? state.base_sha ?? this.roSnaps.get(agent.name)?.head, ws ? undefined : state.ignored_baseline),
          } : {}),
          ...(verifyOnly ? { timeout_result: savedHead } : {}),
          ...(continued ? { session: "resumed" as const } : {}),
          ...(result.contextTokens ? { context_tokens: result.contextTokens } : {}),
          ...(result.contextWindow ? { context_window: result.contextWindow } : {}),
        });
        if (state.usage_baselines) state.usage_wakes = state.wakes.length; // only a run holding a baseline carries it
        state.last_wake[agent.name] = { at: new Date().toISOString(), ok: result.ok, error: result.error, ...identity, ...(tier ? { tier } : {}) };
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
          model: c.model,
          ...fallback,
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
            const context = safePromptSourceBytes([...systemParts, ...finalUserParts], attemptFailures);
            const beforeParts = redoUserPromptParts([...userPartsBeforeSelection, ...skillParts, ...sessionParts], {
              attempt,
              error: ctx.previous?.error,
              prior: redo.prior,
              drafts: redo.drafts,
              taskMemory: agent.memory.task,
            });
            const before = safePromptSourceBytes([...systemParts, ...beforeParts], attemptFailures);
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
              includedContext,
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
          if (!state.isolated && agent.resume && !result.sessionId && !state.sessions[sessionKey] && !noSessionNoted.has(agent.name)) {
            noSessionNoted.add(agent.name);
            this.note(`${agent.name} has resume: true but its ${c.runtime} CLI reported no session id, so every wake-up starts a fresh session.`);
          }
          return result;
        }
        if (result.cancelled) {
          // Stopped on purpose: not a failure to report. Its output is set aside (its input stays unread for the resume, below).
          const parked = parkOutbox(runDir, outboxDir(project, agent.name), att.id);
          fault("park:before-finish");
          finishAttempt(runDir, att.id, "failed", { error: "cancelled", parked });
          return result;
        }
        // A failed attempt's output is never trusted: park it under the attempt, away from the next attempt's result.
        const parked = parkOutbox(runDir, outboxDir(project, agent.name), att.id);
        fault("park:before-finish");
        finishAttempt(runDir, att.id, "failed", { error: result.error, parked });
        say(`  ${agent.name} failed: ${result.error ?? "unknown error"}`);
        if (blockedAttempt || unresolvedTimeout(result)) {
          const timeout = unresolvedTimeout(result);
          const error = replayWarning(att.id, timeout);
          log("recovery_blocked", { agent: agent.name, attempt: att.id, reason: timeout ? "timeout_unconfirmed" : "external_unconfirmed" });
          this.note(error);
          return { ...result, error };
        }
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
    if (blockedAttempt) {
      // A cancellation may arrive independently of the dispatcher's signal.
      // The loop can still see this mail again before the next process starts.
      this.unresolvedEffects.set(blockedAttempt, { claim, timeout: !!result && unresolvedTimeout(result) });
    }
    claims.delete(agent.name);
    // Leave safe failed mail unread. In particular, do not schedule a quota resume.
    if (!blockedAttempt && !result?.cancelled && (!result || !unresolvedTimeout(result)) && pauseRequested(runDir, state)) {
      return { ok: false, cancelled: true };
    }
    if (outcome.stopped === "beforeAttempt" && !stoppedByCancel) return { ok: false, cancelled: true };
    if (result?.cancelled || outcome.stopped) {
      say(`  ${agent.name} stopped (cancelled)`);
      return { ok: false, cancelled: true };
    }
    // The agent failed every time it was called: the run stops here (see settle) and its message stays unread for the resume.
    return { ok: false, quotaDueAt: !blockedAttempt && cfg.quota_resume?.enabled ? quotaDue(outcome.tried, Date.now()) : undefined, error: result?.error, attempts: calls, ...(chain ? { tried: lastPerModel(outcome.tried) } : {}) };
  }

  /**
   * May this wake continue the agent's session from earlier mail? The lead may always (a solo agent is its run's lead), a member when the
   * dispatch lets it edit the repo. A review always starts fresh, also when the same agent did the work before it.
   */
  private mayContinue(agent: ResolvedAgent, readOnly: boolean): boolean {
    const { project, state } = this;
    if (!agent.resumeAcrossMail || !continuesSessions(agent.runtime) || state.isolated || state.review_target) return false;
    if (agent.name === project.lead) return true;
    this.implements ??= implementationRoleFilter(project);
    return !readOnly && this.implements(roleOfName(project.agents, agent.name));
  }

  /** When `agent`'s next mail is past its wake limit: how many dispatches it was woken for and the limit. */
  private overWakeLimit(agent: ResolvedAgent): { used: number; limit: number; subject: string } | undefined {
    const { project, state, runDir } = this;
    const next = pickMessages(project, agent, listUnread(project, agent.name));
    const first = next[0];
    if (!first) return undefined;
    const readOnly = wakeIsReadOnly(next.map((m) => ({ type: m.meta.type, playbook: m.meta.playbook, read_only: m.meta.read_only })));
    if (this.mayContinue(agent, readOnly)) return undefined;
    // Reviews always start fresh and a lead may be unable to continue: `max_rounds` bounds them, unless the setting was turned off.
    this.implements ??= implementationRoleFilter(project);
    if (agent.resumeAcrossMail && (readOnly || agent.name === project.lead || !this.implements(roleOfName(project.agents, agent.name)))) return undefined;
    // A person's follow-up is a new request, as it is for `max_rounds`; an automatic fix is not.
    const since = state.reopened?.filter((r) => !r.review_fix).at(-1)?.at;
    const woken = wokenDispatches(runDir, agent.name, { since, writableOnly: agent.resumeAcrossMail });
    const limit = freshWakeLimit(state.wake_exceptions, agent.name, since);
    return woken.has(first.meta.id) || woken.size < limit ? undefined : { used: woken.size, limit, subject: first.meta.subject };
  }

  /** The handoff text for `agent`'s new session. Throws when the run's records cannot be read. */
  private handoff(agent: string, reason: Extract<SessionPlan, { kind: "handoff" }>["reason"], waiting: Message[], ws: AgentWorkspace | undefined): string {
    const { project, state, runDir } = this;
    const base = this.leadSpace?.base ?? state.base_sha;
    let changedFiles: string[] = [];
    try {
      // An agent can rewrite its worktree's git files, so git only runs there pinned.
      if (ws || isGitRepo(project.dir)) {
        const diff = base ? (ws ? agentGit(ws, ["diff", "--name-only", base, "--"]) : git(project.dir, ["diff", "--name-only", base, "--"])) : "";
        changedFiles = [...new Set([...diff.split("\n").filter(Boolean), ...(ws ? workspaceStatusPaths(ws) : dirtyPaths(project.dir))])].sort();
      }
    } catch {
      // unreadable history: the reports still name the files
    }
    const journal = this.layout === "legacy" ? this.journal() : undefined;
    return handoffPrompt({
      runDir, agent, reason, changedFiles,
      // By file name too: a message id has no run in it, so the same question in two runs gets the same id.
      ...(journal ? { ownMail: (m: Message) => journal.byFile(path.basename(m.file))?.msg_id === m.meta.id } : {}),
      inboxRoot: project.paths.inboxRoot,
      steps: state.steps,
      handled: state.wakes.filter((w) => w.agent === agent && w.ok).map((w) => ({ round: w.round, subjects: w.handling.map((h) => h.subject) })),
      waiting: waiting.map((m) => ({ id: m.meta.id, type: m.meta.type, from: m.meta.from, subject: m.meta.subject })),
      taskMemory: project.agents[agent]?.memory.task,
      progress: state.recovery ? readRecovery(runDir).filter((r) => r.source === "progress").at(-1)?.data : undefined,
    });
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
      this.intent?.check(key, ws.dir, ws);
      changes = collectAgentChanges(ws, withTrailers(`agent-lyceum: changes by ${agent.name}`, undefined, trailers({ implementers: [who], runId: this.runId })));
      // A checkout run writes into the project checkout: nothing is applied once HEAD is not the task branch (it is the same refusal path as any blocked integration).
      const moved = this.checkoutMoved();
      if (moved) throw new Error(`${moved} Nothing was applied: ${agent.name}'s work is kept on its own branch.`);
      this.intent?.check(key, ws.dir, ws, changes);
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
    const failure = deliverOnce(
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
    this.intent?.link(failure.msg.meta.id, key, agent.name);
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


  private dependencyBlock?: string;
  private dependenciesChecked = false;

  private verificationTree() {
    const { project, leadSpace, runDir } = this;
    return {
      cwd: must(leadSpace, "dependency worktree").dir, workspace: leadSpace,
      home: runDir, repo: project.dir, projectRoot: project.paths.root,
    };
  }

  private pendingRepair() {
    const { state } = this;
    return state.pending_repair === undefined ? undefined :
      must(state.dependency_checks?.[state.pending_repair], "pending dependency verification");
  }

  private checkDependencies(initial: boolean) {
    const { project, state, leadSpace, runDir } = this;
    if (!leadSpace || this.wsMode !== "worktree" || project.solo !== "run" ||
        runAccess(state) === "read_only" || state.workflow?.name === "investigate" || this.evidence) return;
    this.dependenciesChecked = true;
    return dependencyGate({ ...this.verificationTree(),
      repairing: !!this.pendingRepair(),
      output: listAttempts(runDir).filter(a => a.status === "output_ready")
        .flatMap(a => {
          // Recovery can commit the claim while its attempt still says output_ready.
          const claim = loadClaim(runDir, a.claim_id);
          return claim.status === "output_ready" ? [a.id, ...claim.message_ids] : [];
        }),
      commands: project.verify?.commands.map(c => c.run) ?? [] }, initial);
  }

  /** After a batch (or, on resume, before the first one): revert guarded edits, route mail, detect done / lead failure. */
  private async settle(batch: ResolvedAgent[], results: WakeOutcome[], commitRecovered?: () => void): Promise<void> {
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
    // Keep output_ready intact. Recovery routes this exact batch only after
    // the approved lock is installed and the retained worktree passes preflight.
    if (state.rounds > 0 && !this.opts.signal?.aborted) {
      const repair = this.pendingRepair();
      if (repair && (!this.leadSpace || repair.run !== state.run_id || this.evidence || !project.verify?.commands.length)) {
        this.dependencyBlock = "Pending dependency verification changed. Restore the approved checks or obtain fresh verification approval.";
        this.endReason = "paused";
        return;
      }
      this.dependencyBlock = this.checkDependencies(false);
      if (this.dependencyBlock) {
        say(this.dependencyBlock);
        this.endReason = "paused";
        return;
      }
    }
    if (project.solo === "run" && state.rounds > 0) fault("dependencies:before-route");
    // Verdict-only correction is only for a never-reopened isolated run layout (stale-review-credit).
    const verdictRevisions = (state.reopened?.length ?? 0) === 0 && project.run?.layout === "run";
    this.intent?.assertCurrent();
    const route = routeOutboxes(project, this.routing(), verdictRevisions, this.intent?.root, this.intent?.pinTask);
    const pending = this.pendingRepair();
    if (pending && (!route.done || pending.done !== route.done.mailDigest ||
        pending.record.source !== sourceIdOf(route.done.from, route.done.file))) {
      this.dependencyBlock = "Pending dependency report changed. Restore the original report before resume.";
      this.endReason = "paused";
      return;
    }
    if (this.intent) for (const d of route.delivered) {
      const claim = claims.get(d.from);
      if (claim && d.type === "reply" && d.to === project.lead) this.intent.link(d.id, claim.id, d.from);
    }
    if (this.evidence?.requiresReplay()) {
      if (!route.done) throw Error("Missing final evidence mail for replay");
      if (doneContract(route.done.meta, route.done.body).outcome !== "completed")
        throw Error("Invalid final evidence outcome for replay");
    }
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
    // A spec or arbitration question must pause even if a premature done shares the batch.
    if (route.done && !project.solo && route.asks.some(a => {
      const parsed = parseAskBody(a.body);
      return a.from === project.lead && parsed.ok && parsed.questions.some(q => revisionQuestion(q.id));
    })) {
      rejectDone(route.done.file);
      route.done = undefined;
    }
    const acceptedBefore = state.workflow?.accepted.length;
    if (route.done && state.workflow && String(route.done.meta.outcome).trim().toLowerCase() === "completed") {
      const disposition = await this.settleWorkflowStage(route.done);
      if (disposition !== "final") route.done = undefined;
    } else if (route.done && state.workflow) {
      log("workflow-blocked", { stage: workflowStage(state.workflow), outcome: route.done.meta.outcome });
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
    // A solo agent that could not write `.git` may call finished work partial. Only the agent knows whether anything else is left, so it is
    // asked once and its next report stands: nothing here turns a report into `completed`.
    if (route.done && contract && contract.missing.length === 0 && contract.outcome !== "completed" && this.asksCommitBlock(route.done)) {
      const source = sourceIdOf(route.done.from, route.done.file);
      // Saved before the mail goes out, so a replay of the same file after a crash sends it back again instead of accepting it.
      state.commit_block = source;
      this.saveState();
      deliverOnce(project, this.journal(), `commit-block:${source}`, {
        from: "dispatcher",
        to: project.lead,
        type: "failure",
        subject: "The dispatcher commits your work",
        body: COMMIT_BLOCK_REPLY,
      });
      rejectDone(route.done.file);
      say(`  done report sent back to ${project.lead}: it could not commit, which the dispatcher does; asking whether anything else is left`);
      log("done-rejected", { gate: "commit-block", outcome: contract.outcome });
      route.done = undefined;
      contract = undefined;
    }
    let gateFailure: { note: string } | undefined;
    if (route.done && contract && contract.missing.length === 0 && contract.outcome === "completed") {
      const head = project.solo ? state.review_target?.head : undefined;
      const access = runAccess(state);
      if (access === "read_only" && state.review_url) state.review_version = checkVersion(state, project.dir);
      const why = hasReadOnlyAuthority(state) && access !== "read_only" ? "Read-only workspace changed or could not be confirmed."
        : state.review_version === "changed" ? "PR version changed. Review the new version."
        : state.review_version === "unknown" ? "Could not confirm the PR version."
        : head && (route.done.meta.review_head !== head || !isVerdict(route.done.meta.verdict))
        ? "The solo review verdict must name the pinned review_head."
        : this.completionBlock() ?? revisionProblem(teamRevisions(project), route.done.body, "done");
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
    if (state.skill_issue) gateFailure = { note: [state.skill_issue, gateFailure?.note].filter(Boolean).join(" ") };
    // Spec 27: a completed done that met the contract is judged by the project's verify commands (the contract came first).
    let verified: { record: VerifyRecord; cwd: string; failure?: { note: string } } | undefined;
    const completed = !state.skill_issue && route.done && contract && contract.missing.length === 0 && contract.outcome === "completed";
    let gate: ReturnType<NonNullable<typeof this.evidence>["begin"]> | undefined;
    if (this.evidence && completed && route.done) {
      fault("evidence:routed");
      if (this.opts.signal?.aborted) { this.endReason = "cancelled"; return; }
      gate = this.evidence.begin(state, route.done, sourceIdOf(route.done.from, route.done.file),
        await workingTreeHash(project, this.leadSpace), currentHead(project, this.leadSpace), this.leadSpace?.root ?? project.dir, this.leadSpace);
    }
    if (gate?.record) verified = { record: gate.record, cwd: this.leadSpace?.dir ?? project.dir };
    else if (route.done && completed && runAccess(state) !== "read_only" && project.verify && project.verify.commands.length > 0) {
      const v = await this.verifyDone(route.done, project.verify);
      if (v.kind === "repair") {
        this.dependencyBlock = v.note;
        this.endReason = "paused";
        say(v.note);
      } else if (v.kind === "cancelled") {
        // No verdict: the done stays in the outbox (routed again on resume); the rest of this settle still runs.
        route.done = undefined;
        contract = undefined;
        this.endReason = "cancelled";
      } else if (v.kind === "rejected") {
        route.done = undefined;
        contract = undefined;
      } else {
        if (v.kind === "passed") gate?.checkpoint(v.record);
        verified = v;
      }
    }
    this.noteTierIgnored(route);
    this.noteFlagIgnored("playbook", route.playbookIgnored);
    this.noteFlagIgnored("read_only", route.readOnlyIgnored);
    const askAccepted = this.handleAsks(route);
    for (const d of route.delivered) log("route", d);
    const handedOff = (from: string, t: SentTopic) => {
      const w = [...state.wakes].reverse().find((x) => x.agent === from);
      if (w) {
        // A recovered Solo wake may already have saved its done topic before
        // claim archival was interrupted. Keep verification live on replay.
        if (!batch.length && this.dependenciesChecked && t.type === "done" &&
            w.sent?.some(sent => sent.type === t.type && sent.to === t.to && sent.subject === t.subject)) return;
        w.sent ??= [];
        w.sent.push(t);
      }
    };
    for (const d of route.delivered) handedOff(d.from, { to: d.to, type: d.type, subject: d.subject });
    if (route.done) handedOff(route.done.from, { to: "(done)", type: "done", subject: route.done.subject });
    const publishSteps = this.checkpointRoutedSteps;
    this.checkpointRoutedSteps = undefined;
    if (route.steps) {
      state.steps = mergeSteps(state.step_base, route.steps);
      await publishSteps?.();
    }
    this.saveState();
    // Output is routed: only now is the input these wake-ups handled consumed.
    const ready = batch.flatMap(a => claims.get(a.name) ?? []);
    commitReadyBatch(runDir, ready, project.paths.inboxRoot, c => {
      const row = this.intentCalls.get(c.id);
      this.intentCalls.delete(c.id);
      if (row && (c.agent === project.lead
        ? (route.done && contract?.outcome === "completed" && !contract.missing.length) || state.workflow?.accepted.length !== acceptedBefore
        : route.delivered.some(d => d.type === "reply" && d.from === c.agent && d.to === project.lead)
          && !state.blocked_integrations?.some(b => b.agent === c.agent))) {
        try { closeIntentCall(runDir, row); } catch { log("context-call-unrecorded", {agent:c.agent,call:row.call,error:"missing phase receipt"}); }
      }
      claims.delete(c.agent);
      const att = attempts.get(c.agent);
      if (att) finishAttempt(runDir, att.id, "committed");
      attempts.delete(c.agent);
    });
    for (const w of route.warnings) {
      say(`  format warning: mail ${w.id} from ${w.from} lacks ${w.missing.join(", ")}`);
      log("format-warning", w);
    }
    for (const r of route.rejected) {
      say(`  rejected mail from ${r.from}: ${r.reason}`);
      log("rejected", r);
    }
    if (route.done) {
      // Like a live batch, consume the checked input before publishing the
      // final report. A stop while archiving it leaves the done file intact.
      if (this.dependenciesChecked) commitRecovered?.();
      if (this.dependencyBlock) return;
      const handoffIdx = sharedIndex(project);
      const nowShared = handoffIdx && this.sharedAtStart !== undefined ? readIndex(handoffIdx) : undefined;
      if (nowShared !== undefined && nowShared === this.sharedAtStart) {
        this.note(
          nowShared.trim()
            ? `shared-not-updated: the lead did not change the handoff notes (${handoffIdx}) in this segment; a follow-up will see them as they are.`
            : `shared-not-updated: the lead did not write handoff notes (${handoffIdx}) in this segment, so a follow-up will start without handoff notes.`,
        );
      }
      const { verdict, review_head: reviewHead } = route.done.meta;
      if (project.solo && !gateFailure && state.review_target && reviewHead === state.review_target.head && isVerdict(verdict)) {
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
      this.openPrRequested = !hasReadOnlyAuthority(state) && !state.wakes.at(-1)?.timeout_result && !this.evidence && !this.opts.isolated && route.done.meta.open_pr === true;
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
      const range = state.review_target && runAccess(state) === "read_only"
        ? `Review range: ${state.review_target.base}..${state.review_target.head} (\`${state.review_version ?? "pinned"}\`)\n\n` : "";
      const report = `# ${route.done.subject}\n\n**Outcome:** ${this.doneOutcome}${this.doneNote ? ` (${this.doneNote})` : ""}\n\n${range}${advisory}${route.done.body.trimEnd()}\n${verified ? `\n${verificationSection(verified.record, must(project.verify, "verify settings"), verified.cwd)}` : ""}`;
      if (this.evidence && resolved.outcome === "completed" && !gate) throw Error("Missing evidence gate");
      if (gate && (gate.tree !== await workingTreeHash(project, this.leadSpace) || gate.sha !== currentHead(project, this.leadSpace)))
        throw Error("Changed evidence tree");
      if (gate && this.opts.signal?.aborted) { this.endReason = "cancelled"; return; }
      if (gate && verified) this.saveState();
      const frozen = resolved.outcome === "completed" ? gate?.freeze(report, verified?.record) : undefined;
      if (frozen) {
        fault("evidence:intent");
        if (this.opts.signal?.aborted) { this.endReason = "cancelled"; return; }
        frozen.check();
      }
      if (state.workflow && resolved.outcome === "completed" && workflowFinal(state.workflow)) {
        const stage = must(workflowStage(state.workflow), "final workflow stage");
        const evidence = must(stageEvidence(state.workflow, route.done.body), "final workflow evidence");
        state.workflow.accepted.push({ stage, source: sourceIdOf(route.done.from, route.done.file), evidence });
        if (state.verify_done) state.verify_done.phase = "accepted";
        this.saveState();
        fault("workflow:final-accepted");
        log("workflow-transition", { stage, next: state.workflow.name === "investigate" ? "done" : "review" });
      }
      frozen?.accepted();
      if (frozen) {
        try {
          frozen.results(RESULT_FILE, this.leadSpace, () => this.saveState());
        } catch (error) {
          log("evidence-finalization-failed", { epoch: state.verify_done?.epoch, platform: process.platform,
            phase: frozen.phase(), ids: frozen.ids.slice(0, 32), reason: String(error).split("\n")[0]?.slice(0, 300) });
          throw error;
        }
      } else {
        if (state.solo_agent && verified?.record.passed) verified.record.response_digest = sha256Of(report);
        atomicWrite(path.join(runDir, RESULT_FILE), report);
        atomicWrite(path.join(runDir, `done-${(state.reopened?.length ?? 0) + 1}.md`), report);
      }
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
      const failures = results.filter(result => !result.ok && !result.cancelled);
      if (failures.every(result => result.quotaDueAt !== undefined)) {
        this.quotaDueAt = Math.max(...failures.map(result => result.quotaDueAt!));
      }
      this.endReason = failed.name === project.lead ? "lead_failed" : "agent_failed";
      return;
    }
  }

  /** Whether this solo report goes back once over a refused Git write. Only where the dispatcher commits the work itself (`finishLead`). */
  private asksCommitBlock(done: NonNullable<RouteResult["done"]>): boolean {
    const { state, project } = this;
    if (!project.solo || runAccess(state) === "read_only" || state.workflow?.readOnlyViolation) return false;
    if (!this.leadSpace && this.checkoutBranch() === undefined) return false;
    if (state.commit_block !== undefined && state.commit_block !== sourceIdOf(done.from, done.file)) return false;
    return mentionsCommitBlock(done.body);
  }

  private stagePin(source: string) {
    return path.join(this.runDir, "intent-stage-" + sha256Of(source) + ".json");
  }

  private stageProof(stage: { source: string; stage: string; evidence: string }, row: ContextCall) {
    if (row.agent !== this.project.lead || row.purpose !== "wake" || !row.request_sha256 ||
        !row.skill_tasks?.length || !row.skill_tasks.every(t => {
          const b = t.plan.semantic?.binding ?? t.plan.intent;
          return b?.runId === this.runId && b.phase === stage.stage &&
            b.instanceId === row.agent && b.runtime === row.runtime;
        })) return;
    return sha256Of(JSON.stringify([this.runId, stage.source, stage.stage, stage.evidence,
      row.call, row.at, row.agent, row.runtime, row.request_sha256, row.skill_tasks.map(t => t.plan.semantic?.proof ?? t.plan.intent?.fingerprint)]));
  }

  /** Persist the accepted stage before acknowledging its report; a replay delivers the same next-stage mail. */
  private async settleWorkflowStage(done: NonNullable<RouteResult["done"]>): Promise<"final" | "continue"> {
    const { state, project, runDir, log } = this;
    const w = must(state.workflow, "workflow");
    const source = sourceIdOf(done.from, done.file);
    const prior = w.accepted.find(e => e.source === source);
    const stage = workflowStage(w);
    const evidence = stageEvidence(w, done.body);
    const verifyReplay = state.verify_rejected?.includes(source) && !workflowFinal(w);
    if (prior && !stage && prior === w.accepted.at(-1)) return "final";
    let reason: string | undefined;
    if (!prior) {
      if (verifyReplay) reason = "Final verification rejected this report. Repeat the writing stage and final checks.";
      else if (w.readOnlyViolation) reason = `${w.readOnlyViolation}. Report blocked and inspect the checkout before a follow-up.`;
      else if (!stage || !evidence) reason = `Expected nonempty passing evidence for stage ${stage ?? "(finished)"}.`;
      else if (workflowFinal(w)) return "final";
      else if (stage === "reproduction" || stage === "baseline") {
        const verify = must(project.verify, "workflow verification settings");
        const out = await runVerify(verify, runDir, state.verify, {
          cwd: this.leadSpace?.dir ?? project.dir, project, workspace: this.leadSpace,
          access: { home: project.home, isolated: !!state.isolated, root: this.leadSpace?.root },
          signal: this.opts.signal, ...this.opts.verifyTiming,
        });
        if (out.cancelled) {
          this.endReason = "cancelled";
          return "continue";
        }
        const checks = out.commands.map(c => `${c.name}: exit=${c.exit}, log=${c.log}`).join("\n");
        log("workflow-verification", { stage, commands: out.commands });
        if (!checkStageVerification(stage, out.commands)) reason = `Configured verification did not establish ${stage}.\n${checks}`;
        else w.accepted.push({ stage, source, evidence: `${evidence}\nDispatcher verification:\n${checks}` });
      } else w.accepted.push({ stage, source, evidence });
      if (!reason) {
        // A pin alone cannot close a call. Recovery also requires the same
        // accepted stage in durable state and a unique recorded process.
        const claim = this.claims.get(done.from);
        const row = claim && this.intentCalls.get(claim.id);
        const proof = row && this.stageProof(w.accepted.at(-1)!, row);
        if (proof) atomicWrite(this.stagePin(source), proof);
        this.saveState();
        log("workflow-transition", { stage, next: workflowStage(w), source });
        fault("workflow:accepted");
      }
    }
    if (reason) log("workflow-blocked", { stage, reason, source });
    deliverOnce(project, this.journal(), `${verifyReplay ? "verify-reject" : "workflow"}:${source}`, {
      from: "dispatcher", to: project.lead, type: reason ? "failure" : "task",
      subject: reason ? "Workflow evidence rejected" : "Workflow stage accepted",
      body: `${reason ?? "Stage accepted."}\n\n${workflowPrompt(w)}`,
    });
    if (reason) rejectDone(done.file);
    else finishDone(done.file);
    return "continue";
  }


  /**
   * Run the project's verify commands on a completed `done` (spec 27). `passed`: accept; `exhausted`: accept as partial;
   * `rejected`: sent back to the lead (the done file is set aside); `cancelled`: no verdict, the done file stays in the outbox.
   * The commands are `project.verify` as loaded when this process started (project.yaml is not read again during a run).
   */
  private async verifyDone(done: NonNullable<RouteResult["done"]>, verify: VerifySettings): Promise<{ kind: "repair"; note: string } | { kind: "cancelled" } | { kind: "rejected" } | { kind: "passed" | "exhausted"; record: VerifyRecord; cwd: string; failure?: { note: string } }> {
    const { say, runDir, project, log, state } = this;
    const cwd = this.leadSpace?.dir ?? project.dir;
    const source = sourceIdOf(done.from, done.file);
    // The tree is hashed before any command runs; with the lead's worktree this uses the pinned git, never a bare one.
    const diffHash = await workingTreeHash(project, this.leadSpace, { signal: this.opts.signal });
    let input_digest: string | undefined;
    if (state.solo_agent && diffHash) {
      try {
        input_digest = inputDigest(collectRequirements(runDir, project.dir, diffHash).parts);
      } catch (error) {
        say(`  cannot bind verification to requirements: ${String(error)}`);
      }
    }
    const pending = this.pendingRepair();
    if (pending) {
      assertDoneMail(done, pending.done);
      const status = recheckProduct(this.verificationTree(), pending.gap);
      if (!diffHash) return { kind: "repair", note: "Cannot verify the pending worktree identity." };
      const before = evidenceDigest([pending.record.diff_hash, pending.record.input_digest, pending.record.commands_digest]);
      const after = evidenceDigest([diffHash, input_digest, evidenceDigest(verify.commands)]);
      if (status === "changed") {
        return { kind: "repair", note: "Dependency verification inputs changed. Restore the locked package, target and project approval before resume." };
      }
      const note = reviewRepairInputs(this.verificationTree(), pending.gap, before, after, status === "missing");
      if (note) return { kind: "repair", note };
      if (status === "missing") return { kind: "repair", note: repairNote(pending.gap) };
    }
    say(`  verifying ${project.lead}'s done: ${verify.commands.map((c) => c.name).join(", ")}`);
    if (this.evidence) assertDoneMail(done);
    const saved = state.wakes.at(-1)?.timeout_result;
    const assertSaved = () => {
      if (!saved) return;
      const ws = this.leadSpace;
      if (!ws || currentHead(project, ws) !== saved || workspaceDirty(ws) ||
          diffHash !== agentGit(ws, ["rev-parse", "HEAD^{tree}"])) {
        throw Error("Timeout result changed or snapshot unavailable. Inspect the saved worktree before continuing.");
      }
    };
    assertSaved();
    const correction = state.solo_agent && state.reopened?.at(-1)?.review_fix ? currentPlan(state) : undefined;
    if (correction) {
      correction.status = "verify";
      this.saveState();
    }
    const out = await runVerify(verify, runDir, state.verify, { cwd, project, workspace: this.leadSpace, access: { home: project.home, isolated: !!state.isolated, root: this.leadSpace?.root }, signal: this.opts.signal, ...this.opts.verifyTiming }, {
      sandbox: (name, applied) => log("sandbox", { role: "verify", command: name, applied }),
      start: (name) => log("verify-start", { name }),
      end: (c) => log("verify-end", { name: c.name, exit: c.exit, ms: c.ms, timed_out: c.timed_out, ...(c.error ? { error: c.error } : {}) }),
    });
    if (out.cancelled) {
      say("  verification cancelled: no verdict; the done report stays for the next resume");
      log("verify-cancelled", { source });
      return { kind: "cancelled" };
    }
    assertSaved();
    const record: VerifyRecord = {
      at: new Date().toISOString(), passed: out.passed, source,
      ...(diffHash ? { diff_hash: diffHash } : {}),
      commands: out.commands.map((result, i) => ({ ...result, command_digest: evidenceDigest(verify.commands[i]) })),
      ...(!state.solo_agent || input_digest ? { commands_digest: evidenceDigest(verify.commands) } : {}),
      ...(input_digest ? { input_digest } : {}),
    };
    const failedCheck = out.failed;
    if (this.dependenciesChecked && diffHash && state.solo_agent && !out.passed && failedCheck &&
        failedCheck.exit !== null && failedCheck.exit !== 0 && !failedCheck.timed_out && !failedCheck.error) {
      const gap = verificationGap(this.verificationTree(), out.tails[failedCheck.name] ?? "");
      if (gap) {
        assertDoneMail(done);
        record.commands_digest = evidenceDigest(verify.commands);
        this.state.dependency_checks ??= [];
        const checks = this.state.dependency_checks;
        this.state.pending_repair = checks.push({ run: state.run_id, done: done.mailDigest, gap, record }) - 1;
        fault("dependencies:before-repair");
        this.saveState();
        fault("dependencies:after-repair");
        return { kind: "repair", note: repairNote(gap) };
      }
    }
    if (pending && out.passed) {
      assertDoneMail(done, pending.done);
      const checked = recheckProduct(this.verificationTree(), pending.gap);
      if (checked === "missing" || checked === "changed" || diffHash !== await workingTreeHash(project, this.leadSpace))
        return { kind: "repair", note: "Dependency verification inputs changed during verification. Recheck and resume." };
    }
    delete this.state.pending_repair;
    if (state.solo_agent && !out.passed && out.failed) {
      const signal = failureSignal(out.tails[out.failed.name] ?? "");
      if (signal) record.selection_signal = signal;
      record.selection_key = rejectionKey(state.run_id, record);
    }
    if (state.recovery) saveVerification(runDir, state, record, currentHead(project, this.leadSpace));
    state.verify = [...(state.verify ?? []), record];
    if (out.passed) return { kind: "passed", record, cwd };
    const failed = must(out.failed, "failed verify command");
    const spec = must(verify.commands.find((c) => c.name === failed.name), "verify command");
    const counted = state.verify_rejected?.includes(source) ?? false;
    const used = state.verify_rejections ?? 0;
    const cmp = compareWithLastRejection({ source, fingerprint: must(failed.fingerprint, "failure fingerprint"), hash: diffHash, worktree: this.leadSpace !== undefined, records: state.verify, rejected: state.verify_rejected });
    const segment = state.reopened?.length ?? 0;
    const left = verify.max_rejections - used;
    const action = saved || correction ? "limit" : repeatAction(cmp, { counted, stoppedBefore: stoppedInSegment(state.verify, source, segment), left });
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
    // A failed final workflow check needs another writing stage before the read-only check can be repeated.
    const workflow = state.workflow;
    // Resume may reverify a report already persisted as the last accepted stage.
    if (workflow && !workflowStage(workflow) && workflow.accepted.at(-1)?.source === source) {
      workflow.accepted.pop();
    }
    if (workflow && workflow.name !== "investigate" && workflowFinal(workflow)) {
      const previous = workflow.accepted.pop();
      log("workflow-retry", { failed: failed.name, next: previous?.stage });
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
      if (this.resume?.instance_question) continue;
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
      if (parsed.ok && !project.solo && a.from === project.lead) {
        // --assume-defaults must never answer a question requiring explicit consent.
        for (const q of parsed.questions) if (revisionQuestion(q.id)) delete q.suggested;
      }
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
    if (state.workflow?.readOnlyViolation || hasReadOnlyAuthority(state)) return undefined;
    const checkoutBranch = this.checkoutBranch();
    if ((!this.leadSpace && checkoutBranch === undefined) || endReason === "waiting") return undefined;
    // Where the lead's work is and what it is called, for the notes: the recorded task branch for a checkout run.
    const where = this.leadSpace ? { branch: this.leadSpace.branch, dir: this.leadSpace.root } : { branch: must(checkoutBranch, "task branch"), dir: project.dir };
    try {
      const lead = project.agents[project.lead];
      const message = withTrailers(
        `agent-lyceum: ${project.lead}'s work for run ${runId}`,
        state.task_summary,
        trailers({ implementers: state.implementers, lead: lead ? this.workerRef(lead) : undefined, reviews: state.reviews, runId }),
      );
      const patch = path.join(runDir, "lead.patch");
      const rb = this.leadSpace ? finishLeadBranch(this.leadSpace, message, patch, state.base_ref) : finishCheckoutBranch(project.dir, where.branch, must(state.base_sha, "base_sha"), message, patch, undefined, state.base_ref);
      if (!rb) {
        // Nothing was committed: HEAD is not the task branch, so a commit would land on whatever it names now.
        this.note(`The work was not committed: ${checkoutHeadProblem(project.dir, where.branch) ?? `the project checkout is not on ${where.branch}`} It is still in ${where.dir}; no result branch is recorded.`);
        return undefined;
      }
      state.result_branch = rb;
      const verified = state.verify?.at(-1);
      if (state.solo_agent && this.dispatcherVerification?.passed && verified?.passed && verified.input_digest) verified.head = rb.head;
      log("lead-branch", { ...rb });
      say(rb.files ? `  work is on branch ${rb.branch} (${rb.files} file(s)); bring it into your repo with: git merge ${rb.branch}` : `  ${rb.branch}: no file changes`);
      return rb;
    } catch (e) {
      if (e instanceof PendingRuntimeScratch && state.outcome === "completed") {
        state.outcome = "partial";
        state.outcome_note = e.message;
      }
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
    if (project.solo && project.pipeline.enabled) return skip("the solo pipeline reviews the delivery first; open the pull request after the review passes.");
    if (endReason !== "done" || outcome !== "completed") return skip(`the run did not end completed (${endReason}, outcome ${outcome}).`);
    const checkout = state.workspace_mode === "checkout";
    const branchName = this.leadSpace?.branch ?? state.task_branch;
    if (!rb) {
      if (!this.leadSpace && !checkout) return skip(`this run works directly in ${this.project.dir} (not a git repo with a commit), so there is no branch to push.`);
      return skip(`the work could not be committed on ${branchName ?? "the task branch"}.`);
    }
    if (project.solo) {
      const policy = runPolicy(project, state, runDir);
      if (policy.intent === "unknown" || policy.required) return skip("resolve Solo review policy and check the independent review gate before opening a pull request.");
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
    const mustReconcile = (prior: AttemptRecord) => {
      // Only persisted isolation can establish the scope of a legacy attempt.
      // Today's invoker and capabilities cannot attest to a previous invocation.
      return prior.timeout_pending || needsReconciliation(prior, !this.state.isolated);
    };
    const rec = recoverRunMail(runDir, {
      inboxRoot: project.paths.inboxRoot,
      outboxOf: (agent) => outboxDir(project, agent),
      onUnreadableClaim: name => log("draft_skip", { path: "mail/claims/" + name, reason: "metadata_unreadable" }),
      checkDraftAttempt: prior => {
        // Recovery converts an interrupted attempt to failed. Check that same
        // disposition before any write, even if its claim can no longer be read.
        if (!mustReconcile(prior.status === "started" ? { ...prior, status: "failed" } : prior)) return;
        log("recovery_blocked", { agent: prior.agent, attempt: prior.id, reason: "external_unconfirmed" });
        throw new Error(replayWarning(prior.id, !!prior.timeout_pending));
      },
    });
    for (const prior of listAttempts(runDir)) {
      if (!mustReconcile(prior)) continue;
      const claim = loadClaim(runDir, prior.claim_id);
      if (claim.status === "abandoned") this.unresolvedEffects.set(prior.id, { claim, timeout: !!prior.timeout_pending });
    }
    for (const i of rec.interrupted) {
      if (this.unresolvedEffects.has(i.attempt.id) && !i.attempt.timeout_pending) {
        this.note(i.attempt.id + " was interrupted. External effects are unconfirmed. Automatic replay is blocked.");
        continue;
      }
      if (i.attempt.timeout_pending) {
        this.note(i.attempt.id + " timed out before acknowledgement. Check external effects before retrying.");
        continue;
      }
      this.note(
        `${i.attempt.agent} attempt ${i.attempt.n} was interrupted${i.parked.length ? `; ${i.parked.length} output file(s) set aside in ${path.join("mail", "attempts", i.attempt.id, "outbox")}` : ""}. ` +
          `Local edits were not rolled back: check for local side effects before continuing.`,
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
    for (const c of rec.abandoned) {
      if ([...this.unresolvedEffects.values()].some(p => p.claim.id === c.id)) continue;
      say(`  ${c.agent}'s unfinished wake-up is redone: its ${c.message_ids.length} message(s) stay unread`);
    }
    let consumed = false;
    const consume = () => {
      if (consumed) return;
      this.consumeRecovered(rec.ready);
      consumed = true;
    };
    await this.settle([], [], consume);
    if (!this.dependencyBlock) consume();
  }

  private consumeRecovered(ready: ClaimRecord[]) {
    const { runDir, project, runId, log } = this;
    // Wake-ups that had finished before the crash: their output is routed now, so their input is consumed.
    // Skip append is after commitClaim completes (spec 33 T6): a kill between committed and append leaves a gap.
    commitReadyBatch(runDir, ready, project.paths.inboxRoot, c => {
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
    });
  }


  async run(): Promise<RunSummary> {
    if (this.resume) await this.recover();
    this.bindNote = this.bindMismatch();
    if (this.bindNote) this.note(this.bindNote);

    const { say, runId, runDir, wsMode, log, state, opts } = this;
    let project = this.project;
    let dependencyBlock = this.dependencyBlock;
    if (project.solo === "run" && state.rounds === 0 &&
        !hasReadOnlyAuthority(state) && state.workflow?.name !== "investigate" &&
        !opts.signal?.aborted && !this.endReason) {
      const problem = this.checkDependencies(!!project.verify?.commands.length);
      const check = project.verify?.commands.length
        ? dependencyPreflight(this.leadSpace?.dir ?? project.dir, project.verify.commands.map(c => c.run)) : { block: undefined, warning: undefined };
      if (problem) check.block = [check.block, problem].filter(Boolean).join(" ");
      if (check.warning) this.note(check.warning);
      if (check.block) {
        dependencyBlock = check.block;
        say(check.block);
        this.endReason = "paused"; // Keep the initial task unread for an ordinary resume.
      }
    }
    // When the lead was the last one woken and left every mailbox empty without a `done`, remind it once instead of ending silently.
    let leadWasLast = false;
    let nudged = false;
    while (!this.endReason) {
      if (opts.signal?.aborted) {
        this.endReason = "cancelled";
        break;
      }
      if (!this.instanceChoice && Object.values(state.instances?.roles ?? {}).some(slots => slots.length > 1) && !this.ensureInstanceChoice()) break;
      this.assignHeld();
      if (this.endReason) break;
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
      if (pauseRequested(runDir, state)) {
        this.endReason = "paused";
        break;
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
      const over = batch.flatMap((a) => {
        const o = this.overWakeLimit(a);
        return o ? [{ agent: a.name, ...o }] : [];
      });
      if (over.length) {
        for (const o of over) {
          this.note(
            `${o.agent} was already woken for ${o.used} dispatch(es); its limit is ${o.limit} because this work starts a new session for each mail. "${o.subject}" is still unread and nothing was skipped. ` +
              `To allow one more: agent-lyceum resume ${runId} -p ${project.name} --allow-wakes ${o.agent}=1 --reason "<why>"`,
          );
        }
        log("wake_limit", { agents: over });
        this.overLimit = over.map((o) => `${o.agent} (${o.used} of ${o.limit})`).join(", ");
        this.endReason = "wake_limit";
        break;
      }
      if (state.rounds > 0) {
        dependencyBlock = this.checkDependencies(false);
        if (dependencyBlock) {
          say(dependencyBlock);
          this.endReason = "paused";
          break;
        }
      }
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
      dependencyBlock = this.dependencyBlock;
      if (!this.endReason && opts.signal?.aborted) this.endReason = "cancelled";
    }

    const endReason = must(this.endReason, "end reason");
    let { outcome, note: outcomeNote } = endOutcome(endReason, endReason === "done" ? { outcome: this.doneOutcome ?? "partial", note: this.doneNote } : undefined, this.failure, this.overLimit);
    if (endReason === "paused" && state.skill_issue) outcomeNote = state.skill_issue + "，請排除原因後續跑。";
    if (dependencyBlock) {
      outcome = "blocked";
      outcomeNote = dependencyBlock;
    }
    state.end_reason = endReason;
    delete state.pause_epoch;
    state.outcome = outcome;
    state.outcome_note = outcomeNote;
    state.verification = this.doneVerification;
    state.ended_at = new Date().toISOString();
    if (this.quotaDueAt && !state.quota_resume && !opts.signal?.aborted &&
        (!state.max_rounds || state.rounds < state.max_rounds)) {
      state.quota_resume = { runId, dueAt: new Date(this.quotaDueAt).toISOString(), limit: 1, status: "pending" };
      log("quota_wait_start", state.quota_resume);
    }
    // Evidence runs already finalized their tested tree under the lease.
    const resultBranch = this.evidence || dependencyBlock ? undefined : this.finishLead(endReason);
    outcome = state.outcome;
    outcomeNote = state.outcome_note;
    if (state.recovery) record(runDir, "end", String(state.rounds) + ":" + state.ended_at, { round: state.rounds, head: state.result_branch?.head }, {
      endReason, outcome, steps: state.steps, result: state.result_branch, next: endReason !== "done" ? "resume" : outcome === "completed" && project.pipeline.reviewer && runAccess(state) !== "read_only" ? "review" : "stop",
    });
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
