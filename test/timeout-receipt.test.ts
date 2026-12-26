import { memoryRetrievalQuery } from "../src/memory-retrieval-context.js";
import { assignmentFocus, runtimeSkills } from "../src/runtime-skills.js";
import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
