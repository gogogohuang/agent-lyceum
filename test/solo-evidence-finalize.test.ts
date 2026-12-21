import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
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
  "history-ahead-checkout",
  "history-accepted-checkout",
  "history-moved-checkout",
  "legacy-checkout",
  "precious-checkout",
  "race-checkout",
  "index",
  "lock",
  "remote",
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
    if (mode === "remote") git(env.repo, "commit", "--allow-empty", "-m", "local");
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
        if (mode === "precious-checkout" || mode === "legacy-checkout") {
          write(path.join(repo, "src/b"), "precious");
          git(repo, "add", "src/b");
        }
        if (!history) write(path.join(repo, "src/b"), "two");
        if (history && mode !== "history" && mode !== "history-checkout") git(repo, "commit", "--allow-empty", "-m", "ahead");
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
          if (mode === "history-accepted-checkout" && step === "workflow:final-accepted") throw Error("interrupted");
          if (
            step ===
            "evidence:" +
              (["legacy-checkout", "race-checkout", "index", "lock", "history-ahead-checkout", "history-moved-checkout"].includes(mode) ? "intent" :
              ["pointer", "files", "finalized"].includes(mode)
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
      : mode === "remote" ? { mode: "worktree" as const, leadWorktree: true, baseSha: head } : undefined;
    const opts = { project, runDir, evidenceLease, invoker, log: () => {}, plan };
    // Simulate an older writer that admitted a conflicting index into intent.
    const legacy = mode === "legacy-checkout"
      ? vi.spyOn(await import("../src/solo-evidence-finalize.js"), "checkEvidenceIndex").mockImplementationOnce(() => {})
      : undefined;
    function assertPreserved() {
      expect(git(repo, "show", ":src/b")).toBe("precious");
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
      expect(loadRunState(runDir).verify_done?.snapshotId).toBeUndefined();
    }
    const initial = runTeam({
      ...opts,
      task: { source: "file", content, copyPath, bytes: Buffer.byteLength(content), inline: true },
      soloAgent: "lead",
    });
    if (mode === "precious-checkout") {
      await expect(initial).rejects.toThrow(/index/);
      assertPreserved();
      return;
    }
    await expect(initial).rejects.toThrow("interrupted");
    setFaultHook(undefined);
    const sha = git(repo, "rev-parse", "HEAD").trim();
    if (legacy) {
      legacy.mockRestore();
      await expect(runTeam({ ...opts, resume: loadRunState(runDir) })).rejects.toThrow(/index/);
      assertPreserved();
      return;
    }
    if (mode === "race-checkout") {
      const index = git(repo, "rev-parse", "--absolute-git-dir") + "/index";
      const open = fs.openSync;
      const copy = fs.copyFileSync;
      let raced = false;
      function stage() {
        raced = true;
        write(path.join(repo, "src/b"), "precious");
        git(repo, "add", "src/b");
        write(path.join(repo, "src/b"), "two");
      }
      vi.spyOn(fs, "openSync").mockImplementation((file, flags, perm) => {
        if (file === index + ".lock" && flags === "wx" && !raced) stage();
        return open(file, flags, perm);
      });
      vi.spyOn(fs, "copyFileSync").mockImplementation((src, dest, flags) => {
        if (src !== index) return copy(src, dest, flags);
        const bytes = fs.readFileSync(src);
        stage();
        fs.writeFileSync(dest, bytes, { flag: "wx" });
      });
      try {
        await expect(runTeam({ ...opts, resume: loadRunState(runDir) })).rejects.toThrow(/index/);
      } finally {
        vi.restoreAllMocks();
      }
      expect(raced).toBe(true);
      assertPreserved();
      return;
    }
    if (mode === "index" || mode === "lock") {
      const lock = git(repo, "rev-parse", "--absolute-git-dir") + "/index.lock";
      if (mode === "lock") write(lock, "busy");
      else {
        write(path.join(repo, "src/b"), "precious");
        git(repo, "add", "src/b");
        write(path.join(repo, "src/b"), "two");
      }
      const staged = git(repo, "ls-files", "--stage");
      await expect(runTeam({ ...opts, resume: loadRunState(runDir) })).rejects.toThrow();
      expect(git(repo, "ls-files", "--stage")).toBe(staged);
      if (mode === "lock") expect(fs.readFileSync(lock, "utf8")).toBe("busy");
      else expect(git(repo, "show", ":src/b")).toBe("precious");
      expect(git(repo, "rev-parse", "HEAD").trim()).toBe(sha);
      return;
    }
    if (mode === "history-moved-checkout") {
      git(repo, "commit", "--allow-empty", "-m", "other");
      await expect(runTeam({ ...opts, resume: loadRunState(runDir) })).rejects.toThrow(/intent tip/);
      return;
    }
    if (["history-ahead-checkout", "history-accepted-checkout"].includes(mode)) expect(sha).not.toBe(head);
    else if (history) expect(sha).toBe(head);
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
      expect(snapshot.binding.data.baseSha).toBe(head);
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
