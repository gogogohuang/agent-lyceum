import { withRecoveredModels } from "./recovery-models.js";
import { checkRunAccess } from "./isolation-policy.js";
import { selectSoloAgent } from "./solo.js";
import { pinnedProject } from "./solo-delivery.js";
import { RunSession, type RunOptions, type RunSummary } from "./run-session.js";
import { newRunId } from "./run-store.js";
import { borrowsCheckout, planWorkspace, requireTeamWorktrees, toLeadWorktree, type WorkspacePlan } from "./worktree.js";

export { newRunId };
export type { ActiveWake, EndReason, RunState, SentTopic, WakeRecord, WakeTopic } from "./run-store.js";
export { MAX_DONE_REJECTIONS, RESULT_FILE, type RunOptions, type RunSummary } from "./run-session.js";

/** For a caller that passed no plan: a new run that was offered the project checkout works in its own worktree instead (it has taken no checkout lock); a resumed run keeps what its state recorded. */
function defaultPlan(opts: Pick<RunOptions, "project" | "resume">): WorkspacePlan {
  const plan = planWorkspace(opts.project, opts.resume);
  return !opts.resume && borrowsCheckout(plan) ? toLeadWorktree(plan) : plan;
}

/** `plan` is what the CLI decided before taking the run's lock. The CLI always passes it; the fallback exists only for direct callers and tests. */
export async function runTeam(opts: Omit<RunOptions, "plan"> & Partial<Pick<RunOptions, "plan">>): Promise<RunSummary> {
  return withRecoveredModels(opts.project, opts.runDir, opts.resume, project => dispatch({ ...opts, project }));
}

async function dispatch(opts: Omit<RunOptions, "plan"> & Partial<Pick<RunOptions, "plan">>): Promise<RunSummary> {
  const owner = opts.resume ? opts.resume.solo_agent : selectSoloAgent(opts.project, opts.soloAgent, opts.team);
  const isolated = checkRunAccess(opts.resume ? pinnedProject(opts.project, opts.resume) : opts.project, owner, opts.resume);
  if (opts.isolated !== undefined && isolated !== opts.isolated) throw new Error("Launch refused: isolation mode changed after preflight");
  const plan = opts.plan ?? defaultPlan(opts);
  if (!opts.resume && opts.team) requireTeamWorktrees(plan);
  if (isolated && (!plan.leadWorktree || plan.mode !== "worktree" || opts.startCheckout || opts.tidy || opts.resume?.tidy)) {
    throw new Error("Isolation requires a dedicated Git worktree and a normal Solo task");
  }
  return new RunSession({ ...opts, isolated, plan }).run();
}
