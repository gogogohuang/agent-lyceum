#!/usr/bin/env node
import { runAccess } from "./readonly-run.js";
import { dependencyConsent } from "./dependency-install.js";
import { requestPause } from "./run-pause.js";
import { withRecoveredModels } from "./recovery-models.js";
import { previewDrafts } from "./draft-preview.js";
import { pinnedProject, reviewPreflight } from "./solo-delivery.js";
import { readObservations } from "./eval-observations.js";
import { checkRecovery } from "./recovery.js";
import { policyDigest } from "./recovery-wake.js";
import { diagnosticJson, maskCredentials } from "./redaction.js";
import { checkRunAccess } from "./isolation-policy.js";
import { requireRuntimeAccess } from "./runtime-access.js";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Command, Option } from "commander";
import { ConfigError, findProjectForCwd, flattenResolved, listProjects, loadGlobal, resolveProject, resolveProjectWithSources, type ResolvedProject, type SourceInfo } from "./config.js";
import { openInEditor, prepareAnswers } from "./ask-answer.js";
import { reviewedTidy } from "./reviewed-tidy.js";
import { undoReuse } from "./tidy-change.js";
import { restoreMemory, tidyMemory, tidyStamp, type Layer } from "./memory-tidy.js";
import { describeProposals, pendingProposals } from "./proposals.js";
import { fromPr } from "./proposals-from-pr.js";
import { collectFacts, gateWithFacts } from "./review-facts.js";
import { exportRun } from "./export-run.js";
import { submitReview } from "./review-submit.js";
import { createRunLog } from "./run-log.js";
import { runPipelineReview } from "./solo-pipeline-run.js";
import { reviewProposals } from "./proposals-review.js";
import { RESULT_FILE, runTeam, type RunSummary } from "./dispatcher.js";
import { executeRunCleanup, parseAge, planMergedCleanup, planRunCleanup } from "./run-cleanup.js";
import { diagnoseProject, formatDoctor, preflightRuntimes, runtimesUsed } from "./doctor.js";
import { acquireProjectLock, forceUnlock, inspectRunLock, listRunLocks, listUnreadableRunLocks, LOCK_FILE, lockForPlan, lockHolderAlive, type ProjectLease } from "./project-lock.js";
import { assertCheckoutResumable, borrowsCheckout, checkoutBlockedNow, currentCheckoutRef, planWorkspace, requireTeamWorktrees, toLeadWorktree, type WorkspacePlan } from "./worktree.js";
import { defaultSleep } from "./fallback.js";
import { pendingQuota } from "./quota-resume.js";
import { saveRunState, loadRunState, newRunId, outcomeOf, pickRunName, resolveRun, roundsLabel, runLabel, slugify, uniqueName, type RunRef, type RunState } from "./run-store.js";
import { printRun } from "./run-print.js";
import { exitCodeForOutcome, RUNTIMES, type Runtime } from "./schema.js";
import { absPath, assertName, NAME_RE, PathUsageError, projectPaths, resolveHome } from "./paths.js";
import { applySimplePreset, detectEnvironment, planSimplePreset, type SimpleOptions } from "./simple-preset.js";
import { removeProject } from "./scaffold.js";
import { buildRunReport, buildStatusReport, buildTaskListReport, formatMonitor, formatRunDetail, formatStatusWithLog, formatTaskList, latestUnfinishedRun, listRuns, reopenCandidates, eligibleReviewRecovery, runIsAlive } from "./status.js";
import { lintTaskContent, prepareTask, readTaskFile, taskMessageBody } from "./task.js";
import { DETACHED_DIR, launchDetached, refusal, reserveRunName, takeDetachChild, type DetachChild, type FailInfo } from "./detach.js";
import { callAgent, callProject, callsDir, resolveCallAgent } from "./call.js";
import { formatEnforcement, validateProject } from "./validate.js";
import { must } from "./assert.js";
import { newRoundOverride, parseMaxRounds, roundLimit, type MaxRoundsRequest } from "./round-limit.js";
import { parseAllowWakes } from "./session-continuity.js";
import { runMonitor } from "./monitor-lifecycle.js";
import { watchCliCode, WATCH_RESTART_EXIT, WATCH_RESTART_MESSAGE } from "./code-change.js";
import { packageRootFrom } from "./package-layout.js";
import { probeHealth, runAttachedWeb } from "./web-attach.js";
import { createStatusWatcher } from "./status-watch.js";
import { LAUNCH_PPID, startedByWrapper, watchParent } from "./parent-watch.js";
import { assertResumeRoster, selectSoloAgent, onlyAgent, soloProject } from "./solo.js";
import { DEMO_PROJECT, DEMO_TASK, defaultDemoDir, detectRuntime, prepareDemo } from "./demo.js";
import { claudeQuota, codexQuota, cursorQuota, type QuotaReport } from "./quota.js";
import { summarizeProgress } from "./summarize.js";
import { assertDecisionWriteChain, assertLiveReportMatches, assertReportBackup, reportHasDecisions, saveRunDecisions } from "./decision-log.js";
import { createConsoleDeps } from "./web-console.js";
import { evaluateSelection, formatSelection, parseCases } from "./context-accuracy.js";
import { buildSoloReport, formatSolo } from "./eval-solo.js";
import { changePoints, loadEvalRuns, windows } from "./eval-metrics.js";
import { formatChanges, formatTrend } from "./eval-report.js";
import { buildContextAudit, formatContextAudit } from "./eval-context.js";
import { aggregateWakeMetrics, formatWakes, pickEvalRunById, takeRecentRuns } from "./eval-wakes.js";
import { evalJsonExtras } from "./eval-view.js";
import { buildTaskReport, formatTasks, loadTaskLedger } from "./eval-tasks.js";
import { ledgerPath } from "./review-ledger.js";

const program = new Command();
program
  .name("agent-lyceum")
  .version(JSON.parse(fs.readFileSync(path.join(packageRootFrom(import.meta.url), "package.json"), "utf8")).version)
  .description("Configure and run a team of Claude Code / Codex agents with scoped context and file mailboxes.")
  .option("--home <dir>", "v1 data Home");

const home = () => resolveHome(program.opts().home);

/** The web page asks Cursor for its allowance only when some project's agents or fallbacks run on Cursor. */
function anyProjectUsesCursor(dir: string): boolean {
  return listProjects(dir).some((item) => {
    try {
      return runtimesUsed(resolveProject(dir, item.name), true).includes("cursor");
    } catch {
      return false;
    }
  });
}

/** This process is the background half of `--detach`: how its start went is reported to the caller. */
const detachChild: DetachChild | undefined = takeDetachChild();
/** This process is the caller's half of `--detach --json`: a failure is one JSON object on stdout. */
let jsonFailure: { home: string; project: string | null } | undefined;

function fail(msg: string, code = 1, info?: FailInfo): never {
  detachChild?.failed(msg, info);
  if (jsonFailure) console.log(JSON.stringify(refusal(jsonFailure, { code: info?.code ?? "start_failed", message: msg })));
  else console.error(msg);
  process.exit(code);
}

function loadProject(projectOpt: string | undefined): ResolvedProject {
  const h = home();
  let name = projectOpt;
  if (name) assertName("project", name);
  if (!name) {
    name = findProjectForCwd(h, process.cwd());
    if (!name) {
      const known = listProjects(h);
      fail(
        `No project given and the current directory is not inside a registered project.\n` +
          (known.length
            ? `Registered projects:\n${known.map((p) => `  ${p.name}  ->  ${p.dir}`).join("\n")}\nUse --project <name>.`
            : `No projects registered. Use: agent-lyceum project add <name> --dir <repo>`),
        1,
        { code: "not_registered" },
      );
    }
  }
  if (!fs.existsSync(path.join(projectPaths(h, name).root, "registration.json"))) fail(`Project "${name}" is not registered in ${h}.`, 1, { code: "not_registered" });
  return resolveProject(h, name);
}

type PresetFlags = SimpleOptions & { preset?: string; dir?: string; dryRun?: boolean; json?: boolean };

function presetOptions(command: Command): Command {
  // Commander may reject a value before parsing a trailing --json.
  if (process.argv.slice(2).includes("--json")) {
    command.configureOutput({ outputError: message => console.log(JSON.stringify({ error: { code: "usage", message: message.trim() } })) });
  }
  return command
    .addOption(new Option("--preset <preset>", "set up a project").choices(["simple", "managed"]))
    .addOption(new Option("--developer <runtime>", "runtime for the developer").choices(["codex", "claude-code"]))
    .addOption(new Option("--reviewer <runtime>", "reviewer runtime (may match developer, defaults to another available runtime) or none").choices(["codex", "claude-code", "none"]))
    .option("--approve-local-commit <sha>", "pin managed npm verification to the inspected full local HEAD commit")
    .option("--accept-runtime-access", "accept provider access without read isolation")
    .option("--dry-run", "show the simple preset plan without writing")
    .option("--json", "print the simple preset result as JSON");
}

async function simpleSetup(opts: PresetFlags, name?: string): Promise<void> {
  const print = (data: object) => console.log(JSON.stringify(data, null, opts.json ? undefined : 2));
  try {
    const validated = home();
    const rawHome = program.opts().home ?? process.env.AGENT_LYCEUM_DATA_HOME ?? validated;
    const detected = await detectEnvironment(rawHome, opts.dir ?? process.cwd());
    const plan = planSimplePreset(detected, { managed: opts.preset === "managed", approveLocalCommit: opts.approveLocalCommit, name: name ?? opts.name, developer: opts.developer, reviewer: opts.reviewer, acceptRuntimeAccess: opts.acceptRuntimeAccess });
    if (opts.dryRun) return print(plan);
    if (plan.error) {
      process.exitCode = 1;
      return print(plan);
    }
    print({ ...plan, ...applySimplePreset(plan) });
  } catch (e) {
    process.exitCode = 1;
    print({ error: { code: e instanceof PathUsageError ? "usage" : "setup_failed", message: (e as Error).message } });
  }
}

const init = program
  .command("init")
  .description("Register a v1 project with bundled roles")
  .option("-y, --yes", "do not ask for confirmation of the home path")
  .option("--dir <repo>", "repository for the simple preset (default: current directory)")
  .option("--name <project>", "project name for the simple preset (default: repository name)")
  .action(async (opts: PresetFlags) => simpleSetup(opts));
presetOptions(init);

const project = program
  .command("project")
  .summary("List registered projects, or add / remove one")
  .description("Without a subcommand, list the registered projects.\n\nSubcommands:\n  - add <name> --dir <repo>: register a project\n  - remove <name> [--purge]: unregister one")
  .action(() => {
    const list = listProjects(home());
    if (!list.length) console.log("No projects registered.");
    for (const p of list) console.log(`${p.name}  ->  ${p.dir}`);
  });
project
  .command("add <name>")
  .description("Register a v1 project")
  .requiredOption("--dir <repo>", "the repo agents will work in")
  .action(async (name: string, opts: PresetFlags) => simpleSetup(opts, name));
// The web coverage guard needs `project` to start its own statement, so the options are added afterwards.
presetOptions(project.commands.find(c => c.name() === "add")!);
project
  .command("remove <name>")
  .description("Unregister a project (keeps its context unless --purge)")
  .option("--purge", "also delete all of the project's context")
  .action((name: string, opts: { purge?: boolean }) => {
    try {
      assertName("project", name);
      console.log(removeProject(home(), name, !!opts.purge));
    } catch (e) {
      fail((e as Error).message);
    }
  });

/** Print the configuration problems and stop on an error. */
function requireValid(pr: ResolvedProject): void {
  const res = validateProject(pr);
  for (const i of res.issues) console.error(`${i.level === "error" ? "ERROR" : "warn "}  ${i.message}`);
  if (res.ok) return;
  const text = "Configuration is invalid; fix the errors above (see `agent-lyceum doctor`).";
  // The caller of a detached start does not see the lines above.
  detachChild?.failed([text, ...res.issues.filter((i) => i.level === "error").map((i) => i.message)].join("\n"), { code: "config_invalid" });
  console.error(text);
  process.exit(1);
}

interface DetachFlags {
  project?: string;
  name?: string;
  detach?: boolean;
  json?: boolean;
  answer?: boolean;
  edit?: boolean;
  waitQuota?: boolean;
  cancelQuota?: boolean;
}

/** `run|resume --detach --json`: start the command in the background and exit with its receipt. Returns when this process has to do the work itself. */
async function detachIfAsked(command: "run" | "resume", opts: DetachFlags, query?: string): Promise<void> {
  if (detachChild || (!opts.detach && !opts.json)) return;
  if (!opts.json) fail("--detach needs --json.");
  jsonFailure = { home: home(), project: opts.project ?? null };
  const usage = (msg: string) => fail(msg, 1, { code: "usage" });
  if (!opts.detach) usage("--json needs --detach.");
  if (command === "resume" && (!query || !NAME_RE.test(query))) usage("Detached resume requires a run id or name.");
  if (opts.answer && opts.edit !== false) usage("--answer opens an editor, which a detached process has no terminal for: edit ask-reply.md, then resume without --answer.");
  if (opts.waitQuota || opts.cancelQuota) usage("--wait-quota and --cancel-quota do not go with --detach: they hold no run lock, so nothing can be confirmed.");
  const pr = loadProject(opts.project);
  jsonFailure.project = pr.name;
  const target = command === "resume" && query ? findRun(pr, query).state : undefined;
  const { receipt, exitCode } = await launchDetached({
    command,
    home: home(),
    project: pr.name,
    root: pr.paths.root,
    name: opts.name ?? target?.name,
    resumeId: target?.run_id,
    cliFile: fileURLToPath(import.meta.url),
    stateMissing: (runId) => fs.lstatSync(path.join(pr.paths.runs, runId, "state.json"), { throwIfNoEntry: false }) === undefined,
    readRun: (runId) => {
      try {
        const dir = path.join(pr.paths.runs, runId);
        const state = loadRunState(dir);
        const r = buildRunReport({ dir, state }, pr, { detail: false });
        return { run_id: r.run_id, name: r.name ?? null, mode: r.solo_agent ? "solo" : "team", agent: r.solo_agent ?? pr.lead, state: r.state, ...(r.outcome ? { outcome: r.outcome } : {}), ...(r.quota_due_at ? { quota_due_at: r.quota_due_at } : {}) };
      } catch {
        return undefined; // not there yet
      }
    },
  });
  console.log(JSON.stringify(receipt));
  process.exit(exitCode);
}

