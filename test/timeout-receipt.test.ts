import { readdirSync } from "node:fs";
import { RouteJournal } from "../src/message-store.js";
import { checkRecovery } from "../src/recovery.js";
import { recoverRunMail, setFaultHook } from "../src/message-store.js";
import { createHash } from "node:crypto";
import { digestOf as evidenceDigest } from "../src/review-evidence.js";
import { briefOf, digestOf } from "../src/format.js";
import { record, startRecovery } from "../src/recovery.js";
import { prepareTask, taskMessageBody } from "../src/task.js";
import { memoryRetrievalQuery } from "../src/memory-retrieval-context.js";
import { assignmentFocus, runtimeSkills } from "../src/runtime-skills.js";
import { expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { git, initGitRepo } from "./helpers.js";
import { checkLocalReceipt } from "../src/timeout-receipt.js";
import { makeEnv } from "./helpers.js";
import { abandonClaim, beginAttempt, claimMessages, finishAttempt, loadClaim, markTimeoutPending, parkOutbox } from "../src/message-store.js";
import { bindRunProject, type RunState } from "../src/run-store.js";
import { deliver, ensureAgentDirs, listUnread } from "../src/mailbox.js";
import { reconcileLocalTimeout } from "../src/timeout-receipt.js";

it("AC55 accepts only the explicitly reconciled Solo attempt on its exact clean local result", () => {
  const dir = mkdtempSync(join(tmpdir(), "receipt-"));
  try {
    initGitRepo(dir);
    const base = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "test.ts"), "test");
    git(dir, "add", "test.ts");
    git(dir, "commit", "-qm", "test");
    const head = git(dir, "rev-parse", "HEAD");
    const claim = { id: "c", agent: "dev", status: "abandoned" as const, message_ids: ["m"] };
    const attempt = { id: "c-a1", claim_id: "c", agent: "dev", status: "failed" as const, timeout_pending: true as const, parked: [] };
    const run = { run_id: "r", solo_agent: "dev", end_reason: "lead_failed", lead_workspace: true,
      result_branch: { head, base, branch: "main", files: 1 } } as const;
    const token = "r:c-a1:" + head;
    const check = () => checkLocalReceipt(token, run, attempt, claim, dir);
    expect(check()).toBeUndefined();
    for (const bad of ["", head, "r:c-a1:" + base, "r:other:" + head, "other:c-a1:" + head]) {
      expect(() => checkLocalReceipt(bad, run, attempt, claim, dir)).toThrow();
    }
    expect(() => checkLocalReceipt(token, { ...run, solo_agent: undefined }, attempt, claim, dir)).toThrow();
    expect(() => checkLocalReceipt(token, run, { ...attempt, parked: ["mail"] }, claim, dir)).toThrow();
    expect(() => checkLocalReceipt(token, run, attempt, { ...claim, message_ids: ["m", "n"] }, dir)).toThrow();
    writeFileSync(join(dir, "unexpected"), "dirty");
    expect(check).toThrow();
    git(dir, "add", "unexpected");
    git(dir, "commit", "-qm", "moved");
    expect(check).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


function singleTimeoutFixture() {
  const env = makeEnv();
  try {
    const baseProject = env.project();
    const dir = join(env.root, "isolated");
    initGitRepo(dir);
    const base = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "test.ts"), "test");
    git(dir, "add", "test.ts");
    git(dir, "commit", "-qm", "local");
    const head = git(dir, "rev-parse", "HEAD");
    const runDir = join(baseProject.paths.runs, "r");
    const project = bindRunProject(baseProject, runDir, "run");
    ensureAgentDirs(project, project.lead);
    const original = deliver(project, {from: "user", to: project.lead, type: "task", subject: "old", body: "do not repeat this action"});
    const claim = claimMessages(runDir, project.lead, [original]);
    const attempt = beginAttempt(runDir, claim.id);
    markTimeoutPending(runDir, attempt);
    finishAttempt(runDir, attempt.id, "failed", { parked: [] });
    abandonClaim(runDir, claim.id);
    const run = { run_id: "r", solo_agent: project.lead, workspace_mode: "worktree", rounds: 1,
      end_reason: "lead_failed", lead_workspace: true, result_branch: { head, base, branch: "main", files: 1 } } as RunState;
    const check = (sha: string) => reconcileLocalTimeout("r:" + attempt.id + ":" + sha, run, project, runDir, dir);
    return { env, base, head, runDir, project, original, claim, attempt, check };
  } catch (error) {
    env.cleanup();
    throw error;
  }
}

it.each(["route:written", "route:delivered"])("AC55.4 recovers exact three-field verification mail once after %s with earlier journal history", boundary => {
  const { env, head, runDir, project, original, claim, attempt, check } = singleTimeoutFixture();
  try {
    const history = new RouteJournal(runDir);
    history.intent({ source: "earlier", to: project.lead, msg_id: "1234abcd", file: "20260101T000000000Z-user-1234abcd.md", created: "2026-01-01T00:00:00.000Z" });
    history.delivered("earlier", project.lead);
    const journal = join(runDir, "mail", "journal.jsonl");
    const prefix = readFileSync(journal, "utf8");
    setFaultHook(step => {
      if (step === boundary) throw new Error("single timeout crash");
    });
    try {
      expect(() => check(head)).toThrow("single timeout crash");
    } finally {
      setFaultHook(undefined);
    }
    const queue = () => listUnread(project, project.lead);
    expect(queue()).toHaveLength(2);
    const request = queue().find(m => m.meta.id !== original.meta.id)!;
    const bytes = readFileSync(request.file);
    const failed = join(runDir, "mail", "attempts", attempt.id + ".json");
    const audit = readFileSync(failed);
    const log = readFileSync(journal, "utf8");
    expect(log.startsWith(prefix)).toBe(true);
    const conflict = placeRetirementConflict(original.file);
    const before = snapshotRecoveryMail(runDir);
    expect(() => check(head)).toThrow(/conflict/i);
    expect(snapshotRecoveryMail(runDir)).toEqual(before);
    rmSync(conflict);
    check(head);
    expect(queue().map(m => m.meta.id)).toEqual([request.meta.id]);
    expect(readFileSync(request.file)).toEqual(bytes);
    expect(readFileSync(failed)).toEqual(audit);
    expect(loadClaim(runDir, claim.id).status).toBe("abandoned");
    const completed = readFileSync(journal, "utf8");
    expect(completed.startsWith(prefix)).toBe(true);
    expect(completed.slice(prefix.length).trimEnd().split("\n").map(line => JSON.parse(line).t)).toEqual(["intent", "delivered"]);
    if (boundary === "route:delivered") expect(completed).toBe(log);
    const stable = snapshotRecoveryMail(runDir);
    expect(() => check(head)).toThrow();
    expect(snapshotRecoveryMail(runDir)).toEqual(stable);
  } finally {
    setFaultHook(undefined);
    env.cleanup();
  }
});

