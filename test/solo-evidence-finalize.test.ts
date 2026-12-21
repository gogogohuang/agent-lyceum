import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { setFaultHook } from "../src/message-store.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { loadRunState } from "../src/run-store.js";
import { workflowStage } from "../src/solo-workflow.js";
import { outboxDir } from "../src/policy.js";
import { FULL_DONE, git, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

it.each([
  "commit",
  "manifest",
  "pointer",
  "report",
  "tree",
  "child",
  "history",
  "history-checkout",
  "checkout",
  "files",
  "finalized",
])("recovers tested tree: %s", async (mode) => {
  const env = makeEnv();
  registerReviewer(env, "other");
  const base = env.project();
  const project = {
    ...base,
    agents: { ...base.agents, lead: { ...base.agents.lead!, runtime: "codex" as const } },
    pipeline: { enabled: true, maxReviewRounds: 2, reviewer: "other" },
    verify: {
      max_rejections: 2,
      bind_task: false,
      cross_runtime: false,
      commands: [{ name: "unit", run: "true", timeout_sec: 5 }],
    },
  };
  const runDir = path.join(project.paths.runs, "final");
  const evidenceLease = acquireProjectLock(project.paths.root, "final");
  try {
    initGitRepo(env.repo, { "src/a": "one\n" });
    const history = mode.startsWith("history");
    const head = git(env.repo, "rev-parse", "HEAD").trim();
    const kind = history ? "history, originalTip: " + head + ", targetRef: refs/heads/result" : "implementation";
    const content =
      "---\nworkflow: refactor\nverify_done: {version: 1, kind: " +
      kind +
      ', scope: [src], checks: [], risks: [], fixtures: []}\n---\nChange\n## Acceptance criteria\n- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"one"}\n';
    const copyPath = path.join(runDir, "task.md");
    write(copyPath, content);
    let repo = "";
    let calls = 0;
    const invoker: NonNullable<Parameters<typeof runTeam>[0]["invoker"]> = async (input) => {
      calls++;
      const state = loadRunState(runDir);
      const stage = workflowStage(state.workflow!);
      if (stage === "refactor") {
        repo = input.workspace?.root ?? input.project.dir;
        if (!history) write(path.join(repo, "src/b"), "two");
      }
      const row = {
        nonce: state.verify_done?.nonce,
        id: "AC-01",
        method: "observation",
        expected: "one",
        actual: "one",
        ref: "obs.AC-01",
        status: "PASS",
      };
      write(
        path.join(outboxDir(input.project, input.agent.name), stage + ".md"),
        "---\ntype: done\nsubject: Stage\noutcome: completed\n---\n" +
          FULL_DONE +
          "\n## Workflow evidence\nStage: " +
          stage +
          "\nStatus: pass\nRead source\n## Verify done\n" +
          JSON.stringify([
            row,
            {
              ...row,
              id: "unit",
              checkId: "unit",
              method: "command",
              ref: "check.1",
              expected: "exit 0",
              actual: "exit 0",
            },
          ]) +
          "\n",
      );
      if (stage === "behavior-checks")
        setFaultHook((step) => {
          if (
            step ===
            "evidence:" +
              (["pointer", "files", "finalized"].includes(mode)
                ? mode
                : mode === "manifest" || history
                  ? "manifest"
                  : "commit")
          )
            throw Error("interrupted");
        });
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    };
    const plan = mode.endsWith("checkout")
      ? { mode: "worktree" as const, leadWorktree: false, taskBranch: "main", baseSha: head }
      : undefined;
    const opts = { project, runDir, evidenceLease, invoker, log: () => {}, plan };
    await expect(
      runTeam({
        ...opts,
        task: { source: "file", content, copyPath, bytes: Buffer.byteLength(content), inline: true },
        soloAgent: "lead",
      }),
    ).rejects.toThrow("interrupted");
    setFaultHook(undefined);
    const sha = git(repo, "rev-parse", "HEAD").trim();
    if (history) expect(sha).toBe(head);
    else expect(git(repo, "show", "-s", "--format=%s", sha)).toMatch(/^Solo evidence /);
    if (mode === "report") write(path.join(runDir, "result.md"), "changed");
    if (mode === "tree") write(path.join(repo, "src/b"), "changed");
    if (mode === "child") git(repo, "commit", "--allow-empty", "-m", "other");
    const resumed = runTeam({ ...opts, resume: loadRunState(runDir) });
    if (["report", "tree", "child"].includes(mode)) await expect(resumed).rejects.toThrow();
    else {
      await resumed;
      const state = loadRunState(runDir);
      expect(state.workflow?.accepted).toHaveLength(3);
      expect(state.verify).toHaveLength(1);
      expect(git(repo, "rev-parse", "HEAD").trim()).toBe(sha);
      const { readSnapshot } = await import("../src/solo-evidence-finalize.js");
      const snapshot = readSnapshot(fs.realpathSync(runDir), state.verify_done!);
      expect(snapshot.binding.data.sourceSha).toBe(sha);
      expect(snapshot.matrix.delivery.eligible).toBe(false);
      expect(snapshot.matrix.review.approved).toBe(false);
      const dir = path.join(runDir, "evidence", "1", state.verify_done!.snapshotId!);
      fs.appendFileSync(path.join(dir, "matrix.json"), " ");
      expect(() => readSnapshot(fs.realpathSync(runDir), state.verify_done!)).toThrow(/snapshot/);
      expect(snapshot.report).toBe(fs.readFileSync(path.join(runDir, "result.md"), "utf8"));
    }
    expect(calls).toBe(3);
  } finally {
    setFaultHook(undefined);
    evidenceLease.release();
    env.cleanup();
  }
});
