import { createHash } from "node:crypto";
import { digestOf } from "../src/review-evidence.js";
import * as probes from "../src/solo-evidence-probes.js";
import { bindEvidence, type EvidencePolicy } from "../src/solo-evidence.js";
import { advanceJournal } from "../src/solo-evidence-journal.js";
import { finalizeEvidence, readSnapshot } from "../src/solo-evidence-finalize.js";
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
  "precious-checkout",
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
      commands: [{ name: "unit", run: 'if [ ! -f test/check ] || cmp -s test/check src/b; then printf ok; else printf bad; exit 1; fi', timeout_sec: 5 }],
    },
  };
  const runDir = path.join(project.paths.runs, "final");
  const evidenceLease = acquireProjectLock(project.paths.root, "final");
  try {
    const history = mode.startsWith("history");
    const oracle = { pass: "ok", fail: "bad" };
    const fixture = JSON.stringify({
      version: 1, overlay: history ? [] : [{ path: "test/check", content: "two" }],
      oracle: { unit: oracle, "risk.api": oracle, "risk.race": oracle, "risk.ui": oracle },
      cases: [], findings: [],
    });
    const pin = createHash("sha256").update(fixture).digest("hex");
    initGitRepo(env.repo, { "src/a": "one\n", "solo-probes.json": fixture });
    const phases: string[] = [];
    vi.spyOn(probes, "macProbe").mockReturnValue(request => {
      phases.push(request.phase + "@" + request.sha);
      const passed = history || git(env.repo, "ls-tree", request.sha, "src/b") !== "" &&
        git(env.repo, "show", request.sha + ":src/b") === "two";
      return { requestDigest: digestOf(request), exit: passed ? 0 : 1,
        assertions: request.names.map(name => ({ name, passed })) };
    });
    const head = git(env.repo, "rev-parse", "HEAD").trim();
    if (mode === "remote") git(env.repo, "commit", "--allow-empty", "-m", "local");
    const kind = history ? "history, originalTip: " + head + ", targetRef: refs/heads/result" : "implementation";
    const content =
      "---\nworkflow: refactor\nverify_done: {version: 1, kind: " +
      kind +
      ', scope: [src], checks: [unit], risks: ' + (history ? '[]' : '[api,race,ui]') + ', fixtures: [probes:' + pin + ']}\n---\nChange\n## Acceptance criteria\n- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"one"}\n';
    const copyPath = path.join(runDir, "task.md");
    write(copyPath, content);
    let repo = "";
    let calls = 0;
    let tip = "";
    const invoker: NonNullable<Parameters<typeof runTeam>[0]["invoker"]> = async (input) => {
      calls++;
      const state = loadRunState(runDir);
      const stage = workflowStage(state.workflow!);
      if (stage === "refactor") {
        repo = input.workspace?.root ?? input.project.dir;
        if (history) git(repo, "commit", "--allow-empty", "-m", "ahead");
        else {
          write(path.join(repo, "src/b"), "two");
          git(repo, "add", "src/b");
          git(repo, "commit", "-m", "implement");
          if (mode === "precious-checkout") {
            write(path.join(repo, "src/b"), "precious");
            git(repo, "add", "src/b");
            write(path.join(repo, "src/b"), "two");
          }
        }
        tip = git(repo, "rev-parse", "HEAD");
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
          if (mode === "history-accepted-checkout") {
            if (step === "workflow:final-accepted") throw Error("interrupted");
            return;
          }
          const fault = ["history-ahead-checkout", "history-moved-checkout"].includes(mode) ? "intent" :
            ["pointer", "files", "finalized"].includes(mode) ? mode : "manifest";
          if (step === "evidence:" + fault)
            throw Error("interrupted");
        });
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    };
    const plan = mode.endsWith("checkout")
      ? { mode: "worktree" as const, leadWorktree: false, taskBranch: "main", baseSha: head }
      : mode === "remote" ? { mode: "worktree" as const, leadWorktree: true, baseSha: head } : undefined;
    const opts = { project, runDir, evidenceLease, invoker, log: () => {}, plan };
    const initial = runTeam({
      ...opts,
      task: { source: "file", content, copyPath, bytes: Buffer.byteLength(content), inline: true },
      soloAgent: "lead",
    });
    if (mode === "precious-checkout") {
      await expect(initial).rejects.toThrow(/index/);
      expect(git(repo, "show", ":src/b")).toBe("precious");
      expect(fs.readFileSync(path.join(repo, "src/b"), "utf8")).toBe("two");
      expect(git(repo, "rev-parse", "HEAD")).toBe(tip);
      expect(loadRunState(runDir).verify_done?.snapshotId).toBeUndefined();
      return;
    }
    await expect(initial).rejects.toThrow("interrupted");
    setFaultHook(undefined);
    const sha = git(repo, "rev-parse", "HEAD").trim();
    expect(sha).toBe(tip);
    expect(git(repo, "rev-parse", "HEAD^")).toBe(head);
    expect(phases).toEqual(history ? ["commit@" + tip, "tip@" + tip] :
      ["red@" + head, "green@" + tip, "risk@" + tip]);
    if (mode === "history-moved-checkout") {
      git(repo, "commit", "--allow-empty", "-m", "other");
      const moved = git(repo, "rev-parse", "HEAD");
      await expect(runTeam({ ...opts, resume: loadRunState(runDir) })).rejects.toThrow(/intent tip/);
      expect(git(repo, "rev-parse", "HEAD")).toBe(moved);
      expect(loadRunState(runDir).verify_done?.snapshotId).toBeUndefined();
      return;
    }
    if (mode === "report") write(path.join(runDir, "result.md"), "changed");
    if (mode === "tree") write(path.join(repo, "src/b"), "changed");
    if (mode === "child") git(repo, "commit", "--allow-empty", "-m", "other");
    const beforeResume = git(repo, "rev-parse", "HEAD");
    const resumed = runTeam({ ...opts, resume: loadRunState(runDir) });
    if (mode === "report" || mode === "tree" || mode === "child") {
      const reason = {
        report: /Changed evidence file .*result\.md/,
        tree: /Stale evidence intent/,
        child: /Changed evidence tip/,
      };
      await expect(resumed).rejects.toThrow(reason[mode]);
      expect(git(repo, "rev-parse", "HEAD")).toBe(beforeResume);
      expect(loadRunState(runDir).verify_done?.snapshotId).toBeUndefined();
      if (mode !== "child") {
        const changed = mode === "report" ? path.join(runDir, "result.md") : path.join(repo, "src/b");
        expect(fs.readFileSync(changed, "utf8")).toBe("changed");
      }
    } else {
      expect((await resumed).outcome).toBe("completed");
      const state = loadRunState(runDir);
      expect(state.workflow?.accepted).toHaveLength(3);
      expect(state.verify).toHaveLength(1);
      expect(git(repo, "rev-parse", "HEAD").trim()).toBe(sha);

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
    expect(phases).toHaveLength(history ? 2 : 3);
    expect(calls).toBe(3);
  } finally {
    setFaultHook(undefined);
    vi.restoreAllMocks();
    evidenceLease.release();
    env.cleanup();
  }
});

