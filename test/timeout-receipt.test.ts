import { briefOf, digestOf } from "../src/format.js";
import { record, startRecovery } from "../src/recovery.js";
import { prepareTask, taskMessageBody } from "../src/task.js";
import { memoryRetrievalQuery } from "../src/memory-retrieval-context.js";
import { assignmentFocus, runtimeSkills } from "../src/runtime-skills.js";
import { expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, initGitRepo } from "./helpers.js";
import { checkLocalReceipt } from "../src/timeout-receipt.js";
import { makeEnv } from "./helpers.js";
import { abandonClaim, beginAttempt, claimMessages, finishAttempt, loadClaim, markTimeoutPending } from "../src/message-store.js";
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


it("AC55 confirms only a local receipt once, preserves audit and never resends the timed-out task", () => {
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

function retryFixture(fault = "") {
  const env = makeEnv();
  try {
    const baseProject = env.project();
    const dir = join(env.root, "isolated");
    initGitRepo(dir);
    const base = git(dir, "rev-parse", "HEAD");
    const runDir = join(baseProject.paths.runs, "r");
    const project = bindRunProject(baseProject, runDir, "run");
    const agent = project.lead;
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
      const kind = round === 4 ? "timeout" : "rate_limit";
      const error = round === 4 ? "timed out after 600s" : "429 Too Many Requests";
      const input = record(runDir, "input", a.id, loc, {
        agent, runtime: "codex", cwd: fault === "cwd" && round === 2 ? env.root : dir, tree, prior,
        messageIds: fault === "message" && round === 2 ? ["other"] : [original.meta.id],
      });
      record(runDir, "output", a.id, loc, {
        related: [input], ok: false, kind: fault === "cause" && round === 2 ? "quota" : fault === "timeout" && round === 4 ? "crash" : kind,
        failedOutput: "omitted", toolCoverage: "reported-only", omitted: fault === "incomplete" ? 1 : 0,
        tools: round === 1 ? [{ type: "item.completed", digest: "a".repeat(64),
          tool: fault === "external" ? "mcp_tool_call" : "file_change" }] : [],
      });
      if (round === 1) {
        writeFileSync(join(dir, "local"), "result");
        git(dir, "add", "local");
        tree = git(dir, "write-tree");
      }
      record(runDir, "workspace", a.id, loc, { kind, ok: false, tree });
      wakes.push({ agent, runtime: "codex", round, at: a.started_at, duration_ms: 1, ok: false, error,
        handling: [{ from: "user", type: "task", subject: original.meta.subject,
          brief: briefOf(original.body), digest: digestOf("task", original.body) }] });
      if (round === 4) markTimeoutPending(runDir, a);
      finishAttempt(runDir, a.id, "failed", { error, parked: [] });
      prior.unshift(a.id);
      return a;
    }
    function close(round: number, head: string) {
      record(runDir, "end", String(round), { round, head }, {
        endReason: "lead_failed", outcome: "failed", result: { ...result, head }, next: "resume",
      });
    }
    for (let n = 1; n <= 3; n++) fail(first, n, base);
    abandonClaim(runDir, first.id);
    if (fault === "base parent") git(dir, "commit", "--allow-empty", "--only", "-qm", "interloper");
    git(dir, "commit", "-qm", "save A");
    const saved = git(dir, "rev-parse", "HEAD");
    if (fault !== "missing A") close(3, saved);
    const retry = claimMessages(runDir, agent, [original]);
    const attempt = fail(retry, 4, saved);
    abandonClaim(runDir, retry.id);
    if (fault === "parent") git(dir, "commit", "--allow-empty", "-qm", "interloper");
    if (fault === "tree") writeFileSync(join(dir, "local"), "changed");
    git(dir, "commit", "-a", "--allow-empty", "-qm", "save B");
    const head = git(dir, "rev-parse", "HEAD");
    close(4, head);
    if (fault === "extra output") record(runDir, "output", "extra", { round: 4, head }, { ok: true });
    const run = { run_id: "r", solo_agent: agent, workspace_mode: "worktree", rounds: 4, recovery, wakes,
      task_source: "text", active: {}, failure: { agent, attempts: 1 }, outcome: "failed",
      end_reason: "lead_failed", lead_workspace: true, result_branch: { ...result, head } } as RunState;
    const check = (sha = head, id = attempt.id) => reconcileLocalTimeout("r:" + id + ":" + sha, run, project, runDir, dir);
    const queue = () => listUnread(project, agent);
    return { check, queue, run, first, retry, saved, runDir, original, cleanup: () => env.cleanup() };
  } catch (error) {
    env.cleanup();
    throw error;
  }
}

it("AC55.4 binds only the new timeout and B, preserves both claims and queues verification once", () => {
  const f = retryFixture();
  try {
    expect(() => f.check(f.saved)).toThrow(/receipt/);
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