it.each(["route:written", "route:delivered"])("AC55.4 rejects changed three-field verification body after %s before any mutation", boundary => {
  const { env, head, runDir, project, original, claim, check } = singleTimeoutFixture();
  try {
    setFaultHook(step => {
      if (step === boundary) throw new Error("single timeout crash");
    });
    try {
      expect(() => check(head)).toThrow("single timeout crash");
    } finally {
      setFaultHook(undefined);
    }
    const queue = () => listUnread(project, project.lead);
    expect(queue()).toHaveLength(2);
    const request = queue().find(m => m.meta.id !== original.meta.id)!;
    const raw = readFileSync(request.file, "utf8");
    const changed = raw.replace("Do not replay", "Replay");
    expect(changed).not.toBe(raw);
    writeFileSync(request.file, changed);
    expect(queue().map(m => m.meta.id).sort()).toEqual([original.meta.id, request.meta.id].sort());
    const before = snapshotRecoveryMail(runDir);
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(() => check(head)).toThrow(/changed verification request/);
      expect(snapshotRecoveryMail(runDir)).toEqual(before);
      expect(loadClaim(runDir, claim.id).status).toBe("abandoned");
    }
    writeFileSync(request.file, raw);
    check(head);
    expect(queue().map(m => m.meta.id)).toEqual([request.meta.id]);
    expect(readFileSync(request.file, "utf8")).toBe(raw);
  } finally {
    setFaultHook(undefined);
    env.cleanup();
  }
});

it("AC55 confirms only a local receipt once, preserves audit and never resends the timed-out task", () => {
  const { env, base, head, runDir, project, original, claim, check } = singleTimeoutFixture();
  try {
    expect(() => check(base)).toThrow();
    expect(listUnread(project, project.lead).map(m => m.meta.id)).toEqual([original.meta.id]);
    check(head);
    expect(() => check(head)).toThrow();
    expect(loadClaim(runDir, claim.id).status).toBe("abandoned");
    const queue = listUnread(project, project.lead);
    expect(queue).toHaveLength(1);
    expect(queue[0]!.body).toContain("Do not replay");
    expect(queue[0]!.body).not.toContain("do not repeat this action");
    vi.stubEnv("HOME", env.root);
    vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", join(env.root, "settings"));
    for (const runtime of ["claude-code", "codex"]) {
      const msg = queue[0]!;
      const choice = runtimeSkills({
        runtime, role: "developer", task: memoryRetrievalQuery(queue),
        assignment: assignmentFocus(msg.meta.subject, msg.body, true),
        home: join(env.root, "data"), project: "demo", roots: [], loaded: new Set(), budget: 8000,
      });
      expect(choice.sources.map(s => s.id)).toEqual(["skill:regression-test"]);
    }
  } finally {
    vi.unstubAllEnvs();
    env.cleanup();
  }
});

const draft = "---\ntype: done\nsubject: interrupted\noutcome: partial\n---\n## Result\nUNTRUSTED\n## Not done\nTests\n";
const hash = (data: string) => createHash("sha256").update(data).digest("hex");

function retryFixture(fault = "", partial = false) {
  const env = makeEnv();
  try {
    const baseProject = env.project();
    const dir = join(env.root, "isolated");
    initGitRepo(dir);
    const base = git(dir, "rev-parse", "HEAD");
    const runDir = join(baseProject.paths.runs, "r");
    const project = bindRunProject(baseProject, runDir, "run");
    const agent = project.lead;
    if (partial) {
      project.pipeline = { enabled: true, reviewer: "independent", maxReviewRounds: 2 };
      project.verify = { cross_runtime: true, bind_task: false, max_rejections: 2,
        commands: [{ name: "test", run: "npm test", timeout_sec: 600 }] };
    }
    ensureAgentDirs(project, agent);
    const task = prepareTask({ runDir, text: "# Original\nDo the original action", cwd: dir });
    const recovery = startRecovery(runDir, "policy");
    const original = deliver(project, { from: "user", to: agent, type: "task", ...taskMessageBody(task) });
    const first = claimMessages(runDir, agent, [original]);
    const wakes: RunState["wakes"] = [];
    const prior: string[] = [];
    let tree = git(dir, "rev-parse", "HEAD^{tree}");
    const result = { branch: "main", base, files: 1, patch: join(runDir, "lead.patch") };
    function fail(claim: typeof first, round: number, head: string) {
      const a = beginAttempt(runDir, claim.id);
      const loc = { round, attempt: a.id, head: fault === "retry head" && round === 4 ? base : head };
      const timeout = partial || round === 4;
      const kind = timeout ? "timeout" : "rate_limit";
      const error = timeout ? "timed out after 600s" : "429 Too Many Requests";
      const input = record(runDir, "input", a.id, loc, {
        agent, runtime: "codex", cwd: fault === "cwd" && (partial || round === 2) ? env.root : dir, tree, prior,
        pipeline: project.pipeline, verify: project.verify?.commands.map(cmd => ({ name: cmd.name, digest: evidenceDigest(cmd) })),
        messageIds: fault === "message" && round === 2 ? ["other"] : [original.meta.id],
      });
      record(runDir, "output", a.id, loc, {
        related: [input], ok: false, kind: fault === "cause" && round === 2 ? "quota" : fault === "timeout" && timeout ? "crash" : kind,
        failedOutput: "omitted", toolCoverage: fault === "unobservable" ? "unobservable" : "reported-only",
        omitted: fault === "incomplete" ? 1 : 0,
        tools: round === 1 && fault !== "empty" ? [{ type: fault === "started" ? "item.started" : "item.completed", digest: "a".repeat(64),
          tool: fault === "external" ? "mcp_tool_call" : fault === "unknown" ? "unknown" : "file_change" }] : [],
      });
      if (round === 1 && fault !== "empty commit") {
        writeFileSync(join(dir, "local"), "result");
        git(dir, "add", "local");
        tree = git(dir, "write-tree");
      }
      record(runDir, "workspace", a.id, loc, { kind, ok: false, tree });
      wakes.push({ agent, runtime: "codex", round, at: a.started_at, duration_ms: 1, ok: false, error,
        handling: [{ from: "user", type: "task", subject: original.meta.subject,
          brief: briefOf(original.body), digest: digestOf("task", original.body) }] });
      if (timeout) markTimeoutPending(runDir, a);
      const outbox = join(runDir, "mail", "outbox", agent);
      if (partial) writeFileSync(join(outbox, "result.md"), draft);
      finishAttempt(runDir, a.id, "failed", { error, parked: parkOutbox(runDir, outbox, a.id) });
      prior.unshift(a.id);
      return a;
    }
    function close(round: number, head: string) {
      record(runDir, "end", String(round), { round, head }, {
        endReason: "lead_failed", outcome: "failed", result: { ...result, head }, next: "resume",
      });
    }
    const initialAttempt = fail(first, 1, base);
    for (let n = 2; !partial && n <= 3; n++) fail(first, n, base);
    abandonClaim(runDir, first.id);
    if (fault === "base parent") git(dir, "commit", "--allow-empty", "--only", "-qm", "interloper");
    git(dir, "commit", "--allow-empty", "-qm", "save A");
    const saved = git(dir, "rev-parse", "HEAD");
    let retry = first;
    let attempt = initialAttempt;
    if (partial) {
      if (fault !== "missing A") close(1, saved);
    } else {
      if (fault !== "missing A") close(3, saved);
      retry = claimMessages(runDir, agent, [original]);
      attempt = fail(retry, 4, saved);
      abandonClaim(runDir, retry.id);
      if (fault === "parent") git(dir, "commit", "--allow-empty", "-qm", "interloper");
      if (fault === "tree") writeFileSync(join(dir, "local"), "changed");
      git(dir, "commit", "-a", "--allow-empty", "-qm", "save B");
      close(4, git(dir, "rev-parse", "HEAD"));
    }
    const head = git(dir, "rev-parse", "HEAD");
    if (fault === "extra output") record(runDir, "output", "extra", { round: 4, head }, { ok: true });
    const run = { run_id: "r", solo_agent: agent, workspace_mode: "worktree", rounds: partial ? 1 : 4, recovery, wakes,
      task_source: "text", active: {}, failure: { agent, attempts: 1 }, outcome: "failed",
      end_reason: "lead_failed", lead_workspace: true, result_branch: { ...result, head } } as RunState;
    const check = (sha = head, id = attempt.id) => reconcileLocalTimeout("r:" + id + ":" + sha, run, project, runDir, dir);
    const queue = () => listUnread(project, agent);
    const path = join(runDir, "mail", "attempts", attempt.id);
    return { check, queue, run, first, retry, saved, runDir, original, project, path, box: join(path, "outbox"), cleanup: () => env.cleanup() };
  } catch (error) {
    env.cleanup();
    throw error;
  }
}

