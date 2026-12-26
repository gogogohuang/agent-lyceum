import { join } from "node:path";
import type { AttemptRecord, ClaimRecord } from "./message-store.js";
import type { RunState } from "./run-store.js";
import { dirtyPaths, git } from "./worktree.js";
import { listUnread, deliverOnce } from "./mailbox.js";
import { listAttempts, loadClaim, RouteJournal, claimMessages, commitClaim } from "./message-store.js";
import type { ResolvedProject } from "./config.js";

// The caller must independently confirm that the operation was local-only.
// Git binds that confirmation to a particular result. It cannot prove absence of external effects.
export function checkLocalReceipt(
  token: string,
  run: Pick<RunState, "run_id" | "solo_agent" | "end_reason" | "lead_workspace" | "result_branch">,
  attempt: Pick<AttemptRecord, "id" | "claim_id" | "agent" | "status" | "timeout_pending" | "parked">,
  claim: Pick<ClaimRecord, "id" | "agent" | "status" | "message_ids">,
  dir: string,
): void {
  const result = run.result_branch;
  if (!run.lead_workspace || !run.solo_agent || run.end_reason !== "lead_failed" ||
    !result || !result.files || result.patch_base || result.base === result.head ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(result.head) ||
    token !== [run.run_id, attempt.id, result.head].join(":") ||
    attempt.status !== "failed" || !attempt.timeout_pending || attempt.parked?.length ||
    attempt.agent !== run.solo_agent || claim.agent !== run.solo_agent ||
    claim.id !== attempt.claim_id || claim.status !== "abandoned" || claim.message_ids.length !== 1) {
    throw new Error("Unconfirmed local timeout receipt. Do not replay this operation.");
  }
  if (git(dir, ["symbolic-ref", "HEAD"]) !== "refs/heads/" + result.branch ||
    git(dir, ["rev-parse", "HEAD"]) !== result.head ||
    git(dir, ["show", "-s", "--format=%P", "HEAD"]) !== result.base ||
    dirtyPaths(dir).length) {
    throw new Error("Timeout result changed or dirty. Reconcile the worktree before continuing.");
  }
}


export function reconcileLocalTimeout(token: string, run: RunState, project: ResolvedProject, runDir: string, dir: string): void {
  const pending = listAttempts(runDir);
  const attempt = pending[0];
  if (attempt?.n !== 1 || pending.length !== 1 || run.solo_agent !== project.lead || run.workspace_mode !== "worktree" ||
    run.workflow || run.review || run.review_target || run.reopened?.length || run.rounds !== 1) {
    throw new Error("Expected one unresolved initial Solo timeout.");
  }
  const claim = loadClaim(runDir, attempt.claim_id);
  checkLocalReceipt(token, run, attempt, claim, dir);
  const queue = listUnread(project, project.lead);
  const initial = queue.find(m => m.meta.id === claim.message_ids[0]);
  const journal = new RouteJournal(runDir);
  const source = "local-timeout:" + token;
  const prior = journal.get(source, project.lead);
  if (initial?.meta.type !== "task" || initial.meta.from !== "user" || initial.file !== claim.files[0] ||
    queue.some(m => m !== initial && m.meta.id !== prior?.msg_id)) throw new Error("Unexpected timeout mailbox.");
  // Persist an idempotent verification request before retiring the original input.
  // Preserve the failed attempt and abandoned claim for audit, never synthesize a verdict.
  deliverOnce(project, journal, source, {
    from: "user", to: project.lead, type: "task", subject: "Verify preserved local result after timeout",
    body: "Local receipt " + token + ". Do not replay the original task or any external action. This is a verification-only regression test. Compare the preserved result with the original requirements at " + JSON.stringify(join(runDir, "task.md")) + ". " +
      "Do not change files. Run only the authorized targeted check, if specified. Core handles all subsequent pipeline stages. Report gaps honestly, then send done.",
  });
  commitClaim(runDir, claimMessages(runDir, project.lead, [initial]).id);
}
