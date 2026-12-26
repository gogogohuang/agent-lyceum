import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkRecovery, recoveryEventId, requiredText } from "./recovery.js";
import { taskMessageBody, TASK_INLINE_MAX } from "./task.js";
import { briefOf, digestOf } from "./format.js";
import { isRealDir } from "./fs-util.js";
import type { AttemptRecord, ClaimRecord } from "./message-store.js";
import type { RunState } from "./run-store.js";
import { dirtyPaths, git } from "./worktree.js";
import { listUnread, deliverOnce, type Message } from "./mailbox.js";
import { listAttempts, loadAttempt, loadClaim, mailDir, RouteJournal, claimMessages, commitClaim } from "./message-store.js";
import type { ResolvedProject } from "./config.js";

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// The caller must independently confirm that the operation was local-only.
// Git binds that confirmation to a particular result. It cannot prove absence of external effects.
export function checkLocalReceipt(
  token: string,
  run: Pick<RunState, "run_id" | "solo_agent" | "end_reason" | "lead_workspace" | "result_branch">,
  attempt: Pick<AttemptRecord, "id" | "claim_id" | "agent" | "status" | "timeout_pending" | "parked">,
  claim: Pick<ClaimRecord, "id" | "agent" | "status" | "message_ids">,
  dir: string,
): void {
  checkBoundReceipt(run.result_branch?.base, token, run, attempt, claim, dir);
}

function checkBoundReceipt(parent: string | undefined, ...args: Parameters<typeof checkLocalReceipt>): void {
  const [token, run, attempt, claim, dir] = args;
  const result = run.result_branch;
  if (!run.lead_workspace || !run.solo_agent || run.end_reason !== "lead_failed" ||
    !result || !result.files || result.patch_base || result.base === result.head ||
    !objectId.test(result.head) ||
    token !== [run.run_id, attempt.id, result.head].join(":") ||
    attempt.status !== "failed" || !attempt.timeout_pending || attempt.parked?.length ||
    attempt.agent !== run.solo_agent || claim.agent !== run.solo_agent ||
    claim.id !== attempt.claim_id || claim.status !== "abandoned" || claim.message_ids.length !== 1) {
    throw new Error("Unconfirmed local timeout receipt. Do not replay this operation.");
  }
  if (git(dir, ["symbolic-ref", "HEAD"]) !== "refs/heads/" + result.branch ||
    git(dir, ["rev-parse", "HEAD"]) !== result.head ||
    git(dir, ["show", "-s", "--format=%P", "HEAD"]) !== parent ||
    dirtyPaths(dir).length) {
    throw new Error("Timeout result changed or dirty. Reconcile the worktree before continuing.");
  }
}

function checkInitialTask(runDir: string, run: RunState, initial: Message): void {
  const { meta, body } = initial;
  const copyPath = join(runDir, "task.md");
  const text = requiredText(copyPath);
  // prepareTask may have appended one newline to the saved copy.
  const matches = [text, text.replace(/\n$/, "")].some(content => {
    const bytes = Buffer.byteLength(content);
    const task = taskMessageBody({ content, copyPath, source: run.task_source, bytes, inline: bytes <= TASK_INLINE_MAX });
    return task.subject === meta.subject && task.body.trim() === body;
  });
  if (!matches || meta.run_id !== run.run_id || meta.to !== run.solo_agent || meta.thread !== meta.id ||
    meta.reply_to !== undefined || meta.read_only || meta.playbook || meta.tier || meta.verdict || meta.review_head) {
    throw new Error("Missing or changed initial task envelope.");
  }
}

// listAttempts skips unreadable records. Account for the files too, including drafts
// left on disk even when a failed attempt claims to have parked nothing.
function checkRetryMail(runDir: string, ids: string[], claims: string[], initial: Message): void {
  const mail = mailDir(runDir);
  const expected = new Set([initial.file, ...claims.map(id => join(mail, "claims", id + ".json")),
    ...ids.map(id => join(mail, "attempts", id + ".json"))]);
  const logs = new Set(ids.map(id => join(mail, "attempts", id, "log")));
  function inspect(dir: string): void {
    if (!isRealDir(dir)) throw new Error("Unsafe retry mailbox.");
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!logs.has(file)) inspect(file);
      } else if (!entry.isFile() || !expected.delete(file)) {
        throw new Error("Unexpected retry mail, claim, attempt or parked output.");
      }
    }
  }
  inspect(mail);
  if (expected.size) throw new Error("Missing initial mail, claim or attempt record.");
  if (readdirSync(runDir).some(f => /^(result|done-\d+)\.md$/.test(f))) throw new Error("Unexpected prior result.");
}