it("AC55.4 binds only the new timeout and B, preserves both claims and queues verification once", () => {
  const f = retryFixture();
  try {
    expect(() => f.check(f.saved)).toThrow(/receipt/);
    expect(() => f.check(f.run.result_branch!.head + ":" + hash(draft))).toThrow(/receipt/);
    expect(() => f.check(undefined, f.first.id + "-a1")).toThrow(/receipt/);
    expect(f.queue().map(m => m.meta.id)).toEqual([f.original.meta.id]);
    f.check();
    expect(() => f.check()).toThrow();
    for (const c of [f.first, f.retry]) expect(loadClaim(f.runDir, c.id).status).toBe("abandoned");
    expect(f.queue().map(m => m.body)).toEqual([expect.stringContaining("Do not replay")]);
    expect(f.queue()[0]!.body).not.toContain("Do the original action");
  } finally {
    f.cleanup();
  }
});

it.each([
  ["cause", /rate_limit/], ["timeout", /timeout/], ["cwd", /worktree/], ["message", /task/],
  ["external", /tool activity/], ["incomplete", /tool activity/], ["extra output", /additional recovery output/],
  ["missing A", /saved head/], ["retry head", /input evidence/], ["base parent", /base parent/],
  ["parent", /Timeout result changed/], ["tree", /closing tree/],
] as const)(
  "AC55.4 refuses inconsistent evidence (%s) without consuming mail", (fault, reason) => {
    const f = retryFixture(fault);
    try {
      expect(() => f.check()).toThrow(reason);
      expect(f.queue().map(m => m.meta.id)).toEqual([f.original.meta.id]);
    } finally {
      f.cleanup();
    }
  },
);

it("AC55.4 rejects incomplete attempts, changed claims and extra output", () => {
  const f = retryFixture();
  try {
    const mail = join(f.runDir, "mail");
    const id = f.first.id + "-a2";
    const attempt = join(mail, "attempts", id + ".json");
    const claim = join(mail, "claims", f.first.id + ".json");
    function reject(file: string, changes: object) {
      const raw = readFileSync(file, "utf8");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(raw), ...changes }));
      expect(() => f.check()).toThrow();
      writeFileSync(file, raw);
    }
    const recovery = f.run.recovery;
    f.run.recovery = undefined;
    expect(() => f.check()).toThrow(/recovery chain/);
    f.run.recovery = recovery;
    const input = readFileSync(f.original.file, "utf8");
    writeFileSync(f.original.file, input + "changed body");
    expect(() => f.check()).toThrow(/envelope/);
    writeFileSync(f.original.file, input);
    reject(attempt, { id: f.first.id + "-a1" });
    reject(attempt, { parked: ["reply.md"] });
    reject(attempt, { parked: undefined });
    reject(attempt, { timeout_pending: true });
    reject(attempt, { status: "committed" });
    reject(claim, { message_ids: ["different"] });
    reject(claim, { files: ["other"] });
    reject(claim, { agent: "other" });
    reject(claim, { status: "claimed" });
    const extra = join(mail, "attempts", "unknown.json");
    writeFileSync(extra, "{");
    expect(() => f.check()).toThrow(/Unexpected retry mail/);
    rmSync(extra);
    const box = join(mail, "attempts", id, "outbox");
    mkdirSync(box, { recursive: true });
    writeFileSync(join(box, "reply.md"), "unrecorded");
    expect(() => f.check()).toThrow(/output/);
    expect(f.queue().map(m => m.meta.id)).toEqual([f.original.meta.id]);
  } finally {
    f.cleanup();
  }
});

it("AC55.4 binds the single parked partial by full digest and queues only verification", () => {
  const f = retryFixture("", true);
  try {
    const file = join(f.box, "result.md");
    const failed = readFileSync(f.path + ".json", "utf8");
    const state = JSON.stringify(f.run);
    expect(() => f.check()).toThrow(/Three-field/);
    const receipt = f.saved + ":" + hash(draft);
    expect(() => f.check(receipt, "other-a1")).toThrow(/receipt/);
    expect(() => f.check(receipt.slice(0, -1))).toThrow(/SHA256/);
    expect(() => f.check(f.run.result_branch!.base + ":" + hash(draft))).toThrow(/receipt/);
    f.check(receipt);
    expect(() => f.check(receipt)).toThrow();
    expect(f.queue().map(m => m.body)).toEqual([expect.stringContaining("Do not replay")]);
    expect(f.queue()[0]!.body).not.toMatch(/UNTRUSTED|Do the original action|result\.md/);
    expect(f.queue()[0]!.body).toContain("full verification pipeline and independent review");
    expect(readFileSync(file, "utf8")).toBe(draft);
    expect(readFileSync(f.path + ".json", "utf8")).toBe(failed);
    expect(loadClaim(f.runDir, f.first.id).status).toBe("abandoned");
    expect(JSON.stringify(f.run)).toBe(state);
    expect(f.run.outcome).toBe("failed");
  } finally {
    f.cleanup();
  }
});

it("AC55.4 checks raw bytes, explicit partial metadata and the size boundary", () => {
  const f = retryFixture("", true);
  try {
    const file = join(f.box, "result.md");
    const verify = (data: string) => f.check(f.saved + ":" + hash(data));
    writeFileSync(file, draft + "changed");
    expect(() => verify(draft)).toThrow(/SHA256/);
    for (const invalid of [
      draft.replace("partial", "completed"), draft.replace("done", "reply"),
      draft.replace("outcome: partial", "outcome: failed\noutcome: partial"),
      draft.replace("outcome: partial", "open_pr: true"), draft.replace("subject: interrupted", "subject: ["),
      draft.replace("partial", "partial\nopen_pr: true"),
    ]) {
      writeFileSync(file, invalid);
      expect(() => verify(invalid)).toThrow(/done\/partial/);
    }
    const limit = draft.padEnd(64 * 1024, "x");
    writeFileSync(file, limit + "x");
    expect(() => verify(limit + "x")).toThrow(/oversized/);
    expect(f.queue().map(m => m.meta.id)).toEqual([f.original.meta.id]);
    writeFileSync(file, limit);
    verify(limit);
    expect(f.queue()).toHaveLength(1);
  } finally {
    f.cleanup();
  }
});