// Synthetic children are not admitted by the implementation/history pipeline.
// Exercise the underlying Git transaction directly with a code-review binding.
it.each(["commit", "legacy-checkout", "race-checkout", "index", "lock"])("finalize transaction: %s", mode => {
  const env = makeEnv();
  try {
    const repo = env.repo;
    initGitRepo(repo, { "src/a": "one" });
    const root = fs.realpathSync(env.project().paths.runs);
    const run = (...args: string[]) => git(repo, ...args);
    const parent = run("rev-parse", "HEAD");
    const file = path.join(repo, "src/b");
    write(file, "two");
    run("add", "src/b");
    const tree = run("write-tree");
    run("restore", "--staged", "src/b");
    let raced = false;
    function stage() {
      raced = true;
      write(file, "precious");
      run("add", "src/b");
      write(file, "two");
    }
    if (mode === "legacy-checkout") stage();
    const index = run("rev-parse", "--absolute-git-dir") + "/index";
    const lock = index + ".lock";
    const report = "tested";
    const reportDigest = createHash("sha256").update(report).digest("hex");
    const key = { epoch: 1, nonce: "nonce", stageDigest: digestOf("stage"), mailDigest: digestOf("mail") };
    const policy: EvidencePolicy = { version: 1, kind: "code-review", scope: ["src"], checks: [], fixtures: [], risks: [] };
    const binding = bindEvidence(policy, {
      run: "final", epoch: 1, nonce: key.nonce, delivery: "one", repo, baseSha: parent, sourceSha: parent, tree,
      task: "test", followups: [], criteria: [{ id: "AC1", label: "read" }], dependenciesDigest: digestOf([]),
      node: process.version, platform: process.platform, arch: process.arch, environmentDigest: digestOf({}),
      fixturesDigest: digestOf([]), commands: [], verifyIndex: null, verifyDigest: null, reportDigest,
    });
    const rows = [{ nonce: key.nonce, id: "AC1", method: "observation", expected: "two", actual: "two", ref: "obs.AC1", status: "PASS" }] as const;
    advanceJournal(root, 1, key, { phase: "intent", tree, report, verify: null, inputsDigest: binding.bindingId,
      git: { branch: "main", parent, index: run("write-tree") } });
    advanceJournal(root, 1, key, { phase: "accepted" });
    advanceJournal(root, 1, key, { phase: "results", reportDigest });
    const finalize = () => finalizeEvidence(root, key, { policy, binding, rows: [...rows], submitted: rows, verify: null },
      report, repo, undefined, "main", () => {});
    if (mode === "commit") {
      setFaultHook(step => { if (step === "evidence:commit") throw Error("interrupted"); });
      expect(finalize).toThrow("interrupted");
      setFaultHook(undefined);
      const sha = run("rev-parse", "HEAD");
      expect(run("rev-parse", "HEAD^")).toBe(parent);
      expect(run("show", "-s", "--format=%s")).toMatch(/^Solo evidence /);
      const snapshotId = finalize();
      expect(readSnapshot(root, { ...key, snapshotId }).binding.data.sourceSha).toBe(sha);
      expect(run("rev-parse", "HEAD")).toBe(sha);
      expect(run("rev-parse", "HEAD^{tree}")).toBe(tree);
      return;
    }
    if (mode === "index") stage();
    if (mode === "lock") write(lock, "busy");
    const staged = run("ls-files", "--stage");
    if (mode === "race-checkout") {
      const open = fs.openSync;
      const copy = fs.copyFileSync;
      vi.spyOn(fs, "openSync").mockImplementation((file, flags, perm) => {
        if (file === lock && flags === "wx" && !raced) stage();
        return open(file, flags, perm);
      });
      vi.spyOn(fs, "copyFileSync").mockImplementation((src, dest, flags) => {
        if (src !== index) return copy(src, dest, flags);
        const bytes = fs.readFileSync(src);
        stage();
        fs.writeFileSync(dest, bytes, { flag: "wx" });
      });
    }
    expect(finalize).toThrow(mode === "lock" ? /EEXIST/ : /index/);
    if (mode === "race-checkout") expect(raced).toBe(true);
    else expect(run("ls-files", "--stage")).toBe(staged);
    if (mode === "lock") expect(fs.readFileSync(lock, "utf8")).toBe("busy");
    else expect(run("show", ":src/b")).toBe("precious");
    expect(fs.readFileSync(file, "utf8")).toBe("two");
    expect(run("rev-parse", "HEAD")).toBe(parent);
    expect(fs.existsSync(path.join(root, "evidence"))).toBe(false);
  } finally {
    setFaultHook(undefined);
    vi.restoreAllMocks();
    env.cleanup();
  }
});