function retryParent(run: RunState, runDir: string, dir: string, attempts: AttemptRecord[], timeout: AttemptRecord,
  claim: ClaimRecord, initial: Message): string {
  const result = run.result_branch;
  if (!run.recovery) throw new Error("Missing Core recovery chain for the initial task.");
  if (!result || run.wakes?.length !== 4 || run.outcome !== "failed" ||
    run.failure?.agent !== run.solo_agent || run.failure?.attempts !== 1 || Object.keys(run.active ?? {}).length ||
    run.failure.tried?.some(t => t.kind !== "timeout") || run.commit_block || run.verification ||
    run.verify?.length || run.done_rejections || run.verify_done) {
    throw new Error("Expected four failed Solo wakes ending in a single timeout without delivery.");
  }
  checkInitialTask(runDir, run, initial);
  const firstId = attempts.find(a => a.n === 3)?.claim_id;
  if (!firstId || firstId === claim.id || !/^[\w-]+$/.test(firstId) || claim.id !== timeout.claim_id) {
    throw new Error("Missing distinct rate-limit claim.");
  }
  const ids = [firstId + "-a1", firstId + "-a2", firstId + "-a3", claim.id + "-a1"];
  checkRetryMail(runDir, ids, [firstId, claim.id], initial);
  const first = loadClaim(runDir, firstId);
  if (first.id !== firstId || [first, claim].some(c => c.status !== "abandoned" || c.agent !== run.solo_agent ||
    c.read_only || !isDeepStrictEqual(c.message_ids, [initial.meta.id]) || !isDeepStrictEqual(c.files, [initial.file]))) {
    throw new Error("Expected two abandoned claims for the same initial task.");
  }

  // Use authenticated dispatcher events in order. Error strings and sorted filenames
  // alone cannot establish a cause, a worktree, or the first closing commit.
  const events = checkRecovery(runDir, run).filter(e =>
    !["task", "plan", "progress", "decision", "correction", "error", "handoff", "impl-dispatch"].includes(e.source));
  const saved = events.find(e => e.source === "end" && e.round === 3)?.head;
  if (!saved || !objectId.test(saved) || !objectId.test(result.base) ||
    git(dir, ["show", "-s", "--format=%P", saved]) !== result.base) {
    throw new Error("Missing original saved head or wrong base parent.");
  }
  const tree = git(dir, ["rev-parse", saved + "^{tree}"]);
  let before = git(dir, ["rev-parse", saved + "^1^{tree}"]);
  if (tree === before || git(dir, ["rev-parse", "HEAD^{tree}"]) !== tree) {
    throw new Error("Expected a nonempty original change and an unchanged closing tree.");
  }
  const brief = briefOf(initial.body);
  const handling = [{ from: "user", type: "task", subject: initial.meta.subject,
    ...(brief !== undefined && { brief }), digest: digestOf("task", initial.body) }];
  const prior: string[] = [];
  for (let round = 1; round <= 4; round++) {
    const last = round === 4;
    const kind = last ? "timeout" : "rate_limit";
    const head = last ? saved : result.base;
    const owner = last ? claim : first;
    const n = last ? 1 : round;
    const id = ids[round - 1]!;
    const a = loadAttempt(runDir, id);
    const wake = run.wakes[round - 1];
    if (a.id !== id || a.claim_id !== owner.id || a.agent !== owner.agent || a.n !== n || a.status !== "failed" ||
      !a.started_at || !a.finished_at || !a.error || a.timeout_pending !== (last ? true : undefined) || !isDeepStrictEqual(a.parked, []) ||
      wake?.round !== round || wake.agent !== owner.agent || wake.ok !== false || wake.sent?.length || wake.read_only ||
      wake.error !== a.error || (wake.kind !== undefined && wake.kind !== kind) ||
      !isDeepStrictEqual(wake.handling, handling) || (last && a.id !== timeout.id)) {
      throw new Error("Inconsistent " + kind + " attempt or wake at round " + round);
    }

    function take(source: string) {
      const event = events.shift();
      if (event?.source !== source || event.round !== round || event.attempt !== id || event.head !== head ||
        event.id !== recoveryEventId(run.run_id, source, id)) {
        throw new Error("Missing or inconsistent " + source + " evidence at round " + round);
      }
      return event;
    }
    const input = take("input");
    const output = take("output").data;
    const workspace = take("workspace").data;
    if (input.data.agent !== owner.agent || !wake.runtime || input.data.runtime !== wake.runtime ||
      input.data.cwd !== dir || input.data.tree !== before || input.data.fix ||
      !isDeepStrictEqual(input.data.messageIds, owner.message_ids) || !isDeepStrictEqual(input.data.prior, prior)) {
      throw new Error("Changed task, role, worktree or retry history at round " + round);
    }
    if (!isDeepStrictEqual(output.related, [input.id]) || output.ok !== false || output.kind !== kind ||
      output.cancelled || output.reply !== undefined || output.failedOutput !== "omitted" ||
      workspace.ok !== false || workspace.kind !== kind) {
      throw new Error("Expected matching failed " + kind + " output and workspace at round " + round);
    }
    // Even complete reported events need the caller's independent local-only check.
    if (output.toolCoverage !== "reported-only" || output.omitted !== 0 || !Array.isArray(output.tools) ||
      output.tools.some(t => !["command_execution", "file_change"].includes(t?.tool) ||
        !["item.started", "item.completed"].includes(t.type) || !/^[a-f0-9]{64}$/.test(t.digest))) {
      throw new Error("Incomplete or potentially external tool activity at round " + round);
    }
    if (typeof workspace.tree !== "string" || !objectId.test(workspace.tree)) {
      throw new Error("Missing workspace tree at round " + round);
    }
    before = workspace.tree;
    prior.unshift(id);
    if (round >= 3) {
      const end = events.shift();
      const tip = last ? result.head : saved;
      if (end?.source !== "end" || end.round !== round || end.head !== tip || end.data.endReason !== "lead_failed" ||
        end.data.outcome !== "failed" || !isDeepStrictEqual(end.data.result, { ...result, head: tip }) || before !== tree) {
        throw new Error("Missing or changed saved result at round " + round);
      }
    }
  }
  if (events.length) throw new Error("Unexpected additional recovery output.");
  return saved;
}