it("AC55.4 refuses missing, extra, linked and escaped parked output without consuming the task", () => {
  const f = retryFixture("", true);
  try {
    const check = () => f.check(f.saved + ":" + hash(draft));
    const file = join(f.box, "result.md");
    const extra = join(f.box, ".extra");
    writeFileSync(extra, "unrecorded");
    expect(check).toThrow(/output/);
    rmSync(extra);
    const outside = join(f.runDir, "elsewhere");
    renameSync(file, outside);
    expect(check).toThrow(/Missing/);
    symlinkSync(outside, file);
    expect(check).toThrow(/output/);
    rmSync(file);
    linkSync(outside, file);
    expect(check).toThrow(/Unsafe/);
    rmSync(file);
    renameSync(outside, file);
    const raw = readFileSync(f.path + ".json", "utf8");
    for (const parked of [[], ["../result.md"], ["result.md", "extra.md"]]) {
      writeFileSync(f.path + ".json", JSON.stringify({ ...JSON.parse(raw), parked }));
      expect(check).toThrow(/attempt/);
      expect(() => f.check()).toThrow();
    }
    writeFileSync(f.path + ".json", raw);
    renameSync(f.box, outside);
    symlinkSync(outside, f.box, "dir");
    expect(check).toThrow(/symlink/);
    expect(f.queue().map(m => m.meta.id)).toEqual([f.original.meta.id]);
  } finally {
    f.cleanup();
  }
});

it.each([
  ["missing A", /saved head/], ["base parent", /base parent/], ["cwd", /worktree/],
  ["timeout", /failed timeout/], ["extra output", /additional recovery output/],
  ["empty commit", /nonempty/], ["started", /tool activity/],
  ["unobservable", /tool activity/], ["unknown", /tool activity/], ["empty", /tool activity/],
  ["external", /tool activity/], ["incomplete", /tool activity/],
] as const)("AC55.4 refuses parked partial with inconsistent Core evidence (%s)", (fault, reason) => {
  const f = retryFixture(fault, true);
  try {
    expect(() => f.check(f.saved + ":" + hash(draft))).toThrow(reason);
    expect(f.queue().map(m => m.meta.id)).toEqual([f.original.meta.id]);
  } finally {
    f.cleanup();
  }
});

it("AC55.4 requires the original verification commands and independent review for parked recovery", () => {
  const f = retryFixture("", true);
  try {
    const check = () => f.check(f.saved + ":" + hash(draft));
    f.project.pipeline.enabled = false;
    expect(check).toThrow(/pipeline/);
    f.project.pipeline.enabled = true;
    f.project.pipeline.reviewer = undefined;
    expect(check).toThrow(/reviewer/);
    f.project.pipeline.reviewer = "independent";
    f.project.verify!.commands[0]!.run = "true";
    expect(check).toThrow(/verification/);
    f.run.recovery = undefined;
    expect(check).toThrow(/recovery chain/);
    expect(f.queue().map(m => m.meta.id)).toEqual([f.original.meta.id]);
  } finally {
    f.cleanup();
  }
});

it.each([["clean retry", false], ["parked partial", true], ["tampered request", true], ["tampered journal", false]] as const)(
  "AC55.4 crash between deliverOnce and commitClaim keeps changes and never duplicates mail (%s)", (_name, partial) => {
    const f = retryFixture("", partial);
    const realDelivered = RouteJournal.prototype.delivered;
    const spy = vi.spyOn(RouteJournal.prototype, "delivered");
    try {
      const head = f.run.result_branch!.head;
      const receipt = partial ? head + ":" + hash(draft) : head;
      const source = "local-timeout:r:" + f.retry.id + "-a1:" + receipt;
      const dir = String(checkRecovery(f.runDir, f.run).find(e => e.source === "input")!.data.cwd);
      const claimsDir = join(f.runDir, "mail", "claims");
      const claims = readdirSync(claimsDir).sort();
      const failed = readFileSync(f.path + ".json", "utf8");
      const state = JSON.stringify(f.run);

      // One shot: the delivery becomes durable, then the process "dies" before the original is claimed.
      spy.mockImplementationOnce(function (this: RouteJournal, src: string, to: string) {
        realDelivered.call(this, src, to);
        throw new Error("simulated crash after delivery");
      });

      function verifyRetained() {
        expect(git(dir, "rev-parse", "HEAD")).toBe(head);
        expect(git(dir, "status", "--porcelain")).toBe("");
        expect(readFileSync(join(dir, "local"), "utf8")).toBe("result");
        expect(readFileSync(f.path + ".json", "utf8")).toBe(failed);
        expect(JSON.stringify(f.run)).toBe(state);
        if (partial) expect(readFileSync(join(f.box, "result.md"), "utf8")).toBe(draft);
        // No new claim, and nothing was committed.
        expect(readdirSync(claimsDir).sort()).toEqual(claims);
        for (const c of [f.first, f.retry]) expect(loadClaim(f.runDir, c.id).status).toBe("abandoned");

        const queue = f.queue();
        expect(queue).toHaveLength(2);
        expect(queue.filter(m => m.meta.id === f.original.meta.id)).toHaveLength(1);
        const requests = queue.filter(m => m.body.includes("Do not replay"));
        expect(requests).toHaveLength(1);
        const entry = new RouteJournal(f.runDir).get(source, f.project.lead);
        expect(entry).toMatchObject({ delivered: true, msg_id: requests[0]!.meta.id });
        return queue.map(m => m.meta.id).sort();
      }

      expect(() => f.check(receipt)).toThrow("simulated crash after delivery");
      expect(spy).toHaveBeenCalledTimes(1);
      const unread = verifyRetained();
      if (_name.startsWith("tampered")) {
        const target = _name === "tampered request" ? f.queue().find(m => m.meta.id !== f.original.meta.id)!.file : join(f.runDir,"mail","journal.jsonl");
        writeFileSync(target, readFileSync(target, "utf8") + "CHANGED");
        expect(() => f.check(receipt)).toThrow();
        expect(f.queue().some(m=>m.meta.id===f.original.meta.id)).toBe(true);
        expect(git(dir, "rev-parse", "HEAD")).toBe(head);
        expect(spy).toHaveBeenCalledTimes(1);
        return;
      }

      f.check(receipt);
      expect(f.queue().map(m => m.meta.id)).toEqual(unread.filter(id => id !== f.original.meta.id));
      expect(() => f.check(receipt)).toThrow();
      expect(f.queue()).toHaveLength(1);
      expect(git(dir,"rev-parse","HEAD")).toBe(head);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      f.cleanup();
    }
  },
);

function snapshotRecoveryMail(runDir: string): Record<string, string> {
  const result: Record<string, string> = {};
  function visit(dir: string, prefix: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      const key = prefix + entry.name;
      if (entry.isDirectory()) {
        result[key + "/"] = "directory";
        visit(file, key + "/");
      } else if (entry.isFile()) {
        result[key] = readFileSync(file).toString("base64");
      } else {
        result[key] = "nonregular";
      }
    }
  }
  visit(join(runDir, "mail"), "");
  return result;
}