// A default signal exit skips the exit hook that kills detached probe groups.
async function probeRuntimes(pr: ResolvedProject) {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const cancel = () => process.exit(130);
  for (const signal of signals) process.on(signal, cancel);
  try {
    return await preflightRuntimes(pr);
  } finally {
    for (const signal of signals) process.off(signal, cancel);
  }
}

/** Ask the runtime CLIs what they support: refuse to start when something the team needs is explicitly missing, warn when unknown. */
async function preflight(pr: ResolvedProject, known: readonly string[] = []): Promise<void> {
  const blockers = [...known];
  try {
    requireRuntimeAccess(pr.home);
  } catch (error) {
    fail([...blockers, (error as Error).message].join("\n"));
  }
  const r = await probeRuntimes(pr);
  for (const w of r.warnings) console.error(`warn   ${w}`);
  if (r.errors.length) blockers.push(...r.errors.map(e => `ERROR  ${e}`), "Fix the above (see `agent-lyceum doctor`).");
  if (blockers.length) fail([...new Set(blockers)].join("\n"));
}

/** The run a user typed: full id, name or unique prefix. Exits with the candidates when it is unknown or ambiguous. */
function findRun(pr: ResolvedProject, query: string): RunRef {
  if (!query.trim()) return fail("Give a run id or name (see `agent-lyceum status --task-list`).");
  assertName("run", query);
  const r = resolveRun(listRuns(pr, Infinity), query);
  if (r.ok) return r.run;
  if (r.reason === "none") return fail(`Run "${query}" not found in ${pr.paths.runs}. List runs with: agent-lyceum status --task-list`, 1, { code: "run_not_found" });
  const list = r.candidates.map((c) => `  ${c.state.name ?? "(no name)"}  ${c.state.run_id}  ${c.state.task_summary}`).join("\n");
  return fail(`"${query}" matches several runs:\n${list}\nGive more of the name or id.`, 1, { code: "ambiguous_run" });
}

/** A lock refusal says who holds it; a file system error (it has a `code`) is not a conflict. */
const lockFailure = (e: unknown): FailInfo | undefined => ((e as NodeJS.ErrnoException).code === undefined ? { code: "lock_conflict" } : undefined);

/** Take the lock of one run, or exit with the reason. `checkout`: the run works in the project checkout, so only one may be active. `exclusive`: it needs the whole project (memory tidy). */
function takeLock(pr: ResolvedProject, runId: string, opts: { checkout?: boolean; exclusive?: boolean; reason?: string } = {}): ProjectLease {
  try {
    return acquireProjectLock(pr.paths.root, runId, { checkout: opts.checkout, exclusive: opts.exclusive, dir: pr.dir, reason: opts.reason });
  } catch (e) {
    return fail((e as Error).message, 1, lockFailure(e));
  }
}

/** Lock for a new run. One that means to borrow the project checkout falls back to a worktree when the checkout is busy or no longer fit; the reason goes to stderr. */
function takeNewRunLock(pr: ResolvedProject, runId: string, intended: WorkspacePlan): { lease: ProjectLease; plan: WorkspacePlan } {
  if (!borrowsCheckout(intended)) return { lease: takeLock(pr, runId, { checkout: !intended.leadWorktree, reason: intended.reason }), plan: intended };
  try {
    const r = lockForPlan(
      intended,
      (checkout) => acquireProjectLock(pr.paths.root, runId, { checkout, dir: pr.dir, reason: "it borrows the project checkout" }),
      () => checkoutBlockedNow(pr.dir, intended) === undefined,
      () => checkoutBlockedNow(pr.dir, intended) ?? "it is in use by another run", // goes on the plan; the session logs it once its state exists
    );
    if (r.plan.lockFallback !== undefined) console.error(`The project checkout cannot be borrowed (${r.plan.lockFallback}); this run works in its own worktree.`);
    return r;
  } catch (e) {
    return fail((e as Error).message, 1, lockFailure(e));
  }
}

/**
 * Ctrl-C (or SIGTERM) stops the run cleanly: the first signal cancels it (agents are killed, unread mail is kept,
 * the lock is released, exit code 130); a second one quits at once.
 * Started through a launcher that does not relay SIGHUP (npx, npm exec, tsx), the launcher exiting counts as that
 * first signal: otherwise closing the terminal would leave this process running on its own (spec 21). Not with `--detach`: its launcher always exits.
 */
function cancelOnSignals(): { signal: AbortSignal; dispose: () => void } {
  const ac = new AbortController();
  let seen = 0;
  const handler = (name: string) => () => {
    if (++seen === 1) {
      console.error(`\n${name}: stopping the run (running agents are being stopped; unread mail is kept). Press Ctrl-C again to quit at once.`);
      ac.abort();
    } else process.exit(130);
  };
  const onParentGone = () => {
    if (seen > 0) return; // already stopping
    seen = 1;
    // stderr may be a dead terminal or pipe: console.error would throw EPIPE/EIO there
    try {
      fs.writeSync(2, "\nLauncher exited (parent process gone): stopping the run (running agents are being stopped; unread mail is kept).\n");
    } catch {}
    ac.abort();
  };
  const onInt = handler("Interrupted");
  const onTerm = handler("Terminated");
  const onHup = handler("Hung up");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("SIGHUP", onHup); // the terminal went away
  const stopWatch = !detachChild && startedByWrapper() ? watchParent(onParentGone, { startPpid: LAUNCH_PPID }) : () => {};
  return { signal: ac.signal, dispose: () => {
      stopWatch();
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      process.off("SIGHUP", onHup);
    },
  };
}

/** Signal handling of a run that ended on a quota reset, kept for the wait that follows: a signal in between must cancel the wait. */
let quotaSignals: ReturnType<typeof cancelOnSignals> | undefined;

/** The run stopped: stop handling signals, unless it now waits for a quota reset. */
function endRunSignals(cancel: ReturnType<typeof cancelOnSignals>, runDir: string): void {
  try {
    if (pendingQuota(loadRunState(runDir))) {
      quotaSignals = cancel;
      return;
    }
  } catch {
    // no readable state: nothing to wait for
  }
  cancel.dispose();
}

function reportRun(summary: RunSummary, runDir: string): never {
  printRun(summary, runDir);
  process.exit(exitCodeForOutcome(summary.outcome));
}

const firstLine = (t: string): string => t.trim().split("\n")[0]!.trim();

/** Take the lock and continue a run; the lock is released when it stops (also when it stops because it waits for answers). */
async function continueRun(pr: ResolvedProject, dir: string, runId: string, followup?: { text: string }, reviewLease?: ProjectLease, expected?: RunState, allowWakes?: { agent: string; extra: number; reason: string }, maxRounds?: MaxRoundsRequest, localReceipt?: string, selectionEvidence?: string, approveDependencies?: string): Promise<RunSummary> {
  const planned = loadRunState(dir);
  // Where the run works is decided (from its state) before the lock is taken, and handed to the session as is.
  const plan = planWorkspace(pr, planned);
  const lease = reviewLease ?? takeLock(pr, runId, { checkout: !plan.leadWorktree, reason: "it was started without its own worktree" });
  const cancel = cancelOnSignals();
  try {
    // Read the state again under the lock: another process may have changed it while we were checking.
    const state = loadRunState(dir);
    if (expected && (state.run_id !== expected.run_id || state.ended_at !== expected.ended_at ||
        state.rounds !== expected.rounds || state.end_reason !== expected.end_reason ||
        pendingQuota(state)?.dueAt !== pendingQuota(expected)?.dueAt)) {
      throw new Error("Run changed while preparing resume; refusing a duplicate wake.");
    }
    if (state.lead_workspace !== planned.lead_workspace || state.workspace_mode !== planned.workspace_mode) {
      throw new Error(`Run ${runId} changed while it was starting (where it works was ${planned.lead_workspace ? "its own worktree" : planned.workspace_mode ?? "unset"}, now ${state.lead_workspace ? "its own worktree" : state.workspace_mode ?? "unset"}); try again.`);
    }
    // Under the lock, so the starter that may still hold it is never raced: an unsent start is taken back here, a started run must still be on its branch.
    if (state.workspace_mode === "checkout") assertCheckoutResumable(pr.dir, dir, state);
    if (approveDependencies !== undefined) {
      try {
        dependencyConsent(dir, pr.paths.root, pr.dir, approveDependencies);
      } catch {
        throw new Error("No matching dependency request. Inspect the paused run again.");
      }
    }
    console.log(`Project ${pr.name} — repo ${pr.dir}`);
    if (followup) console.log(`Reopening run ${runLabel(state)} (follow-up ${(state.reopened?.length ?? 0) + 1}): ${firstLine(followup.text)}`);
    else console.log(`Resuming run ${runLabel(state)} (${state.end_reason ?? "interrupted"}) at round ${roundsLabel(state.rounds, maxRounds?.value ?? roundLimit(state, pr.dispatcher.max_rounds))}: ${state.task_summary}`);
    return await runTeam({ project: pr, resume: state, evidenceLease: state.schema_version === 6 ? lease : undefined, plan, runDir: dir, signal: cancel.signal, onStarted: () => detachChild?.started(runId), followup, reviewFix: !!reviewLease, allowWakes, maxRounds, localReceipt, selectionEvidence });
  } finally {
    endRunSignals(cancel, dir);
    if (!reviewLease) lease.release();
  }
}

const interactive = (): boolean => !!process.stdin.isTTY && !!process.stdout.isTTY;

function printWaiting(pr: ResolvedProject, runId: string, file: string, problems: string[]): void {
  console.log(`\nRun ${runId} is waiting for your answers.\n  File: ${file}`);
  for (const p of problems) console.log(`  - ${p}`);
  console.log(`Answer with: agent-lyceum resume ${runId} --answer -p ${pr.name}   (or edit the file, then: agent-lyceum resume ${runId} -p ${pr.name})`);
}

/**
 * Keep going while the run stops to ask and the questions can be settled right now: by --assume-defaults, or (in a terminal)
 * by opening the editor. Otherwise print where to answer and exit 3.
 */
async function driveRun(pr: ResolvedProject, runDir: string, first: RunSummary, assumeDefaults: boolean): Promise<never> {
  let summary = first;
  while (summary.outcome === "waiting") {
    let prep = prepareAnswers(runDir, { assumeDefaults });
    while (!prep.complete && interactive()) {
      console.log(`\nRun ${summary.runId} needs your answers (${prep.path}).`);
      openInEditor(prep.path);
      prep = prepareAnswers(runDir, {});
      if (prep.complete) break;
      console.log("Some answers are missing or invalid:");
      for (const p of prep.problems) console.log(`  - ${p}`);
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const again = (await rl.question("Edit again? [Y/n] ")).trim().toLowerCase();
      rl.close();
      if (again === "n" || again === "no") break;
    }
    if (!prep.complete) {
      printRun(summary, runDir);
      printWaiting(pr, summary.runId, prep.path, prep.problems);
      process.exit(3);
    }
    summary = await continueRun(pr, runDir, summary.runId);
  }
  summary = await reviewSoloRun(pr, runDir, summary);
  if (summary.endReason === "lead_failed" || summary.endReason === "agent_failed") {
    const ticket = pendingQuota(loadRunState(runDir));
    if (ticket) return await waitQuota(pr, runDir, ticket, assumeDefaults);
  }
  return reportRun(summary, runDir);
}

/** A finished solo run whose pipeline review is pending or eligible for same-run review recovery, in a project that has the pipeline on. */
function pipelineReviewPending(pr: ResolvedProject, state: RunState, dir: string): boolean {
  return runAccess(state) !== "read_only" && state.workflow?.name !== "investigate" && pr.pipeline.enabled && !!pr.pipeline.reviewer && state.solo_agent !== undefined && (state.review === undefined || !!eligibleReviewRecovery(pr, state, dir)) && outcomeOf(state)?.outcome === "completed";
}

/**
 * Solo pipeline: review a finished solo run with the project's `solo.pipeline.reviewer`, and reopen it with the reviewer's
 * findings when changes are requested, reassessing the plan after two returns. Anything else is returned as it was.
 */
async function reviewSoloRun(pr: ResolvedProject, runDir: string, first: RunSummary): Promise<RunSummary> {
  const reviewer = pr.pipeline.reviewer;
  if (!pr.pipeline.enabled || !reviewer) return first;
  if (first.endReason !== "done" || first.outcome !== "completed") return first;
  const planned = loadRunState(runDir);
  if (planned.solo_agent === undefined || runAccess(planned) === "read_only") return first;
  // Both run and resume own the same run lock through review, any fixes and the final state write.
  const plan = planWorkspace(pr, planned);
  const lease = takeLock(pr, first.runId, { checkout: !plan.leadWorktree, reason: "it was started without its own worktree" });
  let summary = first;
  const log = createRunLog(path.join(runDir, "log.jsonl"), pr.dispatcher.log_max_bytes);
  const cancel = cancelOnSignals();
  try {
    const state = loadRunState(runDir);
    if (state.end_reason !== "done" || !pipelineReviewPending(pr, state, runDir)) return first;
    detachChild?.started(first.runId); // a resume that only has the review left to do
    if (state.review) console.log("Recovering independent review only. No implementation or verification rerun.");
    console.log(`\nReviewing the delivery with ${reviewer} (up to ${pr.pipeline.maxReviewRounds} initial rounds)...`);
    const result = await runPipelineReview({
      home: home(),
      project: pr.name,
      implRunId: first.runId,
      runDir,
      maxRounds: pr.pipeline.maxReviewRounds,
      reviewer,
      signal: cancel.signal,
      record: log,
      followup: async (text) => {
        summary = await continueRun(pr, runDir, first.runId, { text }, lease);
        return summary.endReason === "done" && summary.outcome === "completed"
          ? { ok: true }
          : { ok: false, detail: `the follow-up ended ${summary.endReason} with outcome ${summary.outcome}` };
      },
    });
    console.log(`review: ${result.review} (${result.rounds} round${result.rounds === 1 ? "" : "s"})${result.reason ? ` - ${result.reason}` : ""}`);
    const facts = collectFacts({ home: home(), project: pr.name, implRunId: first.runId });
    const gate = gateWithFacts(facts);
    const history = facts.facts.ledger.entries.filter(e => e.impl_run_id === first.runId).map(e => e.verdict);
    const verification = facts.facts.run?.verify;
    console.log(`implementation=${summary.outcome} verification=${verification ? verification.passed ? "pass" : "fail" : "unknown"} history=${history.join(",") || "none"} gate=${gate.ok ? "passed" : "rejected(" + gate.reason + ")"} human=${result.needsHumanReview || !gate.ok}`);
    if (result.review === "skipped" && eligibleReviewRecovery(pr, loadRunState(runDir), runDir)?.cause === "busy")
      console.log(`Review blocked. After the reviewer is free, with consent run: agent-lyceum resume ${first.runId} -p ${pr.name} (no follow-up).`);
    else if (result.reason?.startsWith("plan-decision:"))
      console.log("Decision required. Which option do you approve? You may also propose another approach. No further changes until confirmed.");
    else if (result.needsHumanReview || !gate.ok) console.log("This delivery needs a human review before it is merged.");
  } finally {
    cancel.dispose();
    lease.release();
  }
  return summary;
}