export function reconcileLocalTimeout(token: string, run: RunState, project: ResolvedProject, runDir: string, dir: string): void {
  const pending = listAttempts(runDir);
  const retry = run.rounds === 4 && pending.length === 4;
  const attempt = retry ? pending.find(a => a.timeout_pending) : pending[0];
  if (attempt?.n !== 1 || (!retry && (pending.length !== 1 || run.rounds !== 1)) ||
    run.solo_agent !== project.lead || run.workspace_mode !== "worktree" ||
    run.workflow || run.review || run.review_target || run.reopened?.length) {
    throw new Error("Expected one initial Solo timeout or three rate limits followed by one timeout.");
  }
  if (retry && !/^[\w-]+$/.test(attempt.claim_id)) throw new Error("Invalid timeout claim.");
  const claim = loadClaim(runDir, attempt.claim_id);
  if (!retry) checkLocalReceipt(token, run, attempt, claim, dir);
  const queue = listUnread(project, project.lead);
  const initial = queue.find(m => m.meta.id === claim.message_ids[0]);
  const journal = new RouteJournal(runDir);
  const source = "local-timeout:" + token;
  const prior = journal.get(source, project.lead);
  if (initial?.meta.type !== "task" || initial.meta.from !== "user" || initial.file !== claim.files[0] ||
    queue.some(m => m !== initial && m.meta.id !== prior?.msg_id)) throw new Error("Unexpected timeout mailbox.");
  if (retry) {
    const parent = retryParent(run, runDir, dir, pending, attempt, claim, initial);
    checkBoundReceipt(parent, token, run, attempt, claim, dir);
  }
  // Persist an idempotent verification request before retiring the original input.
  // Preserve the failed attempt and abandoned claim for audit, never synthesize a verdict.
  deliverOnce(project, journal, source, {
    from: "user", to: project.lead, type: "task", subject: "Verify preserved local result after timeout",
    body: "Local receipt " + token + ". Do not replay the original task or any external action. This is a verification-only regression test. Compare the preserved result with the original requirements at " + JSON.stringify(join(runDir, "task.md")) + ". " +
      "Do not change files. Run only the authorized targeted check, if specified. Core handles all subsequent pipeline stages. Report gaps honestly, then send done.",
  });
  commitClaim(runDir, claimMessages(runDir, project.lead, [initial]).id);
}