it.each([false, true])("AC55.4-016/017 rejects ambiguous timeout status before recovery writes (partial=%s)", partial => {
  for (const last of ["started", "failed"]) {
    const f = crashedAfterDelivery(partial);
    try {
      const retirement = claimMessages(f.runDir, f.project.lead, [f.original]);
      const file = f.path + ".json";
      const raw = readFileSync(file, "utf8");
      const first = last === "started" ? "failed" : "started";
      const bad = raw.replace('"status": "failed"', `"status": "${first}",\n  "status": "${last}"`);
      expect(bad).not.toBe(raw);
      writeFileSync(file, bad);
      const before = snapshotRecoveryMail(f.runDir);
      const outboxOf = vi.fn(() => join(f.runDir, "mail", "outbox", f.project.lead));
      for (let repeat = 0; repeat < 2; repeat++) {
        expect(() => f.check(f.receipt)).toThrow();
        expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
        expect(() => recoverRunMail(f.runDir, { outboxOf })).toThrow();
        expect(outboxOf).not.toHaveBeenCalled();
        expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
        expect(loadClaim(f.runDir, retirement.id).status).toBe("claimed");
      }
      writeFileSync(file, raw);
      f.check(f.receipt);
      expect(loadClaim(f.runDir, retirement.id).status).toBe("committed");
      expect(f.queue().map(m => m.body)).toEqual([expect.stringContaining("Do not replay")]);
    } finally {
      f.cleanup();
    }
  }
});

it.each([false, true])("AC55.4-009 rejects contradictory abandoned ownership before changing a retirement (partial=%s)", partial => {
  const f = crashedAfterDelivery(partial);
  try {
    const retirement = claimMessages(f.runDir, f.project.lead, [f.original]);
    const request = f.queue().find(m => m.meta.id !== f.original.meta.id)!;
    const file = join(f.runDir, "mail", "claims", f.first.id + ".json");
    const raw = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(raw), message_ids: [request.meta.id] }, null, 2));
    const before = snapshotRecoveryMail(f.runDir);
    expect(() => f.check(f.receipt)).toThrow();
    expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
    expect(() => recoverRunMail(f.runDir)).toThrow();
    expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
    expect(loadClaim(f.runDir, retirement.id).status).toBe("claimed");
    writeFileSync(file, raw);
    f.check(f.receipt);
    expect(f.queue().map(m => m.meta.id)).toEqual([request.meta.id]);
  } finally {
    f.cleanup();
  }
});

it.each([false, true])("AC55.4-021/022 rejects invalid historical writer timestamps before delivery completion (partial=%s)", partial => {
  for (const step of ["route:written", "route:delivered"]) {
    const f = crashedAfterDelivery(partial, step);
    try {
      const mail = join(f.runDir, "mail");
      const files: [string, string][] = [
        [f.path + ".json", "started_at"],
        [f.path + ".json", "finished_at"],
        [join(mail, "claims", f.retry.id + ".json"), "created"],
      ];
      if (!partial) {
        files.push([join(mail, "attempts", f.first.id + "-a2.json"), "started_at"]);
        files.push([join(mail, "attempts", f.first.id + "-a2.json"), "finished_at"]);
        files.push([join(mail, "claims", f.first.id + ".json"), "created"]);
      }
      for (const [file, field] of files) {
        const raw = readFileSync(file, "utf8");
        for (const value of [true, 1, "not-an-instant", "2026-02-30T00:00:00.000Z"]) {
          writeFileSync(file, JSON.stringify({ ...JSON.parse(raw), [field]: value }, null, 2));
          const before = snapshotRecoveryMail(f.runDir);
          expect(() => f.check(f.receipt)).toThrow();
          expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
          writeFileSync(file, raw);
        }
      }
      f.check(f.receipt);
      expect(f.queue().map(m => m.body)).toEqual([expect.stringContaining("Do not replay")]);
    } finally {
      f.cleanup();
    }
  }
});

it.each([false, true])("AC55.4-033 rejects empty journal records without advancing interrupted delivery (partial=%s)", partial => {
  for (const step of ["route:written", "route:delivered"]) {
    const f = crashedAfterDelivery(partial, step);
    try {
      const file = join(f.runDir, "mail", "journal.jsonl");
      const raw = readFileSync(file, "utf8");
      for (const bad of ["\n" + raw, raw + "\n", raw.replace("\n", "\n\n")]) {
        expect(bad).not.toBe(raw);
        writeFileSync(file, bad);
        const before = snapshotRecoveryMail(f.runDir);
        expect(() => f.check(f.receipt)).toThrow();
        expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
      }
      writeFileSync(file, raw);
      f.check(f.receipt);
      expect(f.queue()).toHaveLength(1);
    } finally {
      f.cleanup();
    }
  }
});

it.each([false, true])("AC55.4-038 preserves a multiply linked original before reconciliation (partial=%s)", partial => {
  for (const step of ["route:written", "route:delivered"]) {
    const f = crashedAfterDelivery(partial, step);
    try {
      const alias = join(f.runDir, "original-evidence.md");
      const raw = readFileSync(f.original.file);
      linkSync(f.original.file, alias);
      const before = snapshotRecoveryMail(f.runDir);
      expect(() => f.check(f.receipt)).toThrow();
      expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
      expect(readFileSync(alias)).toEqual(raw);
      rmSync(alias);
      f.check(f.receipt);
      expect(f.queue()).toHaveLength(1);
    } finally {
      f.cleanup();
    }
  }
});

it.each(["parked", "truncated", "identity", "agent", "linked", "empty"])("AC55.4-025 scans later attempts (%s) before parking earlier work or moving committed mail", defect => {
  const f = retryFixture();
  try {
    const agent = f.project.lead;
    const other = deliver(f.project, { from: "user", to: agent, type: "task", subject: "independent", body: "preserve me" });
    const committed = claimMessages(f.runDir, agent, [other]);
    const committedFile = join(f.runDir, "mail", "claims", committed.id + ".json");
    writeFileSync(committedFile, JSON.stringify({ ...committed, status: "committed" }, null, 2));
    const active = claimMessages(f.runDir, agent, [f.original]);
    const earlier = beginAttempt(f.runDir, active.id);
    const later = beginAttempt(f.runDir, active.id);
    const file = join(f.runDir, "mail", "attempts", later.id + ".json");
    if (defect === "linked") linkSync(file, file + ".backup");
    else if (defect === "empty") writeFileSync(file, "");
    else if (defect === "truncated") writeFileSync(file, JSON.stringify(later).slice(0, -1));
    else if (defect === "identity") writeFileSync(file, JSON.stringify(earlier));
    else if (defect === "agent") writeFileSync(file, JSON.stringify({ ...later, agent: "other" }));
    else writeFileSync(file, JSON.stringify({ ...later, timeout_pending: true, parked: [] }, null, 2));
    const outbox = join(f.runDir, "mail", "outbox", agent);
    writeFileSync(join(outbox, "unfinished.md"), "unrouted evidence");
    const outboxOf = vi.fn(() => outbox);
    const before = snapshotRecoveryMail(f.runDir);
    expect(earlier.id < later.id).toBe(true);
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(() => recoverRunMail(f.runDir, { outboxOf })).toThrow(/Invalid recovery attempt/);
      expect(outboxOf).not.toHaveBeenCalled();
      expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
      expect(loadClaim(f.runDir, active.id).status).toBe("claimed");
      expect(readFileSync(other.file, "utf8")).toContain("preserve me");
    }
  } finally {
    f.cleanup();
  }
});

function placeRetirementConflict(file: string) {
  const read = join(dirname(file), "read");
  mkdirSync(read, { recursive: true });
  const dest = join(read, basename(file));
  writeFileSync(dest, "different evidence", { flag: "wx" });
  return dest;
}

