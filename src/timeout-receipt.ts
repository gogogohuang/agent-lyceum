import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkRecovery, recoveryEventId, requiredText } from "./recovery.js";
import { taskMessageBody, TASK_INLINE_MAX } from "./task.js";
import { digestOf as evidenceDigest } from "./review-evidence.js";
import { briefOf, digestOf } from "./format.js";
import { assertRealChain, isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import type { AttemptRecord, ClaimRecord } from "./message-store.js";
import type { RunState } from "./run-store.js";
import { dirtyPaths, git } from "./worktree.js";
import { listUnread, deliverOnce, parseRaw, serialize, type DeliverInput, type Message } from "./mailbox.js";
import { attemptOutboxDir, mailDir, RouteJournal, checkedReadDestination, claimMessages, commitClaim, deterministicId, fault, parseMailEvidence, validMailAttempt, validMailClaim, type JournalEntry } from "./message-store.js";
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
  checkBoundReceipt(run.result_branch?.base, undefined, token, run, attempt, claim, dir);
}

function checkBoundReceipt(parent: string | undefined, digest: string | undefined, ...args: Parameters<typeof checkLocalReceipt>): void {
  const [token, run, attempt, claim, dir] = args;
  const fields = [run.run_id, attempt.id, run.result_branch?.head];
  if (digest) fields.push(digest);
  const result = run.result_branch;
  if (!run.lead_workspace || !run.solo_agent || run.end_reason !== "lead_failed" ||
    !result || !result.files || result.patch_base || result.base === result.head ||
    !objectId.test(result.head) ||
    token !== fields.join(":") ||
    attempt.status !== "failed" || !attempt.timeout_pending ||
    (digest ? !isDeepStrictEqual(attempt.parked, ["result.md"]) : attempt.parked?.length) ||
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
function checkSavedMail(runDir: string, ids: string[], claims: string[], initial: Message, draft: string | undefined, request: string[]): void {
  const mail = mailDir(runDir);
  const expected = new Set([initial.file, ...claims.map(id => join(mail, "claims", id + ".json")),
    ...ids.map(id => join(mail, "attempts", id + ".json"))]);
  if (draft) expected.add(draft);
  for (const file of request) expected.add(file);
  const logs = new Set(ids.map(id => join(mail, "attempts", id, "log")));
  function inspect(dir: string): void {
    if (!isRealDir(dir)) throw new Error("Unsafe retry mailbox.");
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (draft && dir === dirname(draft)) throw new Error("Unexpected parked output directory.");
        if (!logs.has(file)) inspect(file);
      } else if (!entry.isFile() || !expected.delete(file)) {
        throw new Error("Unexpected retry mail, claim, attempt or parked output.");
      }
    }
  }
  inspect(mail);
  if (expected.size) throw new Error("Missing initial mail, claim, attempt record or parked result.");
  if (readdirSync(runDir).some(f => /^(result|done-\d+)\.md$/.test(f))) throw new Error("Unexpected prior result.");
}

// Only called after inspecting the entire mailbox, including every parent directory.
// Hash the original bytes. Never route, quote or attach the parked body.
function partialDigest(file: string): string {
  const read = readRegularFileCappedNoFollow(file, 64 * 1024, { singleLink: true });
  if (!read.ok || read.truncated || read.size !== read.buf.length) {
    throw new Error("Unsafe, missing or oversized parked result.md (64 KiB maximum).");
  }
  const text = read.buf.toString("utf8");
  const lines = text.split(/\r?\n/, 5);
  const header = lines.slice(1, 4);
  const invalid = new Error("Expected a single explicit done/partial result.md header and body.");
  if (!Buffer.from(text).equals(read.buf) || text.includes("\0") || lines[0] !== "---" || lines[4] !== "---" ||
    !header.includes("type: done") || !header.includes("outcome: partial") ||
    !header.some(line => /^subject: [^!&*\s][^\r\n]{0,511}$/.test(line))) throw invalid;
  // Don't propagate parser diagnostics containing untrusted text.
  try {
    const { data, body } = parseRaw(text);
    if (data.type !== "done" || data.outcome !== "partial" || typeof data.subject !== "string" || !data.subject.trim() || !body) throw invalid;
  } catch {
    throw invalid;
  }
  return createHash("sha256").update(read.buf).digest("hex");
}