program
  .command("run [task]")
  .summary("Start a Solo or Team run")
  .description('Start a Solo or Team run.\n\nGive the task either way:\n  - "<task>": as text\n  - --task-file <path>: from a file\n\nWho gets it:\n  - solo.default_agent if set, otherwise the sole member or the team\n  - --team: the full team\n  - --agent <name>: that one member alone')
  .option("-p, --project <name>")
  .option("--task-file <path>", "read the task from a file")
  .option("--team", "use the full team even with a Solo default (requires at least two members, excludes --agent)")
  .option("--agent <name>", "run only this member of the project, alone: it cannot mail teammates or ask you, and its own `done` ends the run")
  .option("--name <name>", "name for this run (default: made from the task)")
  .option("--tidy", "mark this run as a commit tidy (the web badge follows the run result and the console disables its controls; with --name, a name held by an unfinished tidy run gets the next free suffix, e.g. X-2)")
  .option("--assume-defaults", "when the run stops to ask, use the suggested answer for every question that has one")
  .option("--max-rounds <n>", "stop this run after n rounds instead of the project's dispatcher.max_rounds (0 = no limit); project.yaml is not changed")
  .option("--reason <text>", "with --max-rounds: why; kept in the run")
  .option("--detach", "with --json: run in the background; returns once the run holds its lock and `status` shows it, or says why not")
  .option("--json", "with --detach: print the receipt as one JSON object (accepted, failed, lock_conflict, cancelled or unknown)")
  .action(async (task: string | undefined, opts: { project?: string; taskFile?: string; agent?: string; team?: boolean; name?: string; tidy?: boolean; assumeDefaults?: boolean; maxRounds?: string; reason?: string; detach?: boolean; json?: boolean }) => {
    try {
      await detachIfAsked("run", opts);
      const maxRounds = parseMaxRounds(opts.maxRounds, opts.reason);
      if (!maxRounds && opts.reason !== undefined) fail("--reason only goes with --max-rounds.");
      const pr = loadProject(opts.project);
      requireValid(pr);
      const soloAgent = selectSoloAgent(pr, opts.agent, opts.team);
      let checked = pr;
      if (soloAgent !== undefined) {
        assertName("agent", soloAgent);
        if (opts.assumeDefaults) console.error("warn   --assume-defaults is ignored in Solo runs: a solo agent cannot ask questions.");
        const hints = opts.agent ? { globalAgents: Object.keys(loadGlobal(home()).agents) } : undefined;
        checked = onlyAgent(soloProject(pr, soloAgent, hints), soloAgent);
      }
      const isolated = checkRunAccess(pr, soloAgent);
      if (!isolated && opts.name === undefined) await preflight(checked);

      const runs = listRuns(pr, Infinity);
      const taken = runs.flatMap((r) => (r.state.name ? [r.state.name] : []));
      const runId = detachChild?.runId ?? newRunId();
      let chosenName: string | undefined;
      let releaseName: (() => void) | undefined;
      if (opts.name !== undefined) {
        const requested = opts.name;
        // Foreground preflight errors historically take priority even when no name can be reserved.
        const rejectName = async (message: string) => {
          if (!detachChild && !isolated) await preflight(checked);
          fail(message);
        };
        if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(requested) || requested.length > 30) return rejectName(`Invalid run name "${requested}": use lowercase letters, digits and "-", at most 30 characters.`);
        const nameTaken = taken.includes(requested);
        const picked = pickRunName({
          name: requested,
          tidy: !detachChild && opts.tidy === true,
          project: pr.name,
          taken,
          holders: nameTaken
            ? runs.flatMap((r) => {
                const name = r.state.name;
                if (typeof name !== "string" || name !== requested) return [];
                const live = runIsAlive(r.state, pr) && !r.state.end_reason;
                return [{ name, tidy: r.state.tidy, outcome: r.state.outcome, end_reason: r.state.end_reason, state: r.state.end_reason ?? (live ? "running" : "interrupted"), live, run_id: r.state.run_id }];
              })
            : [],
        });
        const refuseName = (id: string) => fail(`A run named "${requested}" already exists or is being started in project ${pr.name}: ${id}.`, 1, { code: "name_taken", existingRun: id });
        if (!picked.ok) {
          const holder = runs.find((r) => r.state.name === requested);
          return detachChild && holder ? refuseName(holder.state.run_id) : rejectName(picked.error);
        }
        const { name } = picked;
        chosenName = name;
        // Both modes must hold the name through preflight until the saved run takes its place.
        const kept = reserveRunName(path.join(pr.paths.root, DETACHED_DIR), name, runId, () => listRuns(pr, Infinity).find((r) => r.state.name === name)?.state.run_id);
        if (!kept.ok) return detachChild ? refuseName(kept.runId) : rejectName(`A run named "${name}" already exists in project ${pr.name}.`);
        releaseName = kept.release;
        if (!isolated) await preflight(checked);
        if (picked.note) console.error(picked.note);
      }

      const runDir = path.join(pr.paths.runs, runId);
      const intended = planWorkspace(pr);
      if (opts.team) requireTeamWorktrees(intended);
      const locked = takeNewRunLock(pr, runId, isolated ? toLeadWorktree(intended) : intended);
      const { lease } = locked;
      let { plan } = locked;
      // The lock is held and the checkout is still the lead's to borrow: it works on its own branch there. `--agent`: that member is the lead of its run.
      const startCheckout = borrowsCheckout(plan);
      if (startCheckout) plan = { ...plan, taskBranch: `agent-lyceum/${runId}/${soloAgent ?? pr.lead}`, checkoutFrom: currentCheckoutRef(pr.dir) };
      let summary: RunSummary;
      const cancel = cancelOnSignals();
      try {
        const prepared = prepareTask({ text: task, file: opts.taskFile, cwd: process.cwd(), runDir,
          evidenceChecks: soloAgent && checked.pipeline.enabled && !opts.tidy
            ? (checked.verify?.commands ?? []).map(c => c.name) : undefined });
        console.log(`Project ${pr.name} — repo ${pr.dir}${soloAgent ? ` — solo: ${soloAgent}` : ""}`);
        console.log(`Task: ${prepared.source === "file" ? `file ${prepared.sourcePath}` : "text"} (${prepared.bytes} bytes${prepared.inline ? "" : ", passed by reference"})`);
        if (prepared.source === "file") for (const w of lintTaskContent(prepared.content)) console.error(`warning: task file ${w}`);
        const name = chosenName ?? uniqueName(slugify(taskMessageBody(prepared).subject), taken);
        summary = await runTeam({ project: pr, isolated, name, plan, task: prepared, evidenceLease: prepared.evidence ? lease : undefined, runDir, soloAgent, team: opts.team, tidy: opts.tidy, startCheckout, maxRounds, signal: cancel.signal, onStarted: () => {
            detachChild?.started(runId);
            releaseName?.();
          } });
      } finally {
        endRunSignals(cancel, runDir);
        lease.release();
      }
      await driveRun(pr, runDir, summary, !!opts.assumeDefaults);
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

/** With a follow-up text and no run named: the one finished run to reopen. Several: ask in a terminal, otherwise list them. Never guesses. */
async function pickReopenRun(pr: ResolvedProject): Promise<RunRef> {
  const cands = reopenCandidates(pr);
  if (cands.length === 0) return fail('No run to continue. Start one with: agent-lyceum run "<task>"', 1, { code: "run_not_found" });
  if (cands.length === 1) return cands[0]!;
  const label = (c: RunRef) => `${runLabel(c.state)}  [${c.state.end_reason ?? "interrupted"}]  ${firstLine(c.state.task_summary)}`;
  if (!interactive()) {
    return fail(`Several runs could take this follow-up:\n${cands.map((c) => `  ${c.state.name ? `${c.state.name}  ` : ""}${c.state.run_id}  [${c.state.end_reason ?? "interrupted"}]  ${firstLine(c.state.task_summary)}`).join("\n")}\nName one: agent-lyceum resume <name> "..."`, 1, { code: "ambiguous_run" });
  }
  console.log("Which run should get the follow-up?");
  for (const [i, c] of cands.entries()) console.log(`  ${i + 1}) ${label(c)}`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("Number or name: ")).trim();
  rl.close();
  const n = Number(answer);
  if (Number.isInteger(n) && n >= 1 && n <= cands.length) return cands[n - 1]!;
  const r = resolveRun(cands, answer);
  if (r.ok) return r.run;
  return fail(`"${answer}" is not one of the listed runs.`);
}

type QuotaTicket = NonNullable<RunState["quota_resume"]>;

function cancelQuota(pr: ResolvedProject, dir: string, ticket: QuotaTicket): never {
  const lease = takeLock(pr, ticket.runId);
  try {
    const state = loadRunState(dir);
    if (pendingQuota(state)?.dueAt !== ticket.dueAt || state.run_id !== ticket.runId) throw new Error("Quota resume already taken.");
    state.quota_resume = { ...ticket, status: "cancelled" };
    state.end_reason = "cancelled";
    state.outcome = "cancelled";
    state.outcome_note = "Quota resume cancelled";
    state.ended_at = new Date().toISOString();
    saveRunState(dir, state);
    createRunLog(path.join(dir, "log.jsonl"), pr.dispatcher.log_max_bytes)("quota_wait_end", { reason: "cancelled" });
  } finally {
    lease.release();
  }
  process.exit(130);
}

// Sleep without a lease. A manual resume is allowed to take over at any time.
async function waitQuota(pr: ResolvedProject, dir: string, ticket: QuotaTicket, assumeDefaults: boolean): Promise<never> {
  console.log(`Quota reset: waiting until ${ticket.dueAt}. Restart with: agent-lyceum resume ${ticket.runId} -p ${pr.name} --wait-quota`);
  const cancel = quotaSignals ?? cancelOnSignals();
  quotaSignals = undefined;
  try {
    for (;;) {
      if (cancel.signal.aborted) return cancelQuota(pr, dir, ticket);
      const current = pendingQuota(loadRunState(dir));
      if (current?.runId !== ticket.runId || current.dueAt !== ticket.dueAt) fail("Quota wait superseded.", 130);
      const remaining = Date.parse(ticket.dueAt) - Date.now();
      if (remaining <= 0) break;
      await defaultSleep(Math.min(remaining, 30000), cancel.signal);
    }
  } finally {
    cancel.dispose();
  }
  return resumeCommand(ticket.runId, undefined, { project: pr.name, due: ticket.dueAt, assumeDefaults });
}

const resumeCommand = async (runArg: string | undefined, textArg: string | undefined, opts: { approveDependencies?: string; selectionEvidence?: string; localReceipt?: string; project?: string; taskFile?: string; answer?: boolean; edit?: boolean; assumeDefaults?: boolean; waitQuota?: boolean; cancelQuota?: boolean; due?: string; allowWakes?: string; maxRounds?: string; reason?: string; detach?: boolean; json?: boolean }): Promise<never> => {
    try {
      await detachIfAsked("resume", opts, runArg);
      const maxRounds = parseMaxRounds(opts.maxRounds, opts.reason);
      if (maxRounds && (opts.waitQuota || opts.cancelQuota)) fail("--max-rounds does not go with --wait-quota or --cancel-quota; resume the run with it instead.");
      const pr = loadProject(opts.project);
      requireValid(pr);

      let text = textArg;
      let query = runArg;
      if (opts.taskFile) {
        if (textArg !== undefined) fail("Give the follow-up either as text or with --task-file, not both.");
        text = readTaskFile(path.resolve(process.cwd(), opts.taskFile));
      } else if (query !== undefined && textArg === undefined) {
        // One argument: a run if it names one. It is follow-up text only if it cannot be a run reference (it has whitespace or a character a run name cannot contain);
        // a mistyped run name must not silently become the task. An ambiguous match is still an error.
        const r = query.trim() ? resolveRun(listRuns(pr, Infinity), query) : undefined;
        if (r && !r.ok && r.reason === "none" && !NAME_RE.test(query)) {
          text = query;
          query = undefined;
        }
      }
      if (text !== undefined && !text.trim()) fail("The follow-up text is empty.");

      let found: RunRef | undefined;
      if (query !== undefined) {
        found = findRun(pr, query);
      } else if (text !== undefined) {
        found = await pickReopenRun(pr);
      } else {
        found = latestUnfinishedRun(pr);
        if (!found) fail("No unfinished run to resume. Start one with: agent-lyceum run \"<task>\"", 1, { code: "run_not_found" });
      }
      const { dir, state } = found!;
      if (opts.approveDependencies !== undefined && (query !== state.run_id || text !== undefined || !opts.project ||
          !state.solo_agent || state.end_reason !== "paused" || opts.selectionEvidence || opts.localReceipt || opts.answer || opts.waitQuota || opts.cancelQuota))
        fail("Dependency approval requires the project and full paused Solo run ID without a follow-up.");
      if (opts.selectionEvidence !== undefined && (query !== state.run_id || text !== undefined || !state.skill_issue ||
          !state.solo_agent || state.end_reason !== "paused" || opts.localReceipt || opts.answer || opts.waitQuota || opts.cancelQuota))
        fail("Selection evidence requires the exact paused Solo run with a Skill issue, without a follow-up.");
      if (!query && state.end_reason === "paused") fail("Specify the paused run explicitly: agent-lyceum resume " + state.run_id);
      if (detachChild && detachChild.runId !== state.run_id) fail("The resume target changed during launch. Check status before retrying.");
      detachChild?.resolved(state.run_id);
      if (opts.waitQuota || opts.cancelQuota || opts.due) {
        if (!query || text !== undefined || opts.answer || (opts.waitQuota && opts.cancelQuota)) fail("Specify one quota action and a run ID without follow-up text.");
        const ticket = pendingQuota(state);
        if (!ticket) fail("No pending quota resume.");
        if (opts.cancelQuota) return cancelQuota(pr, dir, ticket);
        if (!pr.dispatcher.quota_resume?.enabled) fail("Quota resume disabled.");
        if (opts.waitQuota) return await waitQuota(pr, dir, ticket, !!opts.assumeDefaults);
        if (state.run_id !== query || ticket.dueAt !== opts.due || Date.parse(ticket.dueAt) > Date.now()) fail("Quota resume changed or not yet due.");
      }
      const allowWakes = parseAllowWakes(opts.allowWakes, maxRounds && !opts.allowWakes ? undefined : opts.reason);
      if (allowWakes) {
        if (state.end_reason !== "wake_limit") fail(`Run ${runLabel(state)} did not stop at a wake limit (${state.end_reason ?? "interrupted"}).`);
        if (!pr.agents[allowWakes.agent] && !Object.values(state.instances?.roles ?? {}).flat().includes(allowWakes.agent)) fail(`No agent "${allowWakes.agent}" in this run.`);
      }
      if (maxRounds) {
        if (text === undefined && state.end_reason === "done") fail(`Run ${runLabel(state)} already finished (done); --max-rounds needs a follow-up there: agent-lyceum resume ${state.run_id} "<text>" --max-rounds ${maxRounds.value}`);
        newRoundOverride(maxRounds, state, { projectMax: pr.dispatcher.max_rounds, followup: text !== undefined }); // refuse a used-up number early; the session records it
      }
      return await withRecoveredModels(pr, dir, state, async (pr): Promise<never> => {
        const effective = pinnedProject(pr, state);
        if (effective !== pr) console.log(`Keeping original Solo runtime ${state.solo_pin!.runtime} instead of ${pr.agents[state.solo_agent!]!.runtime}`);
        const isolated = checkRunAccess(effective, state.solo_agent, state);
        const waking = text !== undefined || state.end_reason !== "done";
        const blockers: string[] = [];
        if (state.recovery) {
          try {
            checkRecovery(dir, state, policyDigest(effective, state.solo_agent!));
          } catch (error) {
            blockers.push((error as Error).message);
          }
        }
        if (waking && state.workflow?.name !== "investigate" && state.solo_agent && effective.pipeline.enabled && effective.pipeline.reviewer) {
          // RunSession repeats the decision under the run lock, including for automatic fixes.
          try {
            reviewPreflight(effective, dir, state, text, () => {});
          } catch (error) {
            blockers.push((error as Error).message);
          }
          try {
            const reviewer = resolveCallAgent(pr.home, effective.pipeline.reviewer, pr.name);
            const probe = isolated ? { errors: [] } : await probeRuntimes(callProject(pr.home, reviewer, pr.dir, path.join(callsDir(pr.home), "preflight")));
            blockers.push(...probe.errors);
          } catch (error) {
            blockers.push((error as Error).message);
          }
        }
        if (blockers.length && state.solo_agent && !effective.agents[state.solo_agent]) fail(blockers.join("\n"));
        if (text !== undefined || state.end_reason !== "done") assertResumeRoster(pr, state);
        // A solo run needs only its own agent's runtime, as when it started.
        if (isolated && blockers.length) fail(blockers.join("\n"));
        // Reading a completed result needs access checks but no executable runtime.
        const pendingReview = !waking && pipelineReviewPending(pr, state, dir);
        if (!isolated && (waking || pendingReview)) await preflight(state.solo_agent ? onlyAgent(soloProject(effective, state.solo_agent), state.solo_agent) : pr, blockers);
        if (!state.end_reason && runIsAlive(state, pr)) fail(`Run ${runLabel(state)} is still running (pid ${state.pid}).`, 1, { code: "run_active" });
        const reopen = text !== undefined;
        if (reopen && state.end_reason !== "done")
          fail(`Run ${runLabel(state)} is not finished (${state.end_reason ?? "interrupted"}); resume it without text first, then follow up.`);
        if (pendingReview) {
          // The pipeline saves `done` before it reviews: a stop inside the review loop is picked up here, from the ledger and the stored replies.
          const o = outcomeOf(state)!;
          const pending: RunSummary = { runId: state.run_id, runDir: dir, rounds: state.rounds, endReason: "done", outcome: o.outcome, project: pr.name };
          return await driveRun(pr, dir, pending, !!opts.assumeDefaults);
        }
        if (!reopen && state.end_reason === "done") {
          const result = path.join(dir, RESULT_FILE);
          if (!fs.existsSync(result)) fail(`Run ${runLabel(state)} already finished (done); nothing to resume.`);
          const o = outcomeOf(state)!;
          detachChild?.failed(`Run ${runLabel(state)} already finished (done, ${o.outcome}); give a follow-up to reopen it. Result: ${result}`, { code: "nothing_to_resume" });
          console.log(`Run ${runLabel(state)} already finished (done); nothing to resume. Outcome: ${o.outcome}${o.verified ? "" : " (not verified: this run ended before outcomes were recorded)"}. Result: ${result}\n\n${fs.readFileSync(result, "utf8")}`);
          process.exit(exitCodeForOutcome(o.outcome));
        }
        // A reopen recalculates the round limit from where the run stands.
        const limit = roundLimit(state, pr.dispatcher.max_rounds);
        if (!reopen && !maxRounds && limit > 0 && state.rounds >= limit)
          fail(`Run ${runLabel(state)} used ${state.rounds}/${limit} rounds. Continue it with a higher total for this run only: agent-lyceum resume ${state.run_id} -p ${pr.name} --max-rounds <n> (more than ${state.rounds}, or 0 for no limit)`);

        if (opts.answer && state.end_reason !== "waiting") fail(`Run ${runLabel(state)} is not waiting for answers (${state.end_reason ?? "not finished"}).`);
        if (state.end_reason === "waiting") {
          if (opts.answer && opts.edit) openInEditor(prepareAnswers(dir, {}).path);
          const prep = prepareAnswers(dir, { assumeDefaults: !!opts.assumeDefaults });
          if (!prep.complete) {
            detachChild?.failed([`Run ${state.run_id} is waiting for answers in ${prep.path}.`, ...prep.problems].join("\n"), { code: "waiting_answer" });
            printWaiting(pr, state.run_id, prep.path, prep.problems);
            if (maxRounds) console.log("--max-rounds was not applied; give it again when you continue.");
            process.exit(3);
          }
        }
        const summary = await continueRun(pr, dir, state.run_id, reopen ? { text: text! } : undefined, undefined, state, allowWakes, maxRounds, opts.localReceipt, opts.selectionEvidence, opts.approveDependencies);
        return await driveRun(pr, dir, summary, !!opts.assumeDefaults);
      });
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  };

program
  .command("resume [run] [text]")
  .summary("Continue an interrupted run, or reopen a finished one with a follow-up")
  .description(
    'Continue an interrupted (or failed) run: same run dir, sessions and round count; the task is not re-sent.\nOr reopen a finished run with a follow-up request: the lead gets the text as a new task and the run goes on with its memory and worktree.\n\nUsage:\n  - resume                    the newest run that is not done or running\n  - resume <run>              that run (full id, name or unique prefix); a finished run only prints its result\n  - resume <run> "<text>"     reopen that finished run with the follow-up\n  - resume "<text>"           if the one argument is not a run, it is the follow-up; the run is chosen among the runs that are not running\n                              (the only one, or you pick one in a terminal; without a terminal the candidates are listed and it fails)\n                              a one-word follow-up looks like a run name: use resume <run> "<text>" or --task-file\n  - --task-file <path>        read the follow-up from a file instead of an argument',
  )
  .option("-p, --project <name>")
  .option("--task-file <path>", "read the follow-up text from a file (reopens a finished run)")
  .option("--answer", "the run is waiting for answers: open ask-reply.md in $EDITOR, check the answers, then continue")
  .option("--no-edit", "with --answer: do not open the editor; check the file as it is")
  .option("--assume-defaults", "if the run waits for answers, use the suggested answer for every unanswered question that has one")
  .option("--wait-quota", "restore a pending one-shot quota wait after restart")
  .option("--cancel-quota", "cancel a pending quota resume")
  // Skill protocol. The versioned status preview advertises support for this option.
  .addOption(new Option("--approve-dependencies <token>").hideHelp())
  .option("--selection-evidence <file>", "provide a private versioned source for blocked Solo selection only")
  .option("--local-receipt <receipt>", "verify an independently reconciled local Solo result without replay")
  .option("--allow-wakes <agent=n>", "approve n more dispatches for an agent that reached its wake limit (needs --reason)")
  .option("--max-rounds <n>", "round limit for this run only, project.yaml is not changed: the total for a run that is continued, or n more rounds with a follow-up (0 = no limit)")
  .option("--reason <text>", "why: required with --allow-wakes, optional with --max-rounds; kept in the run")
  .option("--detach", "with --json: continue in the background; returns once the run holds its lock and `status` shows it, or says why not")
  .option("--json", "with --detach: print the receipt as one JSON object (accepted, failed, lock_conflict, cancelled or unknown)")
  .action(resumeCommand);

/** Color when writing to a terminal, unless NO_COLOR is set; FORCE_COLOR overrides. */
/** `clear --lock [run-id]`: show who holds a run lock; remove it only with --force. With several locks, name the run. */
function unlockProject(pr: ResolvedProject, runId: string | undefined, force: boolean): void {
  const root = pr.paths.root;
  const locks = listRunLocks(root);
  const unreadable = listUnreadableRunLocks(root);
  if (runId && unreadable.includes(runId)) {
    console.log(`The lock file of run ${runId} exists but cannot be read.`);
    if (!force) fail("Not removed. Check that no run is active, then repeat with --force.");
    forceUnlock(root, runId);
    console.log(`Lock removed. Resume the run with: agent-lyceum resume ${runId}`);
    return;
  }
  if (!runId && unreadable.length && locks.length + unreadable.length > 1) {
    const list = [...locks.map((l) => `  ${l.run_id}  pid ${l.pid}${lockHolderAlive(l) ? " (alive)" : " (gone)"}`), ...unreadable.map((id) => `  ${id}  (lock file cannot be read)`)].join("\n");
    fail(`Several runs hold a lock:\n${list}\nName the one to unlock: agent-lyceum clear --lock <run-id> --force`);
  }
  if (!runId && unreadable.length && !locks.length) {
    fail(`The lock file of run ${unreadable[0]} cannot be read. Name it to remove it: agent-lyceum clear --lock ${unreadable[0]} --force`);
  }
  if (!runId && locks.length > 1) {
    const list = locks.map((l) => `  ${l.run_id}  pid ${l.pid}${lockHolderAlive(l) ? " (alive)" : " (gone)"}`).join("\n");
    fail(`Several runs hold a lock:\n${list}\nName the one to unlock: agent-lyceum clear --lock <run-id> --force`);
  }
  const target = runId ?? locks[0]?.run_id;
  if (!target) {
    if (!fs.existsSync(path.join(root, LOCK_FILE))) {
      console.log(`Project ${pr.name} has no run lock.`);
      return;
    }
    console.log("The lock file exists but cannot be read.");
    if (!force) fail("Not removed. Check that no run is active, then repeat with --force.");
    forceUnlock(root);
    console.log("Lock removed.");
    return;
  }
  const info = inspectRunLock(root, target);
  if (!info) fail(`Run "${target}" holds no readable lock. List the locks with: agent-lyceum doctor`);
  console.log(`Lock held for run ${info!.run_id} by pid ${info!.pid} on ${info!.hostname}, last heartbeat ${info!.heartbeat_at}${lockHolderAlive(info!) ? " (that process is still alive)" : " (that process is gone)"}.`);
  if (!force) fail("Not removed. Check that no run is active, then repeat with --force.");
  forceUnlock(root, target);
  console.log(`Lock removed. Resume the run with: agent-lyceum resume ${target}`);
}

/** Clear one run (what `clear <run>` does). Returns false when the run was refused (nothing deleted); a failed step exits. */
function clearOneRun(pr: ResolvedProject, full: string, label: string, opts: { dryRun: boolean; keepWorktrees?: boolean }): boolean {
  const showPlan = (plan: ReturnType<typeof planRunCleanup>) => {
    console.log(`Run ${label}${plan.summary.slice(full.length)}`);
    for (const i of plan.items) console.log(`  ${opts.dryRun ? "would delete" : "delete      "}  ${i.label}`);
    for (const k of plan.keep) {
      if (k.reason) console.log(`  kept          branch ${k.branch}: ${k.reason}`);
      else console.log(`  kept          worktree of ${k.agent}: ${k.path} (branch ${k.branch})${k.files.length ? `, holding ${k.files.join(", ")}` : ""}`);
    }
  };
  const refused = (plan: ReturnType<typeof planRunCleanup>): false => {
    for (const r of plan.refusals) console.error(`REFUSED  ${r}`);
    return false;
  };
  if (opts.dryRun) {
    const plan = planRunCleanup(pr, full, { keepWorktrees: opts.keepWorktrees });
    console.log("Dry run: nothing is deleted.");
    showPlan(plan);
    console.log("  would keep    the run's ## Decisions in the project's decision log (shared/common/decision-log/)");
    return plan.refusals.length ? refused(plan) : true;
  }
  if (reportHasDecisions(pr, full)) assertDecisionWriteChain(pr);
  const lease = takeLock(pr, full, { checkout: false });
  try {
    const plan = planRunCleanup(pr, full, { keepWorktrees: opts.keepWorktrees, lockHeld: true });
    if (plan.refusals.length) return refused(plan);
    showPlan(plan);
    // The report is copied first. An ADR that cannot be written is a warning; a backup that does not match stops the delete.
    const kept = saveRunDecisions(pr, full, { resumingCleanup: plan.resuming });
    if (kept.backup) console.log(`  kept          report -> ${kept.backup}`);
    if (kept.status === "saved") for (const file of kept.files ?? (kept.file ? [kept.file] : [])) console.log(`  kept          decisions -> ${file}`);
    else if (kept.retainedReview) console.log("  kept          the previous clear's decision promotion evidence");
    else if (kept.status === "none") console.log(`  no decisions to keep (${kept.reason})`);
    for (const w of kept.warnings ?? []) console.log(`  warning       ${w.file}: ${w.reason}`);
    if (kept.promotionWarning) {
      console.log(`  warning       ${kept.promotionWarning}. After this clear, tidy cannot automatically promote this run's decisions. Use a decision proposal to add them to Records.`);
    }
    if (kept.backup && kept.sourceSha) {
      assertReportBackup(kept.backup, kept.sourceSha);
      assertLiveReportMatches(path.join(pr.paths.runs, full, "result.md"), kept.backup, kept.sourceSha);
    }
    const report = executeRunCleanup(plan);
    if (report.failed.length) {
      for (const f of report.failed) console.error(`FAILED  ${f.item.label}: ${f.error}`);
      fail("Cleanup stopped at the first failure; fix it and repeat the same command to finish.");
    }
    console.log(`Deleted run ${label}: ${plan.summary.slice(full.length + 2)}`);
    return true;
  } finally {
    lease.release();
  }
}

/** `clear --merged`: every finished run that leaves nothing behind is cleared; the others are listed and left alone. */
function clearMerged(pr: ResolvedProject, opts: { dryRun: boolean; olderThan?: string }): void {
  const { clearable, skipped } = planMergedCleanup(pr, opts.olderThan ? parseAge(opts.olderThan) : 0);
  if (!clearable.length && !skipped.length) return void console.log("No finished runs to clear.");
  let deleted = 0;
  for (const id of clearable) {
    const state = findRun(pr, id).state;
    if (clearOneRun(pr, id, runLabel(state), { dryRun: opts.dryRun })) deleted++;
    else skipped.push({ runId: id, reason: "refused when its turn came (see above)" });
  }
  for (const s of skipped) console.log(`  skipped       ${s.runId}: ${s.reason}`);
  console.log(`${opts.dryRun ? "Dry run: would clear" : "Cleared"} ${deleted} run(s); ${skipped.length} skipped (they still hold work that is not in the repo, or are in use).`);
}

program
  .command("pause <run>")
  .description("Stop at the next safe point after active wakes settle")
  .option("-p, --project <name>")
  .option("--json")
  .action((query: string, opts: { project?: string; json?: boolean }) => {
    try {
      const pr = loadProject(opts.project);
      const { dir, state } = findRun(pr, query);
      if (!state.end_reason && !runIsAlive(state, pr)) throw Error("Run is interrupted. Check status.");
      const status = requestPause(dir, state);
      console.log(opts.json ? JSON.stringify({ run_id: state.run_id, status }) : state.run_id + " " + status);
    } catch (e) {
      fail((e as Error).message);
    }
  });

program
  .command("export <run>")
  .description("Print a run's stage records as JSONL: stage, fix, verify and done events, context manifests and ledger entries")
  .option("-p, --project <name>")
  .action((runQuery: string, opts: { project?: string }) => {
    try {
      const pr = loadProject(opts.project);
      const run = findRun(pr, runQuery);
      for (const line of exportRun(run.dir, { runId: run.state.run_id, ledgerFile: ledgerPath(pr.home, pr.name) })) console.log(line);
    } catch (e) {
      fail((e as Error).message);
    }
  });

program
  .command("clear [run-id]")
  .summary("Delete a run by id, or remove a stale run lock")
  .description(
    "Delete a task (run) by id: its run directory (state, log, result, mailboxes), its task memory and its agent worktrees, branches and snapshots.\n\n" +
      "Long-term (global and project) memory is never touched.\n" +
      "Refuses while the run is running, or while a worktree holds work that is not in the repo.\n\n" +
      "With --lock it does something else (the run id is optional):\n" +
      "  - removes the run lock a crashed run left behind (name the run when several hold a lock)\n" +
      "  - needs --force to actually remove it",
  )
  .option("-p, --project <name>")
  .option("--dry-run", "only list what would be deleted and what would be kept")
  .option("--lock", "remove the run lock left behind by a crashed run (give its run id when several runs hold a lock; needs --force)")
  .option("--force", "with --lock: remove the lock even though its owner cannot be confirmed dead")
  .option("--keep-worktrees", "keep the agents' worktrees and branches (and their snapshots), and still clear the run and its task memory")
  .option("--merged", "clear every finished run whose work is already in the repo; runs that still hold unmerged work are skipped and listed (combine with --dry-run to preview)")
  .option("--older-than <age>", "with --merged: only runs that ended at least this long ago (14d, 12h, or a number of days)")
  .action((runId: string | undefined, opts: { project?: string; dryRun?: boolean; keepWorktrees?: boolean; lock?: boolean; force?: boolean; merged?: boolean; olderThan?: string }) => {
    try {
      if (opts.lock) {
        if (runId) assertName("run", runId);
        return unlockProject(loadProject(opts.project), runId, !!opts.force);
      }
      if (opts.force) fail("--force only goes with --lock.");
      if (opts.olderThan && !opts.merged) fail("--older-than only goes with --merged.");
      if (opts.merged) {
        if (runId) fail("--merged clears every finished run whose work is in the repo; do not name a run.");
        if (opts.keepWorktrees) fail("--merged and --keep-worktrees do not go together: --merged only clears runs that leave nothing behind.");
        return clearMerged(loadProject(opts.project), { dryRun: !!opts.dryRun, olderThan: opts.olderThan });
      }
      if (!runId) fail("Give the run id to clear (see `agent-lyceum status --task-list`), or use --merged or --lock.");
      const pr = loadProject(opts.project);
      const target = findRun(pr, runId).state;
      if (!clearOneRun(pr, target.run_id, runLabel(target), { dryRun: !!opts.dryRun, keepWorktrees: !!opts.keepWorktrees })) fail("Nothing was deleted.");
    } catch (e) {
      fail((e as Error).message);
    }
  });

program
  .command("doctor")
  .summary("Check the setup without running any agent")
  .description("Check the setup without running any agent. It checks:\n  - configuration and enforcement levels\n  - git\n  - the project lock\n  - what each runtime CLI supports (read from its --version and --help)\n\nWith --resolved it checks nothing and instead prints:\n  - every effective setting\n  - where each one came from")
  .option("-p, --project <name>")
  .option("--task-file <path>", "also check a task file")
  .option("--resolved", "print the merged settings (global library, project file, defaults) and their sources; runs no other check")
  .option("--json", "print the report as JSON")
  .action(async (opts: { project?: string; taskFile?: string; resolved?: boolean; json?: boolean }) => {
    try {
      if (opts.resolved) {
        printResolved(opts.project, !!opts.json);
        return;
      }
      const pr = loadProject(opts.project);
      const report = await diagnoseProject(pr);
      let taskError: string | undefined;
      if (opts.taskFile) {
        try {
          for (const w of lintTaskContent(readTaskFile(absPath(opts.taskFile, process.cwd())))) report.checks.push({ level: "warn", subject: "task", message: `task file ${w}` });
        } catch (e) {
          taskError = (e as Error).message;
          report.checks.push({ level: "error", subject: "task", message: taskError });
          report.ok = false;
        }
      }
      if (opts.json) console.log(JSON.stringify({ schema_version: 1, ...report }, null, 2));
      else console.log(`${formatEnforcement(validateProject(pr).enforcement)}\n\n${formatDoctor(report)}`);
      process.exit(report.ok ? 0 : 1);
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

/** `doctor --resolved`: every effective setting with the file and key it came from. */
function printResolved(projectName: string | undefined, json: boolean): void {
  const h = home();
  const pr = loadProject(projectName);
  const { project, sources } = resolveProjectWithSources(h, pr.name);
  const values = flattenResolved(project);
  if (json) {
    console.log(JSON.stringify({ schema_version: 1, project: project.name, values, sources }, null, 2));
    return;
  }
  const rel = (f: string) => path.relative(h, f) || f;
  const where = (s: SourceInfo): string => ("default" in s ? "default" : "inferred_from" in s ? `inferred from ${s.inferred_from.key} (${rel(s.inferred_from.file)})` : rel(s.file));
  const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  const keys = Object.keys(sources).filter((k) => values[k] !== undefined);
  const w = Math.max(...keys.map((k) => `${k} = ${show(values[k])}`.length));
  for (const k of keys) console.log(`${`${k} = ${show(values[k])}`.padEnd(w)}   ${where(must(sources[k], `source of ${k}`))}`);
}

program
  .command("call <agent> [task]")
  .summary("Call one global-library agent on its own, outside any project")
  .description("Call one agent of the global library on its own, outside any project.\n\n  - it works in --dir (default: the current directory)\n  - its final answer is printed\n  - it cannot mail anyone or ask you")
  .option("--task-file <path>", "read the task from a file")
  .option("--dir <path>", "the directory the agent works in (default: the current directory)")
  .option("-p, --project <name>", "a registered project the agent may write lesson/decision proposals to (it also sees the titles of the project's records; the lead decides the proposals)")
  .action(async (agentName: string, task: string | undefined, opts: { taskFile?: string; dir?: string; project?: string }) => {
    try {
      if (task !== undefined && opts.taskFile) fail("Give the task either as text or with --task-file, not both.");
      const text = opts.taskFile ? readTaskFile(absPath(opts.taskFile, process.cwd())) : task;
      if (!text?.trim()) fail("Give the task as text or with --task-file.");
      const h = home();
      const dir = absPath(opts.dir ?? ".", process.cwd());
      const agent = resolveCallAgent(h, agentName);
      await preflight(callProject(h, agent, dir, path.join(callsDir(h), "preflight")));

      const cancel = cancelOnSignals();
      let r: Awaited<ReturnType<typeof callAgent>>;
      try {
        r = await callAgent({ home: h, agent: agentName, task: text, dir, ...(opts.project ? { project: opts.project } : {}), signal: cancel.signal });
      } finally {
        cancel.dispose();
      }
      console.error(`Call ${r.callId}: ${r.callDir}`);
      if (r.cancelled) fail("Cancelled.", 130);
      if (!r.ok) fail(`Call failed: ${r.error}\nLog: ${path.join(r.callDir, "log")}`);
      console.log(r.text.trimEnd());
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

function layerOpt(v: string | undefined): Layer {
  if (v === undefined || v === "project") return "project";
  if (v === "global") return "global";
  return fail(`--layer must be "project" or "global" (task memory is not tidied: \`clear\` deletes it).`);
}

program
  .command("tidy")
  .summary("Have agents tidy their own memory, or undo one tidy")
  .description(
    "Have agents tidy their own memory: merge duplicates, fix stale entries, archive what is obsolete (never deletes).\n\n" +
      "Manual only; nothing triggers it automatically.\n\n" +
      "With --undo <stamp> it tidies nothing and instead:\n" +
      "  - moves that tidy's archived files back (never overwrites)\n" +
      "  - re-adds them to MEMORY.md\n" +
      "  - needs --agent, and cannot be combined with --dry-run",
  )
  .option("-p, --project <name>")
  .option("--agent <name>", "tidy only this agent (default: every agent); required with --undo")
  .option("--persona <name>", "tidy one reviewer persona (requires --agent)")
  .option("--layer <layer>", "project (default) or global; global memory is shared by every project, so it is never tidied unless you ask")
  .option("--full", "wake even targets with an unchanged tidy checkpoint")
  .option("--dry-run", "only show the memory sizes and what changed in the project; wake nobody, change nothing")
  .option("--undo <stamp>", "undo the tidy with this timestamp: move its archived files back")
  .option("--reuse <source>", "preview a reviewed decisions/id, lessons/id or all (project only)")
  .option("--skill <name>", "select a project Skill for a reviewed procedure")
  .option("--replace <source>", "replace a specific managed entry during reuse")
  .option("--approve <digest>", "apply one exact --reuse preview")
  .option("--undo-reuse <id>", "restore the previous versions from a reuse report")
  .action(async (opts: { project?: string; agent?: string; persona?: string; layer?: string; dryRun?: boolean; full?: boolean; undo?: string;
    reuse?: string; skill?: string; replace?: string; approve?: string; undoReuse?: string }) => {
    try {
      const layer = layerOpt(opts.layer);
      if ([opts.reuse, opts.skill, opts.replace, opts.approve, opts.undoReuse].some((x) => x !== undefined)) {
        if (opts.persona !== undefined || layer !== "project" || opts.undo !== undefined || (opts.dryRun && opts.approve !== undefined) ||
            (opts.undoReuse !== undefined ? [opts.reuse, opts.skill, opts.agent, opts.approve, opts.replace, opts.dryRun].some((x) => x !== undefined) : !opts.reuse)) {
          fail("Use --reuse with --dry-run or --approve, or --undo-reuse alone (project only).");
        }
        const project = loadProject(opts.project);
        assertDecisionWriteChain(project);
        const lease = opts.approve || opts.undoReuse ? takeLock(project, "reuse-" + tidyStamp(), { exclusive: true }) : undefined;
        try {
          const result = opts.undoReuse !== undefined ? undoReuse(project, opts.undoReuse) : reviewedTidy(project, { ...opts, reuse: opts.reuse! });
          console.log(JSON.stringify(result, null, 2));
        } finally {
          lease?.release();
        }
        return;
      }
      if (opts.undo !== undefined) {
        if (opts.dryRun) fail("--undo cannot be combined with --dry-run.");
        if (!opts.agent) fail("--undo needs --agent <name>: an archive belongs to one agent's memory.");
        const target = loadProject(opts.project);
        assertDecisionWriteChain(target);
        const undoLease = takeLock(target, `restore-${tidyStamp()}`, { exclusive: true });
        try {
          const r = restoreMemory({ project: target, agent: opts.agent, persona: opts.persona, layer, stamp: opts.undo });
          for (const f of r.restored) console.log(`  restored  ${f}`);
          for (const s of r.skipped) console.log(`  skipped   ${s.rel}: ${s.reason}`);
          for (const f of r.records?.restored ?? []) console.log(`  restored  records/${f}`);
          for (const k of r.records?.skipped ?? []) console.log(`  skipped   records/${k.rel}: ${k.reason}`);
          for (const f of r.proposals?.restored ?? []) console.log(`  restored  proposals/${f}`);
          for (const k of r.proposals?.skipped ?? []) console.log(`  skipped   proposals/${k.rel}: ${k.reason}`);
          for (const f of r.promoted?.removed ?? []) console.log(`  removed   records/${f} (promoted by that tidy)`);
          for (const k of r.promoted?.kept ?? []) console.log(`  kept      records/${k.rel}: ${k.reason}`);
          if (!r.restored.length && !r.skipped.length && !r.records?.restored.length && !r.records?.skipped.length && !r.proposals?.restored.length && !r.proposals?.skipped.length && !r.promoted) console.log(`Archive ${opts.undo} holds no files to restore.`);
        } finally {
          undoLease.release();
        }
        return;
      }
      const pr = loadProject(opts.project);
      if (opts.dryRun) {
        const dry = await tidyMemory({ project: pr, full: opts.full, layer, agent: opts.agent, persona: opts.persona, dryRun: true });
        if (dry.length === 0) console.log(`No agent has ${layer} memory configured. ${layer === "project" ? "The template gives agents global memory only: set `memory.project` for an agent in project.yaml (or use --layer global)." : "Set `memory.global` for an agent."}`);
        return;
      }
      const res = validateProject(pr);
      for (const i of res.issues) console.error(`${i.level === "error" ? "ERROR" : "warn "}  ${i.message}`);
      if (!res.ok) fail("Configuration is invalid; fix the errors above (see `agent-lyceum doctor`).");
      await preflight(pr);
      const lease = takeLock(pr, `tidy-${tidyStamp()}`, { exclusive: true });
      const cancel = cancelOnSignals();
      let results: Awaited<ReturnType<typeof tidyMemory>>;
      try {
        results = await tidyMemory({ project: pr, full: opts.full, layer, agent: opts.agent, persona: opts.persona, signal: cancel.signal });
      } finally {
        cancel.dispose();
        lease.release();
      }
      if (results.length === 0) console.log(`No agent has ${layer} memory configured. ${layer === "project" ? "The template gives agents global memory only: set `memory.project` for an agent in project.yaml (or tidy global memory with --layer global)." : "Set `memory.global` for an agent."}`);
      for (const r of results) {
        if (r.status === "tidied") console.log(`  ${r.agent}${r.persona ? `/${r.persona}` : ""} (${r.layer}): tidied. Archive: ${path.join(r.dir, ".archive", r.archive ?? "")}${r.recordsDir && r.recordsDir !== r.dir ? `, records: ${path.join(r.recordsDir, ".archive", r.archive ?? "")}` : ""}${r.proposalsDir ? `, proposals: ${path.join(r.proposalsDir, ".archive", r.archive ?? "")}` : ""} — undo with: agent-lyceum tidy --undo ${r.archive} -p ${pr.name} --agent ${r.agent}${r.persona ? ` --persona ${r.persona}` : ""}${r.layer === "global" ? " --layer global" : ""}`);
        else if (r.status === "skipped") console.log(`  ${r.agent}${r.persona ? `/${r.persona}` : ""} (${r.layer}): skipped — ${r.problems.join("; ")}`);
        else if (r.status === "failed") {
          console.error(`  ${r.agent}${r.persona ? `/${r.persona}` : ""} (${r.layer}): FAILED, ${r.recordsDir === r.dir ? "project records" : r.recordsDir ? "memory and project records" : r.proposalsDir ? "memory and proposals" : "memory"} restored to how it was`);
          for (const p of r.problems) console.error(`    - ${p}`);
        }
      }
      process.exit(results.some((r) => r.status === "failed") ? 1 : 0);
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

const proposals = program
  .command("proposals")
  .summary("List or review lesson and decision proposals of agents that ran alone")
  .description(
    "Agents that run alone (`run --agent`, `call -p`) write lesson and decision proposals; the lead or an independent reviewer decides them.\n\n" +
      "Subcommands:\n  - list: show the proposals (reads only)\n  - review: wake the lead or specify --reviewer for independent Solo review\n  - from-pr: wake the lead once for pull-request comments a later commit changed\n\n" +
      "Independent review saves validated findings on behalf of a read-only reviewer. A review or a from-pr wake that leaves the records wrong is rolled back.",
  );

proposals
  .command("list")
  .description("Show the proposals of a project: how many wait, their evidence, and decisions that are incomplete. Reads only.")
  .option("-p, --project <name>")
  .action((opts: { project?: string }) => {
    try {
      for (const line of describeProposals(loadProject(opts.project))) console.log(line);
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

proposals
  .command("review")
  .description("Review pending proposals with the lead or a read-only independent reviewer.\n\n  - needs the project to itself: refused while a run or a `call -p` is active\n  - the lead may write only the records and the proposals\n  - an incomplete decision, a deleted record or proposal, or a records kind over budget undoes the whole review")
  .option("-p, --project <name>")
  .option("--reviewer <name>", "use a read-only reviewer on a different runtime for attributable Solo proposals")
  .action(async (opts: { project?: string; reviewer?: string }) => {
    try {
      const pr = loadProject(opts.project);
      if (pendingProposals(pr).length === 0) {
        console.log("No pending proposals.");
        return;
      }
      const res = validateProject(pr);
      for (const i of res.issues) console.error(`${i.level === "error" ? "ERROR" : "warn "}  ${i.message}`);
      if (!res.ok) fail("Configuration is invalid; fix the errors above (see `agent-lyceum doctor`).");
      if (opts.reviewer !== undefined) {
        const reviewer = resolveCallAgent(pr.home, opts.reviewer, pr.name);
        await preflight(callProject(pr.home, reviewer, pr.dir, path.join(callsDir(pr.home), "preflight")));
      } else await preflight(pr);
      const lease = takeLock(pr, `review-${tidyStamp()}`, { exclusive: true });
      const cancel = cancelOnSignals();
      let r: Awaited<ReturnType<typeof reviewProposals>>;
      try {
        r = await reviewProposals({ project: pr, reviewer: opts.reviewer, signal: cancel.signal });
      } finally {
        cancel.dispose();
        lease.release();
      }
      if (r.status === "failed") {
        console.error("Review FAILED; the records and proposals are back as they were:");
        for (const p of r.problems) console.error(`  - ${p}`);
        process.exit(1);
      }
      console.log(`Reviewed: ${r.accepted} accepted, ${r.rejected} rejected. Report: ${r.report}`);
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

proposals
  .command("from-pr <pull>")
  .description("Wake the project's lead once for review comments on a pull request that a later commit changed.\n\n  - <pull> is the pull request number; the repository is the project's git origin\n  - needs the project to itself, except with --dry-run\n  - the lead writes records directly, plus one report under proposals/.reviews/\n  - a record that does not name the commit, or any other change to the records or proposals, undoes the whole wake")
  .option("-p, --project <name>")
  .option("--dry-run", "list the comments that would be shown, and change nothing")
  .action(async (pull: string, opts: { project?: string; dryRun?: boolean }) => {
    try {
      if (!/^[1-9][0-9]*$/.test(pull)) fail("The pull request number must be a positive integer.");
      const pr = loadProject(opts.project);
      const run = async (signal?: AbortSignal) => fromPr({ project: pr, pull: Number(pull), dryRun: opts.dryRun, signal });
      let r: Awaited<ReturnType<typeof fromPr>>;
      if (opts.dryRun) {
        r = await run();
      } else {
        const res = validateProject(pr);
        for (const i of res.issues) console.error(`${i.level === "error" ? "ERROR" : "warn "}  ${i.message}`);
        if (!res.ok) fail("Configuration is invalid; fix the errors above (see `agent-lyceum doctor`).");
        await preflight(pr);
        const lease = takeLock(pr, `from-pr-${tidyStamp()}`, { exclusive: true });
        const cancel = cancelOnSignals();
        try {
          r = await run(cancel.signal);
        } finally {
          cancel.dispose();
          lease.release();
        }
      }
      if (r.status === "failed") {
        console.error("from-pr FAILED; nothing was kept:");
        for (const p of r.problems) console.error(`  - ${p}`);
        process.exit(1);
      }
      if (r.status === "done") console.log(`from-pr: ${r.recorded} recorded, ${r.skipped} skipped. Report: ${r.report}`);
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

/** What to do next, per gate or submit refusal (spec 35.5). `detail` says which of two meanings a reason has. */
const REVIEW_NEXT: Record<string, string> = {
  "no-run": "Check the run id with `agent-lyceum status --task-list`.",
  "not-git": "Reviews need a git repository with at least one commit.",
  "not-committed": "Finish the run so it commits its work, then submit a review.",
  "head-moved": "The result branch moved after the run recorded its head. Put the branch back, or record the new commit in a follow-up run, then submit a new review.",
  "invalid-evidence": "Check the cited evidence and submit a fresh review of the verified head.",
  "no-entry": "Submit a review: agent-lyceum review submit <run> --reviewer <agent>.",
  "ledger-corrupt": "Fix or remove the line of the review ledger that does not parse.",
  replayed: "A review_id appears twice in the review ledger. Remove the duplicate line.",
  "wrong-version": "The run was reviewed at another head or base. Submit a new review of the current head.",
  "stale-input": "The task or requirements changed after the review. Submit a new review.",
  "verify-missing": "Let the run's verify pass on the committed work, then submit a review.",
  "verify-stale": "Files changed during or after verify. Resume the run with a follow-up that ends `completed` (verify runs only then), then submit a new review.",
  "runtime-missing": "Read the detail: the reviewer's or the implementer's runtime was not recorded. Submit a new review.",
  "runtime-policy": "Check review policy and eligibility with review.mjs candidates. If no authorized path exists, seek human review.",
  "retry-limit": "Review budget exhausted. Seek human review.",
  "verdict-changes_requested": "Fix what the review asked for in a follow-up run, then submit a new review.",
  "verdict-fail": "The review failed the change. Rework the task in a new run.",
  "requirements-too-large": "Shorten the task, follow-ups and acceptance criteria so they fit the review limit.",
  "requirements-not-text": "The task or requirements are not valid text. Fix the file, then submit again.",
  "requirements-unreadable": "The requirements could not be read. Check the run's task.md, then submit again.",
  "reviewer-unknown": "Pick a reviewer from the global library or the project with --reviewer.",
  "reviewer-is-implementer": "Pick a reviewer that did not work on the run.",
  "call-failed": "Nothing was recorded. Submit again.",
  "no-verdict": "Nothing was recorded. Submit again.",
  voided: "Nothing was recorded. Submit again.",
};

/** The full run id for a typed id, name or prefix; an unknown one is passed through so the gate itself reports no-run. */
function runIdFor(pr: ResolvedProject, query: string): string {
  if (!query.trim()) return fail("Give a run id or name (see `agent-lyceum status --task-list`).");
  assertName("run", query);
  const r = resolveRun(listRuns(pr, Infinity), query);
  if (r.ok) return r.run.state.run_id;
  if (r.reason === "none") return query;
  return findRun(pr, query).state.run_id;
}

const review = program
  .command("review")
  .summary("Have an independent agent review a run with a committed result branch, and check that a delivery has that review")
  .description(
    "An independent review of what a run with a committed result branch committed, and the gate that decides whether it may be delivered.\n\n" +
      "Subcommands:\n  - submit: one read-only review of the run's committed head by a global-library or project agent; it is recorded in the project's review ledger\n  - gate: check that the run's current head has a passing review that still holds (reads only)\n\n" +
      "A review does not change the run. Whether a delivery may go ahead is the gate's answer, not the verdict alone.",
  );

review
  .command("resolve-policy <run>")
  .description("Record the Host interpretation of unresolved Solo task snapshots without changing verification inputs")
  .option("-p, --project <name>")
  .requiredOption("--source <digest>")
  .requiredOption("--decision <intent>")
  .action(async (query: string, opts: { project?: string; source: string; decision: string }) => {
    const pr = loadProject(opts.project);
    const implRunId = runIdFor(pr, query);
    const lease = acquireProjectLock(pr.paths.root, implRunId);
    try {
      const { policyFile } = await import("./solo-runtime-policy.js");
      const input = { home: home(), project: pr.name, implRunId };
      const c = collectFacts(input);
      if (!c.state?.solo_agent || c.runtimePolicy?.intent !== "unknown" || c.runtimePolicy.source !== opts.source ||
          !["required", "inherit"].includes(opts.decision)) throw Error("Stale, resolved or invalid Solo policy");
      fs.writeFileSync(policyFile(c.runDir, opts.source), JSON.stringify({ source: opts.source, decision: opts.decision }), { flag: "wx", mode: 0o600 });
      const policy = collectFacts(input).runtimePolicy;
      if (policy?.intent !== opts.decision || policy.source !== opts.source) throw Error("Recheck policy after concurrent change");
      console.log(JSON.stringify(policy));
    } finally {
      lease.release();
    }
  });

review
  .command("submit <run>")
  .description("Review the committed head of a run with a committed result branch once, read-only, with a global-library or project agent.\n\n  - exits 0 when a verdict was recorded, whether it is pass, changes_requested or fail; the gate decides\n  - exits 1 when the review was refused, voided or failed: nothing is recorded\n  - exits 130 when cancelled")
  .requiredOption("--reviewer <agent>", "a global-library or project agent that reviews; the project's settings apply when it lists the agent")
  .option("-p, --project <name>")
  .option("--supplement <source>", "authorize one cross-runtime review for a pass ID or skip:<binding>")
  .action(async (runQuery: string, opts: { reviewer: string; project?: string; supplement?: string }) => {
    try {
      const pr = loadProject(opts.project);
      const implRunId = runIdFor(pr, runQuery);
      const prior = listRuns(pr, Infinity).find(r => r.state.run_id === implRunId);
      if (!opts.supplement && prior?.state.solo_agent && pr.pipeline.enabled && (prior.state.review_reason === "call-failed" || prior.state.review === "pass" || (prior.state.review_rounds ?? 0) > 0)) {
        if (pipelineReviewPending(pr, prior.state, prior.dir)) fail(`Recover the independent review with consent: agent-lyceum resume ${implRunId} -p ${pr.name} without follow-up text.`);
        if (prior.state.review === "exhausted") fail("This delivery exhausted its review budget. Seek human review.");
        fail("This Solo pipeline has already ended its review. Check the gate and seek human review.");
      }
      const cancel = cancelOnSignals();
      let r: Awaited<ReturnType<typeof submitReview>>;
      try {
        r = await submitReview({ home: home(), project: pr.name, implRunId, reviewer: opts.reviewer, supplement: opts.supplement, signal: cancel.signal });
      } finally {
        cancel.dispose();
      }
      if (r.ok) {
        const e = r.entry;
        console.log(`verdict: ${e.verdict}`);
        console.log(`review_id: ${e.review_id}`);
        console.log(`runtime: ${e.reviewer_runtime}${e.reviewer_model ? ` (${e.reviewer_model})` : ""}`);
        console.log(`Check whether it lets the run through: agent-lyceum review gate ${e.impl_run_id} -p ${pr.name}`);
        return;
      }
      if (r.reason === "cancelled") fail("Cancelled.", 130);
      fail(`${r.reason}: ${r.detail}${REVIEW_NEXT[r.reason] ? `\nNext: ${REVIEW_NEXT[r.reason]}` : ""}`);
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

review
  .command("gate <run>")
  .description("Check that the run's current head has a passing independent review that still holds. Reads only: no lock, nothing is written.\n\n  - exit 0: the gate passes or a read-only report needs no implementation gate (required: false, ok: false)\n  - exit 1: rejected; stdout has one line `reject <reason>: <detail>`")
  .option("-p, --project <name>")
  .option("--json", "print { ok, reason?, detail?, entry?, acceptance? } as JSON")
  .action((runQuery: string, opts: { project?: string; json?: boolean }) => {
    try {
      const pr = loadProject(opts.project);
      const implRunId = runIdFor(pr, runQuery);
      const c = collectFacts({ home: home(), project: pr.name, implRunId });
      const res = gateWithFacts(c);
      if (!res.ok && res.reason === "not-required") {
        console.log(opts.json ? JSON.stringify({ ...res, required: false, report: c.facts.report }) : res.detail);
        return;
      }
      if (opts.json) console.log(JSON.stringify({ ...res, review_policy: c.runtimePolicy, ...(res.ok ? { acceptance: c.acceptance } : {}) }));
      else if (res.ok) console.log(`ok: run ${implRunId} head ${res.entry.head} passed review ${res.entry.review_id} (reviewer runtime ${res.entry.reviewer_runtime})`);
      else {
        console.log(`reject ${res.reason}: ${res.detail}`);
        if (c.state?.review && pipelineReviewPending(pr, c.state, c.runDir)) {
          const when = eligibleReviewRecovery(pr, c.state, c.runDir)?.cause === "busy" ? "the reviewer is free" : "restoring runtime access";
          console.error(`With consent after ${when}: agent-lyceum resume ${implRunId} -p ${pr.name} without follow-up text. Recheck the gate.`);
        } else if (REVIEW_NEXT[res.reason]) console.error(`Next: ${REVIEW_NEXT[res.reason]}`);
      }
      process.exit(res.ok ? 0 : 1);
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

function useColor(): boolean {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return process.env.FORCE_COLOR !== "0";
  return !!process.stdout.isTTY;
}

program
  .command("status")
  .description("Show agents, unread mail and the last run")
  .option("-p, --project <name>")
  .option("--task-list [project]", "list every task (run) of the project with its id and state")
  .addOption(new Option("--dependencies").hideHelp())
  .option("--draft-preview <who>", "read agent drafts with exact --task-id and --json")
  .option("--task-id <id>", "show everything about one task (run): every wake and its result")
  .option("--monitor", "keep the page open and refresh it (Ctrl-C to quit)")
  .option("--interval <sec>", "refresh interval for --monitor", "2")
  .option("--json", "print the report as JSON (no colour); works with --task-list and --task-id")
  .option("--watch", "with --json: keep running and print one JSON line (the project report plus one per running task) whenever it changes (Ctrl-C to quit)")
  .option("--heartbeat <sec>", "with --watch or --web: how often to re-check when no file event came", "5")
  .option("--web", "open a local page for every registered project")
  .option("--port <n>", "with --web: TCP port", "8787")
  .option("--host <addr>", "with --web: bind address", "127.0.0.1")
  .option("--no-open", "with --web: do not open a browser")
  .option("--exit-with-parent", "with --web: stop when the launching process goes away (parent exit, closed stdout) and print the URL as the first stdout line")
  .option("--allow-host <name>", "with --web on a loopback address: also accept this Host name (repeatable)", (value: string, previous: string[]) => [...previous, value], [] as string[])
  .action(async (opts: { project?: string; taskList?: string | boolean; taskId?: string; dependencies?: boolean; draftPreview?: string; monitor?: boolean; interval: string; json?: boolean; watch?: boolean; heartbeat: string; web?: boolean; port: string; host: string; open?: boolean; exitWithParent?: boolean; allowHost: string[] }) => {
    try {
      if (opts.dependencies) {
        if (!opts.project || !opts.taskId || !opts.json || opts.taskList || opts.draftPreview !== undefined || opts.watch || opts.web || opts.monitor)
          return fail("Dependency inspection requires --project, --task-id <full-id> and --json without other status modes.");
        const pr = loadProject(opts.project);
        const { dir, state } = findRun(pr, opts.taskId);
        if (opts.taskId !== state.run_id || !state.solo_agent || state.end_reason !== "paused") fail("Expected the full paused Solo run ID.");
        console.log(JSON.stringify({
          schema: "dependency-consent/1", project: pr.name, run_id: state.run_id,
          ...dependencyConsent(dir, pr.paths.root, pr.dir),
        }));
        return;
      }
      if (opts.draftPreview !== undefined) {
        if (!opts.taskId || !opts.json || opts.taskList || opts.watch || opts.web || opts.monitor || opts.exitWithParent || opts.open === false) {
          return fail("Local draft preview requires --task-id <full-id> --json without other status modes.");
        }
        const preview = previewDrafts(loadProject(opts.project), opts.taskId, opts.draftPreview);
        console.log(JSON.stringify(preview));
        return;
      }
      if (opts.exitWithParent && !opts.web) fail("--exit-with-parent needs --web.");
      if (opts.web) {
        if (opts.json || opts.watch || opts.monitor || opts.taskList || opts.taskId !== undefined) fail("--web cannot be combined with --json, --watch, --monitor, --task-list or --task-id.");
        if (opts.project) fail("--web shows every registered project; it does not take --project.");
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) fail("--port must be a TCP port (0 picks a free one).");
        const beat = Number(opts.heartbeat);
        if (!(beat > 0)) fail("--heartbeat must be a positive number of seconds.");
        const root = packageRootFrom(import.meta.url);
        const entry = path.join(root, "web", "dist", "start.js");
        const staticDir = path.join(root, "web", "dist", "public");
        if (!fs.existsSync(entry) || !fs.existsSync(path.join(staticDir, "index.html"))) {
          fail(`The web monitor is not built.\nFrom the repo: pnpm --dir web install && pnpm --dir web build\nExpected ${entry}`);
        }
        const mod = (await import(pathToFileURL(entry).href)) as {
          startWebServer: (options: {
            port: number;
            host: string;
            open: boolean;
            staticDir: string;
            heartbeatMs: number;
            identity: { version: string; home: string };
            allowHosts: string[];
            console?: ReturnType<typeof createConsoleDeps>;
            factory: {
              list: () => string[];
              watch: (name: string, onFrame: (frame: unknown) => void) => { beat: () => void; close: () => void };
              quota?: (signal?: AbortSignal) => Promise<QuotaReport[]>;
              summarize?: (input: { runtime: "claude" | "codex"; prompt: string }) => Promise<string>;
            };
          }) => Promise<{ url: string; close: () => Promise<void> }>;
        };
        const version = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version?: string }).version ?? "unknown";
        const startOptions: Parameters<typeof mod.startWebServer>[0] = {
          port,
          host: opts.host,
          open: opts.open !== false,
          staticDir,
          heartbeatMs: beat * 1000,
          identity: { version, home: home() },
          allowHosts: opts.allowHost,
          console: createConsoleDeps(home(), fileURLToPath(import.meta.url)),
          factory: {
            list: () => listProjects(home()).map((item) => item.name),
            watch: (name, onFrame) =>
              createStatusWatcher({
                load: () => resolveProject(home(), name),
                dir: (project) => project.paths.runs,
                write: (line) => onFrame(JSON.parse(line) as unknown),
                debounceMs: 100,
                allTasks: true,
              }),
            quota: (signal?: AbortSignal) =>
              Promise.all([claudeQuota(signal), codexQuota(signal), ...(anyProjectUsesCursor(home()) ? [cursorQuota(signal)] : [])]),
            summarize: ({ runtime, prompt }: { runtime: "claude" | "codex"; prompt: string }) => {
              requireRuntimeAccess(home());
              return summarizeProgress(runtime, prompt);
            },
          },
        };
        if (opts.exitWithParent) {
          const changed = watchCliCode(fileURLToPath(import.meta.url));
          await runAttachedWeb({
            start: () => mod.startWebServer(startOptions),
            port,
            ppid: () => process.ppid,
            startPpid: LAUNCH_PPID,
            stdout: process.stdout,
            stdin: process.stdin,
            onSignal: (sig, handler) => process.on(sig, handler),
            writeErr: (line) => {
              try {
                fs.writeSync(2, line);
              } catch {
                // A closed stderr must not prevent the exit.
              }
            },
            exit: (code) => process.exit(code),
            fail: (message) => fail(message),
            probeHealth,
            intervalMs: beat * 1000,
            changed,
          });
          await new Promise(() => {});
        }
        const page = await mod.startWebServer(startOptions);
        console.log(page.url);
        const stop = (code: number) => {
          void page.close().finally(() => process.exit(code));
        };
        process.on("SIGINT", () => stop(130));
        process.on("SIGTERM", () => stop(143));
        await new Promise(() => {});
      }
      if (opts.watch) {
        if (!opts.json) fail("--watch needs --json.");
        if (opts.monitor || opts.taskList || opts.taskId !== undefined) fail("--watch cannot be combined with --monitor, --task-list or --task-id.");
        const beat = Number(opts.heartbeat);
        if (!(beat > 0)) fail("--heartbeat must be a positive number of seconds.");
        loadProject(opts.project); // fail now on an unknown project, not as a frame
        const watcher = createStatusWatcher({
          load: () => loadProject(opts.project),
          dir: (p) => p.paths.runs,
          write: (line) => process.stdout.write(`${line}\n`),
          debounceMs: 100,
        });
        const changed = watchCliCode(fileURLToPath(import.meta.url));
        runMonitor({
          draw: () => {
            if (changed()) {
              try {
                fs.writeSync(2, `${WATCH_RESTART_MESSAGE}\n`);
              } catch {
                // A closed stderr must not prevent replacement.
              }
              watcher.close();
              process.exit(WATCH_RESTART_EXIT);
            }
            watcher.beat();
          },
          intervalMs: beat * 1000,
          stdout: process.stdout,
          stdin: process.stdin,
          ppid: () => process.ppid,
          exit: (code) => {
            watcher.close();
            process.exit(code);
          },
          onSignal: (sig, handler) => process.on(sig, handler),
          fail: (message) => fail(message),
        });
        await new Promise(() => {});
      }
      const pr = loadProject(typeof opts.taskList === "string" ? opts.taskList : opts.project);
      if (opts.json) {
        if (opts.monitor) fail("--json cannot be combined with --monitor.");
        const report = opts.taskList ? buildTaskListReport(pr) : buildStatusReport(pr, opts.taskId !== undefined ? findRun(pr, opts.taskId).state.run_id : undefined);
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      if (opts.taskList) {
        console.log(formatTaskList(pr, useColor()));
        return;
      }
      if (opts.taskId !== undefined) {
        console.log(formatRunDetail(findRun(pr, opts.taskId), Date.now(), useColor(), pr));
        return;
      }
      if (!opts.monitor) {
        console.log(formatStatusWithLog(pr, Date.now(), useColor()));
        return;
      }
      const sec = Number(opts.interval);
      if (!(sec > 0)) fail("--interval must be a positive number of seconds.");
      const draw = () => {
        // Reload each tick so new mail, config edits and runs show up.
        let text: string;
        try {
          text = formatMonitor(loadProject(opts.project), Date.now(), useColor());
        } catch (e) {
          text = `(error: ${(e as Error).message})`;
        }
        process.stdout.write(`\x1b[2J\x1b[H${text}\n\nRefreshing every ${sec}s — ${new Date().toLocaleTimeString()} — Ctrl-C to quit\n`);
      };
      runMonitor({
        draw,
        intervalMs: sec * 1000,
        stdout: process.stdout,
        stdin: process.stdin,
        ppid: () => process.ppid,
        exit: (code) => process.exit(code),
        onSignal: (sig, handler) => process.on(sig, handler),
        fail: (message) => fail(message),
      });
      await new Promise(() => {});
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

program
  .command("demo")
  .summary("Try a team on a tiny sample repo (real agents, a few minutes)")
  .description(
    "Build a throwaway sandbox (a tiny git repo with one failing test, plus its own agent-lyceum home), then run the built-in team on it until `npm test` passes.\n\nIt uses real `claude` / `codex` calls, so it spends a little of your quota. Requires runtime access consent. The sample has its own working directory but agents can read outside it.",
  )
  .option("--dir <path>", "the sandbox directory, must be empty or new (default: a new folder in the system temp dir)")
  .option("--runtime <runtime>", `${RUNTIMES.join(" | ")} (default: whichever CLI is on your PATH)`)
  .option("--setup-only", "build the sandbox and print the commands, but run no agents")
  .option("-y, --yes", "do not ask before running real agents")
  .action(async (opts: { dir?: string; runtime?: string; setupOnly?: boolean; yes?: boolean }) => {
    try {
      let runtime = opts.runtime as Runtime | undefined;
      if (runtime && !RUNTIMES.includes(runtime)) fail(`Unknown runtime "${runtime}". Use one of: ${RUNTIMES.join(", ")}.`);
      if (runtime === "cursor") fail("The demo does not support cursor yet (it needs a grok-* model). Use claude-code or codex.");
      runtime ??= detectRuntime();
      if (!runtime) {
        if (!opts.setupOnly) fail("Neither `claude` nor `codex` was found on your PATH (and logged in). Install one, or use --setup-only to just look at the sandbox.");
        runtime = "claude-code";
      }
      if (!opts.setupOnly && !opts.yes && interactive()) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const ans = (await rl.question(`This runs a team with real ${runtime} calls on a sample repo (a few minutes, a small amount of quota). Continue? [Y/n] `)).trim().toLowerCase();
        rl.close();
        if (ans === "n" || ans === "no") fail("Aborted.");
      }
      if (!opts.setupOnly) requireRuntimeAccess(home());
      const demo = prepareDemo(opts.dir ?? defaultDemoDir(), runtime);
      const h = demo.home;
      console.log(`Sandbox: ${demo.dir}  (runtime: ${runtime})\nRepo with one failing test: ${demo.repo}\n`);
      const next = [
        `agent-lyceum --home ${h} status -p ${DEMO_PROJECT}              # agents, mail, runs`,
        `git -C ${demo.repo} log --oneline --stat                        # what the team changed`,
        `rm -rf ${demo.dir}                                              # clean up when done`,
      ];
      if (opts.setupOnly) {
        fs.writeFileSync(path.join(demo.dir, "task.md"), `${DEMO_TASK}\n`);
        console.log(`Confirm runtime access before starting.\nRun the team yourself:\n  agent-lyceum --home ${h} run -p ${DEMO_PROJECT} --task-file ${path.join(demo.dir, "task.md")}\n\nThen:\n${next.map((l) => `  ${l}`).join("\n")}`);
        return;
      }
      fs.copyFileSync(path.join(home(), "access.json"), path.join(h, "access.json"), fs.constants.COPYFILE_EXCL);
      console.log(`Task for the lead:\n${DEMO_TASK.split("\n").map((l) => `  | ${l}`).join("\n")}\n`);
      // The real `run`, in a child: the demo shows exactly what a normal run does (progress, Ctrl-C, exit codes).
      const r = spawnSync(process.execPath, [...process.execArgv, process.argv[1]!, "--home", h, "run", "--team", DEMO_TASK, "-p", DEMO_PROJECT, "--name", "demo-slugify"], { stdio: "inherit", cwd: demo.repo });
      const code = r.status ?? 1;
      console.log(code === 0 ? "\nDone. See what happened:" : `\nThe run ended with exit code ${code} (see docs/commands.md#exit-codes). Look around:`);
      console.log(next.map((l) => `  ${l}`).join("\n"));
      process.exit(code);
    } catch (e) {
      fail((e as Error).message);
    }
  });

program
  .command("ship")
  .description("Apply search/replace edits with verify+rollback (Claude Code and Codex; session from the wake)")
  .requiredOption("--session <file>", "ship-session.json written for this wake")
  .option("--edits <file>", "edits JSON file (default: stdin)")
  .action(async (opts: { session: string; edits?: string }) => {
    try {
      const { runShipCli } = await import("./ship-cli.js");
      const code = await runShipCli({ session: opts.session, editsFile: opts.edits });
      process.exitCode = code;
    } catch (e) {
      fail((e as Error).message);
    }
  });

const evalCmd = program
  .command("eval")
  .summary("Compare run results across windows and across config changes (reads only)")
  .description(
    "Read-only. Compares runs by clean completion (outcome completed and end_reason done), median rounds and median output tokens; also aggregates per-wake metrics.\n\n" +
      "Subcommands:\n  - snapshot: export portable multi-run evidence with --json\n  - compare: compare two snapshots offline\n  - trend: one line per window of runs, oldest first\n  - changes: before/after windows around each config change recorded in the run snapshots\n  - wakes: aggregates from wake-metrics.jsonl with coverage against state.wakes\n  - context: duplicate-context audit of the configured files (same-prompt and cross-file)\n  - solo: solo pipeline classification, review and cost by playbook\n  - tasks: cost and delivery quality per task, with the runs worth a look\n  - selection: loading accuracy over labelled cases, from the per-call context records\n\n" +
      "The trend/changes numbers are correlations, not causes. Only runs started after snapshots were added can be tied to a config change. Eval never writes to runs/.",
  );

evalCmd
  .command("snapshot")
  .description("Collect historical Eval samples read-only. Redirect --json stdout to a new file outside runs.")
  .option("-p, --project <name>")
  .option("--run <ids...>", "specific run IDs (default all finished runs)")
  .option("--json", "emit a portable snapshot with summary")
  .action(async (opts: { project?: string; run?: string[]; json?: boolean }) => {
    const { collectSnapshot, formatMetrics } = await import("./eval-portable.js");
    try {
      const project = loadProject(opts.project);
      const result = collectSnapshot(project, program.version()!, loadTaskLedger(ledgerPath(home(), project.name)), opts.run);
      console.log(
        opts.json
          ? JSON.stringify(result)
          : [
              result.runs.length +
                " runs, " +
                result.excluded.length +
                " excluded, " +
                result.skipped +
                " skipped, " +
                result.inFlight +
                " in flight",
              formatMetrics(result.summary),
              "Gate status is historical as of collection only.",
            ].join("\n"),
      );
    } catch {
      fail("Cannot collect Eval snapshot. Check project and historical evidence.");
    }
  });

evalCmd
  .command("compare <before> <after>")
  .description("Compare two Eval snapshot JSON files offline. No delivery authorization.")
  .option("--json", "include individual transitions and exclusions")
  .action(async (before: string, after: string, opts: { json?: boolean }) => {
    const { compareSnapshots, formatMetrics } = await import("./eval-portable.js");
    try {
      const r = compareSnapshots(JSON.parse(fs.readFileSync(before, "utf8")), JSON.parse(fs.readFileSync(after, "utf8")));
      console.log(
        opts.json
          ? JSON.stringify(r)
          : [
              "Changed runs " +
                r.changedRuns.length +
                ", matched " +
                r.pairs.length +
                ", added " +
                r.added.length +
                ", removed " +
                r.removed.length +
                ", duplicates " +
                (r.duplicates.before.length + r.duplicates.after.length) +
                ", unpairable " +
                (r.unpairable.before.length + r.unpairable.after.length),
              "Before " + formatMetrics(r.before),
              "After  " + formatMetrics(r.after),
              "Comparable before " + formatMetrics(r.comparable.before),
              "Comparable after  " + formatMetrics(r.comparable.after),
              "Unknown transitions do not establish improvement. Live gate not checked.",
            ].join("\n"),
      );
    } catch (e) {
      const message =
        e instanceof Error &&
        ["incompatible snapshot schema", "invalid snapshot data", "snapshot integrity mismatch"].includes(e.message)
          ? e.message
          : "Cannot read Eval snapshot JSON";
      if (opts.json) {
        console.log(JSON.stringify({ error: message }));
        process.exitCode = 1;
      } else fail(message);
    }
  });

evalCmd
  .command("replay <dir>")
  .description("Check historical evidence offline without asserting current delivery")
  .exitOverride((error) => process.exit(error.exitCode === 0 ? 0 : 2))
  .option("--json", "Print JSON")
  .action(async (dir: string, opts: { json?: boolean }) => {
    const { replay } = await import("./solo-evidence-replay.js");
    const result = replay(dir);
    console.log(opts.json ? JSON.stringify(result) : ["Historical " + result.status, ...result.blockers].join("\n"));
    process.exitCode = result.status === "PASS" ? 0 : 1;
  });

for (const sub of ["trend", "changes"] as const) {
  evalCmd
    .command(sub)
    .description(sub === "trend" ? "Clean-completion rate, median rounds and tokens per window of runs." : "Metrics before and after each config change. Needs at least 5 runs on each side.")
    .option("-p, --project <name>")
    .option("--playbook <type>", "only runs of this playbook")
    .option("--window <n>", "runs per window (default 10)")
    .option("--json", "print JSON")
    .action((opts: { project?: string; playbook?: string; window?: string; json?: boolean }) => {
      try {
        if (opts.window !== undefined && !/^[1-9][0-9]*$/.test(opts.window)) fail("--window must be a positive integer.");
        const size = opts.window === undefined ? 10 : Number(opts.window);
        const pr = loadProject(opts.project);
        const loaded = loadEvalRuns(pr.paths.runs, pr.lead, pr);
        const runs = opts.playbook !== undefined ? loaded.runs.filter((r) => r.playbook === opts.playbook) : loaded.runs;
        const snapshotMissing = runs.filter((r) => !r.snapshot).length;
        const extras = evalJsonExtras(runs.length, loaded.inFlight);
        const emit = (json: unknown, text: string): void => console.log(opts.json ? diagnosticJson(json, 2) : maskCredentials(text));
        if (sub === "trend") {
          const stats = windows(runs, size);
          emit({ windows: stats, skipped: loaded.skipped, snapshotMissing, ...extras }, formatTrend(stats, loaded.skipped, snapshotMissing, loaded.inFlight));
        } else {
          const points = changePoints(runs, size);
          emit({ changes: points, skipped: loaded.skipped, snapshotMissing, ...extras }, formatChanges(points, loaded.skipped, snapshotMissing, runs.length, loaded.inFlight));
        }
      } catch (e) {
        fail(e instanceof ConfigError ? e.message : (e as Error).message);
      }
    });
}

evalCmd
  .command("wakes")
  .description("Aggregate per-wake metrics from wake-metrics.jsonl with coverage against state.wakes. Read-only.")
  .option("-p, --project <name>")
  .option("--playbook <type>", "only runs of this playbook")
  .option("--window <n>", "only the n most recent selected runs (default: all)")
  .option("--run <id>", "exactly this finished run id")
  .option("--json", "print JSON")
  .action((opts: { project?: string; playbook?: string; window?: string; run?: string; json?: boolean }) => {
    try {
      if (opts.window !== undefined && !/^[1-9][0-9]*$/.test(opts.window)) fail("--window must be a positive integer.");
      const pr = loadProject(opts.project);
      const loaded = loadEvalRuns(pr.paths.runs, pr.lead, pr);
      let runs =
        opts.playbook !== undefined ? loaded.runs.filter((r) => r.playbook === opts.playbook) : loaded.runs;
      if (opts.run !== undefined) {
        runs = [pickEvalRunById(loaded, opts.run)];
        if (opts.playbook !== undefined && runs[0]!.playbook !== opts.playbook) {
          fail(`Run ${opts.run} has playbook ${runs[0]!.playbook}, not ${opts.playbook}.`);
        }
      } else if (opts.window !== undefined) {
        runs = takeRecentRuns(runs, Number(opts.window));
      }
      const report = aggregateWakeMetrics({ runs, skipped: loaded.skipped, inFlight: loaded.inFlight });
      console.log(opts.json ? diagnosticJson(report, 2) : maskCredentials(formatWakes(report)));
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

evalCmd
  .command("context")
  .description("Audit duplicated context across the configured prompt files and recent runs. Read-only.")
  .option("-p, --project <name>")
  .option("--playbook <type>", "only runs of this playbook")
  .option("--window <n>", "only the n most recent selected runs (default: all)")
  .option("--run <id>", "exactly this finished run id")
  .option("--json", "print JSON")
  .action((opts: { project?: string; playbook?: string; window?: string; run?: string; json?: boolean }) => {
    try {
      if (opts.window !== undefined && !/^[1-9][0-9]*$/.test(opts.window)) fail("--window must be a positive integer.");
      const pr = loadProject(opts.project);
      const loaded = loadEvalRuns(pr.paths.runs, pr.lead, pr);
      let runs = opts.playbook !== undefined ? loaded.runs.filter((r) => r.playbook === opts.playbook) : loaded.runs;
      if (opts.run !== undefined) {
        runs = [pickEvalRunById(loaded, opts.run)];
        if (opts.playbook !== undefined && runs[0]!.playbook !== opts.playbook) {
          fail(`Run ${opts.run} has playbook ${runs[0]!.playbook}, not ${opts.playbook}.`);
        }
      } else if (opts.window !== undefined) {
        runs = takeRecentRuns(runs, Number(opts.window));
      }
      const report = buildContextAudit(pr, runs);
      console.log(opts.json ? diagnosticJson(report, 2) : maskCredentials(formatContextAudit(report)));
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

evalCmd
  .command("solo")
  .description("Classification, review, context and stage costs by solo playbook. Read-only.")
  .option("-p, --project <name>")
  .option("--playbook <type>", "only runs of this playbook")
  .option("--window <n>", "only the n most recent matching runs")
  .option("--run <id>", "exactly this solo run id")
  .option("--json", "print JSON")
  .action((opts: { project?: string; playbook?: string; window?: string; run?: string; json?: boolean }) => {
    try {
      if (opts.window !== undefined && !/^[1-9][0-9]*$/.test(opts.window)) fail("--window must be a positive integer.");
      const pr = loadProject(opts.project);
      const report = buildSoloReport({
        ...loadEvalRuns(pr.paths.runs, pr.lead, pr),
        ledger: loadTaskLedger(ledgerPath(home(), pr.name)),
        playbook: opts.playbook, run: opts.run, window: opts.window ? Number(opts.window) : undefined,
      });
      console.log(opts.json ? diagnosticJson(report, 2) : maskCredentials(formatSolo(report)));
    } catch (e) {
      fail((e as Error).message);
    }
  });

evalCmd
  .command("tasks")
  .description("Cost, reliability and verification/review status per task, from recorded runs. Read-only.")
  .option("-p, --project <name>")
  .option("--window <n>", "only the n most recent tasks (default: all)")
  .option("--run <id>", "exactly this finished run id")
  .option("--observations <file>", "read independent case and learning annotations from JSON")
  .option("--json", "print JSON")
  .action((opts: { project?: string; window?: string; run?: string; observations?: string; json?: boolean }) => {
    try {
      if (opts.window !== undefined && !/^[1-9][0-9]*$/.test(opts.window)) fail("--window must be a positive integer.");
      const pr = loadProject(opts.project);
      const report = buildTaskReport({
        project: pr,
        observations: opts.observations ? readObservations(opts.observations) : undefined,
        ...loadEvalRuns(pr.paths.runs, pr.lead, pr),
        ledger: loadTaskLedger(ledgerPath(home(), pr.name)),
        repoDir: pr.dir,
        gate: (implRunId) => {
          const facts = collectFacts({ home: home(), project: pr.name, implRunId });
          return { ...gateWithFacts(facts), checks: facts.checks };
        },
        ...(opts.window !== undefined ? { window: Number(opts.window) } : {}),
        ...(opts.run !== undefined ? { run: opts.run } : {}),
      });
      console.log(opts.json ? diagnosticJson(report, 2) : maskCredentials(formatTasks(report)));
    } catch (e) {
      fail(e instanceof ConfigError ? e.message : (e as Error).message);
    }
  });

evalCmd
  .command("selection")
  .description("Loading accuracy over labelled cases: missed, wrong and unauthorized context per model call. Read-only. Exits 0 only within the target.")
  .requiredOption("--cases <file>", "the labelled cases (JSON)")
  .option("-p, --project <name>", "the project whose runs the cases name; not needed when every case carries its own observation")
  .option("--json", "print JSON")
  .action((opts: { cases: string; project?: string; json?: boolean }) => {
    try {
      const file = parseCases(JSON.parse(fs.readFileSync(opts.cases, "utf8")));
      const runs = opts.project !== undefined || file.cases.some((c) => c.run) ? loadProject(opts.project).paths.runs : undefined;
      const report = evaluateSelection(file, runs);
      console.log(opts.json ? diagnosticJson(report, 2) : maskCredentials(formatSelection(report)));
      if (report.status !== "within-target") process.exitCode = 1;
    } catch (e) {
      fail((e as Error).message);
    }
  });

// `--help` lists the commands in three layers.
const HELP_LAYERS: Record<string, string[]> = {
  "Project:": ["init", "project"],
  "Diagnose:": ["doctor", "status", "eval"],
  "Run:": ["run", "resume", "clear", "export", "call", "tidy", "proposals", "review"],
  "Try it:": ["demo"],
};
for (const [heading, names] of Object.entries(HELP_LAYERS)) for (const c of program.commands) if (names.includes(c.name())) c.helpGroup(heading);

program.parseAsync().catch((e) => fail((e as Error).message));