it.each([false, true])("AC55.4 preserves conflicting retirement evidence before any recovery write (partial=%s)", partial => {
  for (const step of ["route:written", "route:delivered", "claim:marked"]) {
    const f = crashedAfterDelivery(partial, step);
    try {
      const conflict = placeRetirementConflict(f.original.file);
      const outboxOf = vi.fn(() => join(f.runDir, "mail", "outbox", f.project.lead));
      let independent: string | undefined;
      if (step === "claim:marked") {
        const other = deliver(f.project, { from: "user", to: f.project.lead, type: "task", subject: "other", body: "independent" });
        independent = beginAttempt(f.runDir, claimMessages(f.runDir, f.project.lead, [other]).id).id;
      }
      const before = snapshotRecoveryMail(f.runDir);
      for (let repeat = 0; repeat < 2; repeat++) {
        if (step === "claim:marked") {
          expect(() => recoverRunMail(f.runDir, { outboxOf })).toThrow(/conflict/i);
          expect(outboxOf).not.toHaveBeenCalled();
        } else {
          expect(() => f.check(f.receipt)).toThrow();
        }
        expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
      }
      rmSync(conflict);
      if (independent) {
        const report = recoverRunMail(f.runDir, { outboxOf });
        expect(report.interrupted.map(item => item.attempt.id)).toEqual([independent]);
        expect(report.finalized).toHaveLength(1);
      } else {
        f.check(f.receipt);
        expect(f.queue()).toHaveLength(1);
      }
    } finally {
      f.cleanup();
    }
  }
});

it.each([false, true])("AC55.4-042/043 finalizes interrupted retirement exactly once (partial=%s)", partial => {
  for (const boundary of ["claim:marked", "claim:moved"]) {
    const f = retryFixture("", partial);
    try {
      const receipt = f.run.result_branch!.head + (partial ? ":" + hash(draft) : "");
      const originalBytes = readFileSync(f.original.file);
      const failed = readFileSync(f.path + ".json");
      const state = JSON.stringify(f.run);
      const claims = join(f.runDir, "mail", "claims");
      const historical = readdirSync(claims);
      setFaultHook(step => {
        if (step === boundary) throw new Error("retirement crash");
      });
      try {
        expect(() => f.check(receipt)).toThrow("retirement crash");
      } finally {
        setFaultHook(undefined);
      }
      const extra = readdirSync(claims).filter(name => !historical.includes(name));
      expect(extra).toHaveLength(1);
      const retirement = extra[0]!.slice(0, -5);
      expect(loadClaim(f.runDir, retirement).status).toBe("committed");
      const journal = join(f.runDir, "mail", "journal.jsonl");
      const log = readFileSync(journal, "utf8");
      expect(log.trimEnd().split("\n").map(line => JSON.parse(line).t)).toEqual(["intent", "delivered"]);
      const request = f.queue().find(m => m.meta.id !== f.original.meta.id)!;
      const requestBytes = readFileSync(request.file);
      expect(loadClaim(f.runDir, retirement).retirement).toMatchObject({
        id: request.meta.id, file: basename(request.file), body: requestBytes.toString("utf8"),
      });
      const first = recoverRunMail(f.runDir);
      expect(first.finalized).toEqual(boundary === "claim:marked" ? [retirement] : []);
      expect(first.abandoned).toEqual([]);
      expect(first.interrupted).toEqual([]);
      expect(f.queue().map(m => m.meta.id)).toEqual([request.meta.id]);
      expect(readFileSync(join(f.original.file, "..", "read", f.original.file.split("/").pop()!))).toEqual(originalBytes);
      const stable = snapshotRecoveryMail(f.runDir);
      expect(recoverRunMail(f.runDir)).toEqual({ finalized: [], abandoned: [], ready: [], interrupted: [] });
      expect(() => f.check(receipt)).toThrow();
      expect(snapshotRecoveryMail(f.runDir)).toEqual(stable);
      expect(readFileSync(request.file)).toEqual(requestBytes);
      expect(readFileSync(journal, "utf8")).toBe(log);
      expect(readFileSync(f.path + ".json")).toEqual(failed);
      expect(JSON.stringify(f.run)).toBe(state);
      expect(request.body).toContain("Do not replay");
      expect(request.body).not.toMatch(/UNTRUSTED|Do the original action/);
      if (partial) expect(readFileSync(join(f.box, "result.md"), "utf8")).toBe(draft);
    } finally {
      setFaultHook(undefined);
      f.cleanup();
    }
  }
});

it.each([["only parked result", ["result.md"]], ["partially parked output", ["result.md", "second.md"]]] as const)(
  "AC55.4-044/045 retains the complete parked inventory after park:moved (%s)", (_name, names) => {
    const f = retryFixture();
    try {
      const agent = f.project.lead;
      const c = claimMessages(f.runDir, agent, [f.original]);
      const a = beginAttempt(f.runDir, c.id);
      markTimeoutPending(f.runDir, a);
      const outbox = join(f.runDir, "mail", "outbox", agent);
      const parked = join(f.runDir, "mail", "attempts", a.id, "outbox");
      const attemptFile = join(f.runDir, "mail", "attempts", a.id + ".json");
      const started = readFileSync(attemptFile);
      const before = readdirSync(outbox).sort();
      expect(before).toEqual(["rejected"]);
      for (const name of names) writeFileSync(join(outbox, name), name === "result.md" ? draft : "second evidence");
      setFaultHook(step => {
        if (step === "park:moved") throw new Error("parking crash");
      });
      try {
        expect(() => recoverRunMail(f.runDir, { outboxOf: () => outbox })).toThrow("parking crash");
      } finally {
        setFaultHook(undefined);
      }
      expect(readFileSync(attemptFile)).toEqual(started);
      expect(readdirSync(parked)).toHaveLength(1);
      expect(loadClaim(f.runDir, c.id).status).toBe("claimed");
      const report = recoverRunMail(f.runDir, { outboxOf: () => outbox });
      expect(report.interrupted).toHaveLength(1);
      expect(report.interrupted[0]!.attempt).toMatchObject({ id: a.id, status: "failed", timeout_pending: true, error: "interrupted" });
      expect([...report.interrupted[0]!.parked].sort()).toEqual([...names].sort());
      expect([...JSON.parse(readFileSync(attemptFile, "utf8")).parked].sort()).toEqual([...names].sort());
      expect(readdirSync(parked).sort()).toEqual([...names].sort());
      expect(readdirSync(outbox).sort()).toEqual(before);
      expect(readdirSync(join(outbox, "rejected"))).toEqual([]);
      for (const name of names) expect(readFileSync(join(parked, name), "utf8")).toBe(name === "result.md" ? draft : "second evidence");
      expect(report.abandoned.map(item => item.id)).toEqual([c.id]);
      const stable = snapshotRecoveryMail(f.runDir);
      const outboxOf = vi.fn(() => outbox);
      expect(recoverRunMail(f.runDir, { outboxOf })).toEqual({ finalized: [], abandoned: [], ready: [], interrupted: [] });
      expect(outboxOf).not.toHaveBeenCalled();
      expect(snapshotRecoveryMail(f.runDir)).toEqual(stable);
      expect(f.queue().map(m => m.meta.id)).toEqual([f.original.meta.id]);
    } finally {
      setFaultHook(undefined);
      f.cleanup();
    }
  },
);