function readTimeoutClaim(runDir: string, id: string): ClaimRecord {
  const invalid = new Error("Invalid timeout claim. Preserve evidence and do not replay.");
  if (!/^[\w-]+$/.test(id)) throw invalid;
  const read = readRegularFileCappedNoFollow(join(mailDir(runDir), "claims", id + ".json"), 64 * 1024, { singleLink: true });
  if (!read.ok || read.truncated || read.size !== read.buf.length) throw invalid;
  try {
    const c = parseMailEvidence(read.buf, invalid);
    if (!validMailClaim(c, id + ".json")) throw invalid;
    return c;
  } catch {
    throw invalid;
  }
}

function checkSavedHistory(run: RunState, project: ResolvedProject, runDir: string, dir: string,
  attempts: AttemptRecord[], timeout: AttemptRecord, claim: ClaimRecord, initial: Message, token: string, request: string[]): void {
  const single = run.rounds === 1;
  const result = run.result_branch;
  if (!run.recovery) throw new Error("Missing Core recovery chain for the initial task.");
  if (!result || run.wakes?.length !== run.rounds || run.outcome !== "failed" ||
    run.failure?.agent !== run.solo_agent || run.failure?.attempts !== 1 || Object.keys(run.active ?? {}).length ||
    run.failure.tried?.some(t => t.kind !== "timeout") || run.commit_block || run.verification ||
    run.verify?.length || run.done_rejections || run.verify_done || run.pr_url || run.reviews?.length ||
    run.review_rounds || run.verify_rejections || run.verify_rejected?.length || run.needs_human_review) {
    throw new Error("Expected failed Solo wakes ending in a single timeout without delivery.");
  }
  checkInitialTask(runDir, run, initial);
  const firstId = single ? claim.id : attempts.find(a => a.n === 3)?.claim_id;
  if (!firstId || (!single && firstId === claim.id) || !/^[\w-]+$/.test(firstId) || claim.id !== timeout.claim_id) {
    throw new Error("Invalid timeout or rate-limit claim.");
  }
  const ids = single ? [claim.id + "-a1"] : [firstId + "-a1", firstId + "-a2", firstId + "-a3", claim.id + "-a1"];
  const draft = single && token.split(":").length === 4 ? join(attemptOutboxDir(runDir, ids[0]!), "result.md") : undefined;
  checkSavedMail(runDir, ids, single ? [claim.id] : [firstId, claim.id], initial, draft, request);
  const first = single ? claim : readTimeoutClaim(runDir, firstId);
  if (first.id !== firstId || [first, claim].some(c => c.status !== "abandoned" || c.agent !== run.solo_agent ||
    c.read_only || !isDeepStrictEqual(c.message_ids, [initial.meta.id]) || !isDeepStrictEqual(c.files, [initial.file]))) {
    throw new Error("Expected abandoned claims for the same initial task.");
  }

  // Use authenticated dispatcher events in order. Error strings and sorted filenames
  // alone cannot establish a cause, a worktree, or the first closing commit.
  const events = checkRecovery(runDir, run).filter(e =>
    !["task", "plan", "progress", "decision", "correction", "error", "handoff", "impl-dispatch"].includes(e.source));
  const saved = events.find(e => e.source === "end" && e.round === (single ? 1 : 3))?.head;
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
  for (let round = 1; round <= run.rounds; round++) {
    const last = round === run.rounds;
    const kind = last ? "timeout" : "rate_limit";
    const head = last && !single ? saved : result.base;
    const owner = last ? claim : first;
    const n = last ? 1 : round;
    const id = ids[round - 1]!;
    const a = attempts.find(record => record.id === id);
    const wake = run.wakes[round - 1];
    if (!a || a.claim_id !== owner.id || a.agent !== owner.agent || a.n !== n || a.status !== "failed" ||
      !a.error || a.timeout_pending !== (last ? true : undefined) ||
      !isDeepStrictEqual(a.parked, draft ? ["result.md"] : []) ||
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
    if (single) {
      const { pipeline, verify } = project;
      const commands = verify?.commands.map(cmd => ({ name: cmd.name, digest: evidenceDigest(cmd) }));
      if (!pipeline.enabled || !pipeline.reviewer || pipeline.reviewer === owner.agent || !commands?.length ||
        !isDeepStrictEqual(input.data.pipeline, pipeline) || !isDeepStrictEqual(input.data.verify, commands)) {
        throw new Error("Missing or changed verification pipeline or independent reviewer.");
      }
    }
    if ((single && (wake.session || input.data.resumed)) || input.data.agent !== owner.agent ||
      !wake.runtime || input.data.runtime !== wake.runtime ||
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
    if (wake.runtime !== "codex" || output.toolCoverage !== "reported-only" || output.omitted !== 0 || !Array.isArray(output.tools) ||
      (single && !output.tools.some(t => t?.type === "item.completed")) ||
      output.tools.some(t => !["command_execution", "file_change"].includes(t?.tool) ||
        !["item.started", "item.completed"].includes(t.type) || typeof t.digest !== "string" || !/^[a-f0-9]{64}$/.test(t.digest))) {
      throw new Error("Incomplete or potentially external tool activity at round " + round);
    }
    if (workspace.scopeError !== undefined || workspace.snapshotGap !== undefined) {
      throw new Error("Workspace scope or snapshot failed. Inspect the saved changes and start a new authorized run.");
    }
    if (typeof workspace.tree !== "string" || !objectId.test(workspace.tree)) {
      throw new Error("Missing workspace tree at round " + round);
    }
    before = workspace.tree;
    prior.unshift(id);
    if (single || round >= 3) {
      const end = events.shift();
      const tip = last ? result.head : saved;
      if (end?.source !== "end" || end.round !== round || end.head !== tip || end.data.endReason !== "lead_failed" ||
        end.data.outcome !== "failed" || !isDeepStrictEqual(end.data.result, { ...result, head: tip }) || before !== tree) {
        throw new Error("Missing or changed saved result at round " + round);
      }
    }
  }
  if (events.length) throw new Error("Unexpected additional recovery output.");
  const digest = draft ? partialDigest(draft) : undefined;
  if (digest && token.split(":")[3] !== digest) throw new Error("Missing or mismatched parked result.md SHA256 receipt.");
  checkBoundReceipt(single ? result.base : saved, digest, token, run, timeout, claim, dir);
}

// Distinguish a durable intent, a written request and a completed delivery.
// Validate all evidence before advancing the journal or retiring the original.
function checkSavedRequest(project: ResolvedProject, runDir: string, initial: Message, source: string,
  input: DeliverInput, prior: JournalEntry, queue: Message[], allowHistory: boolean): { files: string[]; state: "planned" | "written" | "delivered" } {
  const changed = new Error("Missing or changed verification request. Do not replay.");
  function read(file: string): Buffer {
    const saved = readRegularFileCappedNoFollow(file, 64 * 1024, { singleLink: true });
    if (!saved.ok || saved.truncated || saved.size !== saved.buf.length) throw changed;
    return saved.buf;
  }
  // Don't propagate parser diagnostics containing untrusted text.
  try {
    const { from, to, type, subject, body } = input;
    const { msg_id: id, file: name, created } = prior;
    if (prior.source !== source || prior.to !== to || typeof name !== "string" || typeof created !== "string" ||
      id !== deterministicId(source, to) || id === initial.meta.id || !/^\d{8}T\d{9}Z$/.test(name.slice(0, 19)) ||
      name.slice(19) !== "-" + from + "-" + id + ".md" || new Date(created).toISOString() !== created) throw changed;
    const log = join(mailDir(runDir), "journal.jsonl");
    // Compare the written text, since JSON.parse silently drops duplicate keys.
    const raw = read(log);
    const text = raw.toString("utf8");
    if (!Buffer.from(text).equals(raw) || !text.endsWith("\n")) throw changed;
    // Remove exactly the writer's terminal newline. Every remaining line is a record.
    const lines = text.slice(0, -1).split("\n");
    const intent = JSON.stringify({ t: "intent", source, to, msg_id: id, file: name, created });
    const delivered = JSON.stringify({ t: "delivered", source, to });
    // A three-field single timeout may have unrelated journal history. Keep
    // every record that refers to this route, message or filename, and require
    // the same exact writer bytes and ordering as the isolated histories.
    const relevant = allowHistory ? lines.filter(line => {
      const value = parseMailEvidence(Buffer.from(line), changed);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw changed;
      const record = value as Record<string, unknown>;
      if (record.t !== "intent" && record.t !== "delivered" && record.t !== "assign") throw changed;
      return (record.source === source && record.to === to) || record.msg_id === id || record.file === name;
    }) : lines;
    if (!isDeepStrictEqual(relevant, prior.delivered ? [intent, delivered] : [intent])) throw changed;
    const inbox = dirname(initial.file);
    const file = join(inbox, name);
    const requests = queue.filter(m => m !== initial);
    // Only confirmed absence before delivery permits writing the planned file.
    // A malformed, unreadable or linked entry must never be treated as absent.
    if (!readdirSync(inbox).includes(name)) {
      if (prior.delivered || requests.length !== 0) throw changed;
      return { files: [log], state: "planned" };
    }
    if (requests.length !== 1 || requests[0]?.file !== file || requests[0].meta.id !== id) throw changed;
    const want = serialize({ id, from, to, thread: id, type, subject, created,
      ...(project.run?.layout === "run" ? { run_id: project.run.id } : {}) }, body);
    if (!read(file).equals(Buffer.from(want))) throw changed;
    return { files: [log, file], state: prior.delivered ? "delivered" : "written" };
  } catch {
    throw changed;
  }
}

// A crash after claiming the original but before committing leaves one extra claim,
// possibly abandoned by recovery. Require exactly the writer's fields and unambiguous values.
function checkSavedRetirement(file: string, name: string, agent: string, initial: Message, prior: JournalEntry): string {
  const changed = new Error("Changed or ambiguous retirement claim. Do not replay.");
  const read = readRegularFileCappedNoFollow(file, 64 * 1024, { singleLink: true });
  if (!read.ok || read.truncated || read.size !== read.buf.length) throw changed;
  // Don't propagate parser diagnostics containing untrusted text.
  try {
    const record = parseMailEvidence(read.buf, changed);
    if (!validMailClaim(record, name)) throw changed;
    const { id, status, created } = record;
    const stamp = id.slice(0, id.indexOf("-"));
    const nonce = id.slice(-6);
    const millis = Number.parseInt(stamp, 36);
    if (!Number.isSafeInteger(millis) || millis < 0 || millis.toString(36) !== stamp ||
      !/^[a-f0-9]{6}$/.test(nonce) || id !== stamp + "-" + agent + "-" + nonce ||
      millis > Date.parse(created) || millis < Date.parse(prior.created) || name !== id + ".json" || (status !== "claimed" && status !== "abandoned") ||
      new Date(created).toISOString() !== created || created < prior.created) throw changed;
    const want = { id, agent, message_ids: [initial.meta.id], files: [initial.file], status, created };
    if (!isDeepStrictEqual(record, want)) throw changed;
    return id;
  } catch {
    throw changed;
  }
}

export function reconcileLocalTimeout(token: string, run: RunState, project: ResolvedProject, runDir: string, dir: string): void {
  assertRealChain(runDir, join(mailDir(runDir), "attempts"), "Timeout attempts");
  // Validate attempt files by filename before trusting parsed IDs. This is
  // read-only and cannot protect a separate, earlier recoverRunMail invocation.
  const attemptsDir = join(mailDir(runDir), "attempts");
  const pending = readdirSync(attemptsDir).filter(name => name.endsWith(".json")).sort().map(name => {
    const invalid = new Error("Unexpected retry mail or invalid timeout attempt. Preserve evidence and do not replay.");
    const read = readRegularFileCappedNoFollow(join(attemptsDir, name), 1024 * 1024, { singleLink: true });
    if (!read.ok || read.truncated || read.size !== read.buf.length) throw invalid;
    try {
      const a = parseMailEvidence(read.buf, invalid);
      if (!validMailAttempt(a, name) || !/^[\w-]+$/.test(a.claim_id)) throw invalid;
      return a;
    } catch {
      throw invalid;
    }
  });
  const retry = run.rounds === 4 && pending.length === 4;
  const attempt = retry ? pending.find(a => a.timeout_pending) : pending[0];
  if (attempt?.n !== 1 || (!retry && (pending.length !== 1 || run.rounds !== 1)) ||
    run.solo_agent !== project.lead || run.workspace_mode !== "worktree" ||
    run.workflow || run.review || run.review_target || run.reopened?.length) {
    throw new Error("Expected one initial Solo timeout or three rate limits followed by one timeout.");
  }
  const partial = !retry && token.split(":").length === 4;
  if (partial && (project.run?.layout !== "run" || project.run.id !== run.run_id || project.run.dir !== runDir)) {
    throw new Error("Expected the original run-local mailbox.");
  }
  if (!/^[\w-]+$/.test(attempt.claim_id) || attempt.id !== attempt.claim_id + "-a1") throw new Error("Invalid timeout claim.");
  assertRealChain(runDir, attemptOutboxDir(runDir, attempt.id), "Timeout outbox");
  assertRealChain(runDir, join(mailDir(runDir), "claims"), "Timeout claims");
  const claim = readTimeoutClaim(runDir, attempt.claim_id);
  if (!retry && !partial) {
    if (attempt.parked?.length) throw new Error("Three-field receipts cannot confirm parked output. Do not replay.");
    checkLocalReceipt(token, run, attempt, claim, dir);
    const box = attemptOutboxDir(runDir, attempt.id);
    if (isRealDir(box) && readdirSync(box).length) throw new Error("Unrecorded parked output.");
  }
  const queue = listUnread(project, project.lead);
  const initial = queue.find(m => m.meta.id === claim.message_ids[0]);
  const journal = new RouteJournal(runDir);
  const source = "local-timeout:" + token;
  const prior = journal.get(source, project.lead);
  if (initial?.meta.type !== "task" || initial.meta.from !== "user" || initial.file !== claim.files[0] ||
    queue.some(m => m !== initial && m.meta.id !== prior?.msg_id)) throw new Error("Unexpected timeout mailbox.");
  const original = lstatSync(initial.file);
  if (!original.isFile() || original.nlink !== 1) throw new Error("Unsafe original timeout mail. Preserve evidence and do not replay.");
  const request: DeliverInput = {
    from: "user", to: project.lead, type: "task", subject: "Verify preserved local result after timeout",
    body: "Local receipt " + token + ". Do not replay the original task or any external action. This is a verification-only regression test. Compare the preserved result with the original requirements at " + JSON.stringify(join(runDir, "task.md")) + ". " +
      "Do not change files. Run only the authorized targeted check, if specified. Core must still run the full verification pipeline and independent review. Report gaps honestly, then send done.",
  };
  // Every receipt must authenticate an existing request before advancing its
  // journal or retiring the original, including a timeout with no parked mail.
  const checked = prior ? checkSavedRequest(project, runDir, initial, source, request, prior, queue, !retry && !partial) : undefined;
  const requestState = checked?.state;
  let retirement: string | undefined;
  if (retry || partial || run.recovery || project.pipeline.enabled) {
    const saved = checked?.files ?? [];
    if (prior && requestState === "delivered") {
      const claimsDir = join(mailDir(runDir), "claims");
      const known = new Set(pending.map(a => a.claim_id + ".json"));
      const extra = readdirSync(claimsDir).filter(name => !known.has(name));
      // More than one extra claim is ambiguous: checkSavedMail rejects them all.
      if (extra.length === 1) {
        const name = extra[0]!;
        const file = join(claimsDir, name);
        retirement = checkSavedRetirement(file, name, project.lead, initial, prior);
        saved.push(file);
      }
    }
    checkSavedHistory(run, project, runDir, dir, pending, attempt, claim, initial, token, saved);
  }
  checkedReadDestination(initial.file);
  // Persist an idempotent verification request before retiring the original input.
  // Preserve the failed attempt and abandoned claim for audit, never synthesize a verdict.
  if (requestState === "written") {
    // route:written persisted the exact request. Complete only its journal entry.
    journal.delivered(source, project.lead);
    fault("route:delivered");
  } else if (requestState !== "delivered") {
    // A fresh route or a validated intent with no file uses normal delivery.
    deliverOnce(project, journal, source, request);
  }
  const route = journal.get(source, project.lead);
  if (!route?.delivered) throw new Error("Missing verification delivery. Do not replay.");
  const { msg_id: id, created, file } = route;
  const { from, to, type, subject } = request;
  const body = serialize({ id, from, to, thread: id, type, subject, created,
    ...(project.run?.layout === "run" ? { run_id: project.run.id } : {}) }, request.body);
  commitClaim(runDir, retirement ?? claimMessages(runDir, project.lead, [initial]).id,
    project.paths.inboxRoot, { source, to, id, file, created, body });
}