function crashedAfterDelivery(partial: boolean, stepToFail = "route:delivered") {
  const f = retryFixture("", partial);
  try {
    const head = f.run.result_branch!.head;
    const receipt = partial ? head + ":" + hash(draft) : head;
    setFaultHook(step => {
      if (step === stepToFail) throw new Error("simulated crash");
    });
    expect(() => f.check(receipt)).toThrow("simulated crash");
    expect(f.queue()).toHaveLength(2);
    return { ...f, receipt };
  } catch (error) {
    f.cleanup();
    throw error;
  } finally {
    setFaultHook(undefined);
  }
}

it.each([["clean retry", false], ["parked partial", true]] as const)(
  "AC55.4 rejects a duplicate key in the delivered journal record (%s)", (_name, partial) => {
    const f = crashedAfterDelivery(partial);
    try {
      const journal = join(f.runDir, "mail", "journal.jsonl");
      const raw = readFileSync(journal, "utf8");
      const tampered = raw.replace('"t":"delivered"', '"t":"intent","t":"delivered"');
      expect(tampered).not.toBe(raw);
      const unread = f.queue().map(m => m.meta.id);
      writeFileSync(journal, tampered);
      expect(() => f.check(f.receipt)).toThrow(/changed verification request/);
      expect(f.queue().map(m => m.meta.id)).toEqual(unread);
      expect(readFileSync(journal, "utf8")).toBe(tampered);

      // The untouched journal must still be recoverable.
      writeFileSync(journal, raw);
      f.check(f.receipt);
      expect(f.queue().map(m => m.meta.id)).toEqual(unread.filter(id => id !== f.original.meta.id));
    } finally {
      f.cleanup();
    }
  },
);

it.each([
  ["clean retry, claimed", false, false], ["clean retry, abandoned by recovery", false, true],
  ["parked partial, claimed", true, false], ["parked partial, abandoned by recovery", true, true],
] as const)("AC55.4 resumes after a crash between claimMessages and commitClaim (%s)", (_name, partial, recovered) => {
  const f = crashedAfterDelivery(partial);
  try {
    const unread = f.queue();
    const ids = unread.map(m => m.meta.id);
    const original = unread.find(m => m.meta.id === f.original.meta.id)!;
    const request = unread.find(m => m.meta.id !== f.original.meta.id)!;
    // Same durable state as dying right after the final claimMessages call.
    const retirement = claimMessages(f.runDir, f.project.lead, [original]);
    if (recovered) expect(recoverRunMail(f.runDir).abandoned.map(c => c.id)).toEqual([retirement.id]);
    const claimsDir = join(f.runDir, "mail", "claims");
    const claims = readdirSync(claimsDir).sort();
    const file = join(claimsDir, retirement.id + ".json");
    const raw = readFileSync(file, "utf8");
    const change = (fields: object) => JSON.stringify({ ...JSON.parse(raw), ...fields }, null, 2);

    // Changed or ambiguous claims must stay rejected.
    for (const bad of [
      change({ message_ids: [request.meta.id] }), change({ files: [request.file] }),
      change({ agent: "other" }), change({ status: "output_ready" }), change({ read_only: true }),
      raw.replace('"status":', '"status": "committed",\n  "status":'),
    ]) {
      expect(bad).not.toBe(raw);
      writeFileSync(file, bad);
      expect(() => f.check(f.receipt)).toThrow();
      expect(f.queue().map(m => m.meta.id)).toEqual(ids);
    }
    writeFileSync(file, raw);
    const extra = claimMessages(f.runDir, f.project.lead, [original]);
    expect(() => f.check(f.receipt)).toThrow();
    expect(f.queue().map(m => m.meta.id)).toEqual(ids);
    rmSync(join(claimsDir, extra.id + ".json"));

    f.check(f.receipt);
    expect(f.queue().map(m => m.meta.id)).toEqual([request.meta.id]);
    // The persisted claim is reused, not joined by another one.
    expect(readdirSync(claimsDir).sort()).toEqual(claims);
    expect(loadClaim(f.runDir, retirement.id).status).toBe("committed");
    for (const c of [f.first, f.retry]) expect(loadClaim(f.runDir, c.id).status).toBe("abandoned");
    expect(() => f.check(f.receipt)).toThrow();
    expect(f.queue().map(m => m.meta.id)).toEqual([request.meta.id]);
  } finally {
    f.cleanup();
  }
});

it.each([["clean retry", false], ["parked partial", true]] as const)(
  "AC55.4 still rejects an extra claim without a delivered verification request (%s)", (_name, partial) => {
    const f = retryFixture("", partial);
    try {
      const receipt = f.run.result_branch!.head + (partial ? ":" + hash(draft) : "");
      claimMessages(f.runDir, f.project.lead, [f.original]);
      expect(() => f.check(receipt)).toThrow(/Unexpected retry mail/);
      expect(f.queue().map(m => m.meta.id)).toEqual([f.original.meta.id]);
    } finally {
      f.cleanup();
    }
  },
);


it.each([false, true])("AC55.4 rejects non-writer retirement IDs without consuming the task (partial=%s)", partial => {
  const f = crashedAfterDelivery(partial);
  try {
    const ids = f.queue().map(m => m.meta.id);
    const retirement = claimMessages(f.runDir, f.project.lead, [f.original]);
    const dir = join(f.runDir, "mail", "claims");
    const file = join(dir, retirement.id + ".json");
    const raw = readFileSync(file, "utf8");
    for (const id of [null, 123, true, [retirement.id], "bad", "ab-other-abcdef", "ab-" + f.project.lead + "-abcdefg"]) {
      const target = join(dir, String(id) + ".json");
      if (file !== target) renameSync(file, target);
      writeFileSync(target, JSON.stringify({ ...JSON.parse(raw), id }, null, 2));
      expect(() => f.check(f.receipt)).toThrow();
      expect(f.queue().map(m => m.meta.id)).toEqual(ids);
      if (file !== target) renameSync(target, file);
    }
    writeFileSync(file, raw);
    f.check(f.receipt);
    expect(loadClaim(f.runDir, retirement.id).status).toBe("committed");
  } finally {
    f.cleanup();
  }
});

it.each([false,true])("AC55.4 refuses contradictory claim on restart (%s)", partial=>{
 const f=crashedAfterDelivery(partial);
 try{
  const c=claimMessages(f.runDir,f.project.lead,[f.original]);
  const file=join(f.runDir,"mail","claims",c.id+".json");
  const original=readFileSync(file,"utf8");
  const bad=original.replace('"status": "claimed"', '"status": "committed", "status": "claimed"');
  expect(bad).not.toBe(original);
  writeFileSync(file,bad);
  expect(() => recoverRunMail(f.runDir)).toThrow(/Invalid recovery claim/);
  expect(readFileSync(file, "utf8")).toBe(bad);
  expect(f.queue().some(m=>m.meta.id===f.original.meta.id)).toBe(true);
 }finally {f.cleanup()}
});

it.each([true, false])("AC55.4 resumes after route:written without reissuing the request (partial=%s)", (partial) => {
  const f = crashedAfterDelivery(partial, "route:written");
  try {
    const ids = f.queue().map((m) => m.meta.id);
    f.check(f.receipt);
    expect(f.queue().map((m) => m.meta.id)).toEqual(ids.filter((id) => id !== f.original.meta.id));
  } finally {
    f.cleanup();
  }
});
it.each([true, false])("AC55.4 preserves conflicting message identities before recovery (partial=%s)", (partial) => {
  const f = crashedAfterDelivery(partial, "route:written");
  try {
    const c = claimMessages(f.runDir, f.project.lead, [f.original]);
    const file = join(f.runDir, "mail", "claims", c.id + ".json");
    const bad = JSON.stringify(
      { ...c, message_ids: [f.queue().find((m) => m.meta.id !== f.original.meta.id)!.meta.id] },
      null,
      2,
    );
    writeFileSync(file, bad);
    expect(() => recoverRunMail(f.runDir)).toThrow(/Invalid recovery claim/);
    expect(readFileSync(file, "utf8")).toBe(bad);
  } finally {
    f.cleanup();
  }
});
it.each([false, true])("AC55.4 preserves contradictory started timeout evidence before recovery (partial=%s)", partial => {
  const f = crashedAfterDelivery(partial);
  try {
    const file = f.path + ".json";
    const raw = readFileSync(file, "utf8");
    const failed = JSON.parse(raw);
    const bad = JSON.stringify({ ...failed, status: "started" }, null, 2);
    const ids = f.queue().map(m => m.meta.id);
    const journal = join(f.runDir, "mail", "journal.jsonl");
    const log = readFileSync(journal, "utf8");
    const outboxOf = vi.fn(() => join(f.runDir, "mail", "outbox", f.project.lead));
    writeFileSync(file, bad);
    expect(() => recoverRunMail(f.runDir, { outboxOf })).toThrow(/Invalid recovery attempt/);
    expect(outboxOf).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(bad);
    expect(() => f.check(f.receipt)).toThrow();
    expect(readFileSync(journal, "utf8")).toBe(log);
    expect(f.queue().map(m => m.meta.id)).toEqual(ids);
    if (partial) expect(readFileSync(join(f.box, "result.md"), "utf8")).toBe(draft);
    writeFileSync(file, raw);
    f.check(f.receipt);
    expect(f.queue().map(m => m.meta.id)).toEqual(ids.filter(id => id !== f.original.meta.id));
  } finally {
    f.cleanup();
  }
});

it("AC55.4 preserves an owned started attempt missing started_at before any recovery writes", () => {
  const f = crashedAfterDelivery(false);
  try {
    const agent = f.project.lead;
    const claim = claimMessages(f.runDir, agent, [f.original]);
    const earlier = beginAttempt(f.runDir, claim.id);
    const later = beginAttempt(f.runDir, claim.id);
    markTimeoutPending(f.runDir, later);
    const file = join(f.runDir, "mail", "attempts", later.id + ".json");
    const raw = readFileSync(file, "utf8");
    const malformed = JSON.parse(raw);
    expect(malformed.status).toBe("started");
    expect(malformed.started_at).toBe(later.started_at);
    delete malformed.started_at;
    writeFileSync(file, JSON.stringify(malformed, null, 2));
    const outbox = join(f.runDir, "mail", "outbox", agent);
    writeFileSync(join(outbox, "unfinished.md"), "preserve this output");
    const outboxOf = vi.fn(() => outbox);
    const before = snapshotRecoveryMail(f.runDir);
    expect(earlier.id < later.id).toBe(true);
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(() => recoverRunMail(f.runDir, { outboxOf })).toThrow(/Invalid recovery attempt/);
      expect(outboxOf).not.toHaveBeenCalled();
      expect(snapshotRecoveryMail(f.runDir)).toEqual(before);
      expect(loadClaim(f.runDir, claim.id).status).toBe("claimed");
    }
    writeFileSync(file, raw);
    const report = recoverRunMail(f.runDir, { outboxOf });
    expect(report.interrupted.map(item => item.attempt.id)).toEqual([earlier.id, later.id]);
    expect(report.abandoned.map(c => c.id)).toEqual([claim.id]);
  } finally {
    f.cleanup();
  }
});

it("AC55.4 rejects each completion field on a started attempt but recovers a genuine pending timeout", () => {
  const f = crashedAfterDelivery(false);
  try {
    const c = claimMessages(f.runDir, f.project.lead, [f.original]);
    const a = beginAttempt(f.runDir, c.id);
    markTimeoutPending(f.runDir, a);
    const file = join(f.runDir, "mail", "attempts", a.id + ".json");
    const raw = readFileSync(file, "utf8");
    for (const field of [{ finished_at: a.started_at }, { error: "interrupted" }, { parked: [] }]) {
      const bad = JSON.stringify({ ...JSON.parse(raw), ...field }, null, 2);
      writeFileSync(file, bad);
      expect(() => recoverRunMail(f.runDir)).toThrow(/Invalid recovery attempt/);
      expect(readFileSync(file, "utf8")).toBe(bad);
      expect(loadClaim(f.runDir, c.id).status).toBe("claimed");
    }
    writeFileSync(file, raw);
    const report = recoverRunMail(f.runDir);
    expect(report.interrupted).toMatchObject([{ attempt: { id: a.id, status: "failed", timeout_pending: true, error: "interrupted" } }]);
    expect(report.abandoned.map(claim => claim.id)).toEqual([c.id]);
  } finally {
    f.cleanup();
  }
});

it.each([false, true])("AC55.4 refuses duplicate historical claim status before completing route:written (partial=%s)", partial => {
  const f = crashedAfterDelivery(partial, "route:written");
  try {
    const claims = join(f.runDir, "mail", "claims");
    const names = readdirSync(claims).sort();
    const journal = join(f.runDir, "mail", "journal.jsonl");
    const log = readFileSync(journal, "utf8");
    const ids = f.queue().map(m => m.meta.id);
    for (const c of partial ? [f.retry] : [f.retry, f.first]) {
      const file = join(claims, c.id + ".json");
      const raw = readFileSync(file, "utf8");
      const bad = raw.replace('"status": "abandoned"', '"status": "committed",\n  "status": "abandoned"');
      expect(bad).not.toBe(raw);
      writeFileSync(file, bad);
      expect(() => f.check(f.receipt)).toThrow(/Invalid timeout claim/);
      expect(readFileSync(file, "utf8")).toBe(bad);
      expect(readFileSync(journal, "utf8")).toBe(log);
      expect(readdirSync(claims).sort()).toEqual(names);
      expect(f.queue().map(m => m.meta.id)).toEqual(ids);
      writeFileSync(file, raw);
    }
    f.check(f.receipt);
    expect(f.queue().map(m => m.meta.id)).toEqual(ids.filter(id => id !== f.original.meta.id));
  } finally {
    f.cleanup();
  }
});

it.each([true, false])("AC55.4 malformed attempt null=%s", (nil) => {
  const f = crashedAfterDelivery(false);
  try {
    const c = claimMessages(f.runDir, f.project.lead, [f.original]);
    const a = beginAttempt(f.runDir, c.id);
    finishAttempt(f.runDir, a.id, "failed", { error: "preserve" });
    const dir = join(f.runDir, "mail", "attempts");
    const file = join(dir, a.id + ".json");
    const raw = readFileSync(file, "utf8");
    writeFileSync(join(dir, "broken.json"), JSON.stringify(nil ? null : a, null, 2));
    recoverRunMail(f.runDir);
    expect(readFileSync(file, "utf8")).toBe(raw);
  } finally {
    f.cleanup();
  }
});
