import * as worktree from "../src/worktree.js";
import { buildRunReport } from "../src/status.js";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { runAccess } from "../src/readonly-run.js";
import { taskKind } from "../src/eval-tasks.js";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { planWorkspace } from "../src/worktree.js";
import { initGitRepo, makeEnv, write } from "./helpers.js";
import { sandbox, root, skill } from "./fixtures/lyceum-skill/launch/harness.js";

const url = "https://github.com/example/demo/pull/555";
function task() {
  const request = "Review " + url;
  const source = { id: "user", version: "turn-1" };
  const limits = { revision: 1, readOnly: true, deny: ["write-product", "write-test"] };
  const authority = { ...limits, at: 1, targets: [], sources: [{ ...source, text: request }] };
  const contract = { ...limits, version: 1, paths: [], sources: [{ ...source, quote: request }], units: [
    { id: "check", phase: "design", action: "read", sourceId: "user", role: "fe-member", pathIds: [], capabilities: [] },
  ] };
  const intent = { request, contract, clarifications: [], assumptions: [], sources: ["user"],
    allow: [], exclude: [], criteria: [{ id: "check", expected: request }] };
  return ["# Review", "## Intent", JSON.stringify(intent), "## Intent Authority", JSON.stringify(authority)].join("\n");
}

it.each(["snapshot-gap", "borrowed", "borrowed-new", "borrowed-edit", "pass", "changes_requested", "drift", "dirty", "ignored", "unresolved", "frontmatter"])("AC1 AC2 AC5 SAFE2-6 Skill to Core PR %s", async mode => {
  const box = sandbox({ values: { "team.lead": "fe-member", "agents.fe-member.runtime": "claude-code" } });
  const env = makeEnv();
  try {
    initGitRepo(env.repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: env.repo, encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD");
    for (let i = 0; i < 20; i++) write(path.join(env.repo, "change" + i), "changed");
    git("add", ".");
    const head = git("commit-tree", git("write-tree"), "-p", base, "-m", "review");
    expect(git("diff", "--name-only", base, head).split("\n")).toHaveLength(20);
    git("read-tree", "--reset", "-u", "HEAD");
    if (mode.startsWith("borrowed")) {
      git("remote", "add", "origin", path.join(env.root, "local.git"));
      git("update-ref", "refs/remotes/origin/main", base);
      fs.appendFileSync(path.join(env.repo, ".git/info/exclude"), "\ndist/\n");
      write(path.join(env.repo, "dist/existing"), "old");
    }
    const mock = (sha: string) => fs.writeFileSync(path.join(box.dir, "gh"),
      `#!/bin/sh\n[ "$*" = "pr view ${url} --json baseRefOid,headRefOid" ] || exit 1\necho '{"baseRefOid":"${base}","headRefOid":"${sha}"}'\n`, { mode: 0o755 });
    mock(mode === "unresolved" ? "bad" : head);
    vi.stubEnv("PATH", box.dir + ":" + process.env.PATH);
    box.configure({ projects: [{ name: "demo", dir: env.repo }] });
    const launch = box.sh("launch", ["run", "--task-file", box.file("input.md", task())], { cwd: env.repo, env: { PATH: process.env.PATH! } }).json;
    if (mode === "unresolved") {
      expect(launch.ok).toBe(false);
      expect(box.starts()).toEqual([]);
      return;
    }
    expect(launch.ok, JSON.stringify(launch.error)).toBe(true);
    const received = String(box.runs()[0]!.received);
    const text = mode === "frontmatter" ? received.split("## Intent")[0]! : received;
    env.editProjectYaml(y => y + "\nverify:\n  max_rejections: 0\n  commands: [{name: test, run: 'exit 1'}]\n");
    if (mode === "snapshot-gap") env.editProjectYaml(y => y + "\nsolo: {pipeline: {enabled: true, reviewer: qa-member}}\n");
    const project = env.project();
    const runDir = path.join(project.paths.runs, "pr");
    let calls = 0;
    let workspace = "";
    const dispatch = runTeam({ project, runDir, soloAgent: "fe-member", plan: planWorkspace(project),
      task: prepareTask({ text, cwd: env.root, runDir }), log: () => {},
      invoker: async input => {
        calls++;
        if (mode === "snapshot-gap") vi.spyOn(worktree, "workingTreeHash").mockRejectedValueOnce(Error("snapshot failed"));
        workspace = input.workspace?.root ?? input.project.dir;
        if (mode === "borrowed-edit") write(path.join(workspace, "dist/existing"), "updated");
        if (mode === "borrowed-new") write(path.join(workspace, "dist/new"), "x");
        expect(fs.existsSync(path.join(input.workspace?.root ?? input.project.dir, "node_modules"))).toBe(false);
        if (mode === "dirty") write(path.join(input.workspace?.root ?? input.project.dir, "left.txt"), "x");
        if (mode === "ignored") write(path.join(input.workspace?.root ?? input.project.dir, "ignored.log"), "x");
        if (mode === "drift") mock("c".repeat(40));
        const verdict = mode === "changes_requested" ? mode : "pass";
        write(path.join(outboxDir(input.project, input.agent.name), "done.md"),
          `---\ntype: done\nsubject: review\noutcome: completed\nreview_head: ${head}\nverdict: ${verdict}\n---\n## Result\n${verdict}\n## Files\nNone\n## Verification\nNot run\n## Decisions\nNone\n## Not done\nNone\n`);
        return { ok: true, text: "", exitCode: 0, timedOut: false };
      } });
    if (mode === "snapshot-gap") {
      try {
        await expect(dispatch).rejects.toThrow(/Workspace snapshot unavailable/);
        expect(loadRunState(runDir).wakes).toMatchObject([{ ok: false, read_only: true }]);
      } finally {
        vi.restoreAllMocks();
      }
      return;
    }
    await dispatch;
    const state = loadRunState(runDir);
    if (mode === "dirty") expect(state.wakes[0]?.read_only).toBe(true);
    if (mode.startsWith("borrowed")) {
      expect(workspace).toBe(project.dir);
      expect(state.ignored_baseline).toMatch(/^[a-f0-9]{64}$/);
      expect(launch.data?.ignoredBaseline).toBe(state.ignored_baseline);
    }
    expect(state.review_target).toMatchObject({ base, head });
    expect(calls, JSON.stringify(state.last_wake)).toBe(1);
    const run = buildRunReport({ dir: runDir, state }, project);
    const delivery = run.delivery!;
    const gate = gateWithFacts(collectFacts({ home: env.home, project: project.name, implRunId: "pr" }));
    if (mode === "drift") {
      expect(state.outcome).not.toBe("completed");
      expect(delivery.report).toMatchObject({ complete: false, version: "changed", changes: "unknown" });
      expect(state.reviews ?? []).toEqual([]);
    } else if (["dirty", "ignored", "borrowed-new", "borrowed-edit", "frontmatter"].includes(mode)) {
      expect(state.outcome).not.toBe("completed");
      expect(state.verify?.[0]?.passed).toBe(false);
      expect(taskKind(state)).toBe("task");
      expect(delivery.report).toBeUndefined();
      expect(gate).not.toMatchObject({ reason: "not-required" });
    } else {
      expect(taskKind(state)).toBe("review");
      expect(gate).toMatchObject({ ok: false, reason: "not-required" });
      expect(delivery.report).toMatchObject({ complete: true, head, changes: mode !== "changes_requested" ? "passed" : "rejected", tests: "not_run" });
      expect(delivery.evidence.verification).not.toBe("passed");
      expect(state.outcome).toBe("completed");
      expect(state.verify ?? []).toEqual([]);
      expect(git("-C", workspace, "rev-parse", "HEAD")).toBe(base);
      expect(state.result_branch).toBeUndefined();
      expect(state.reviews?.at(-1)).toMatchObject({ head, verdict: mode === "changes_requested" ? mode : "pass" });
      expect(fs.readFileSync(run.result_path!, "utf8")).toContain(base + ".." + head);
      const answer = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", path.join(root, "src/cli.ts"),
        "--home", env.home, "review", "gate", "pr", "-p", "demo", "--json"], { encoding: "utf8" }));
      expect(answer).toMatchObject({ required: false, ok: false, report: { complete: true, head } });
      const fake = path.join(root, "test/fixtures/lyceum-skill/status/fake-cli.mjs");
      const answers = box.file("answers.json", JSON.stringify({
        version: { stdout: "0.87.2" }, "help:status": { stdout: "--project --task-id --task-list --json" },
        "help:review gate": { stdout: "--project --json" }, gate: { stdout: answer },
        show: { stdout: { project: { name: "demo" }, run } },
      }));
      const status = (op: string) => JSON.parse(execFileSync(process.execPath,
        [path.join(skill, "scripts/status.mjs"), op, "--run", "pr", "--project", "demo"], { cwd: box.repo,
          env: { ...box.env, HOME: box.dir, PWD: box.repo, LYCEUM_CLI_JSON: JSON.stringify([process.execPath, fake, answers]) },
          encoding: "utf8" })).data;
      expect(status("show")).toMatchObject({ blockers: [], results: expect.arrayContaining([expect.objectContaining({ kind: "readonly_review", head, tests: "not_run", changes: delivery.report!.changes })]) });
      expect(status("gate")).toMatchObject({ required: false, passed: false, report: { head } });
    }
  } finally { vi.unstubAllEnvs(); env.cleanup(); box.cleanup(); }
});

it("SAFE1 requires clean checks and Host authority across the full history", () => {
  const wake = { read_only: true, workspace_check: "clean" };
  const state = { readonly_epochs: 1, wakes: [wake] };
  const classify = (patch: object) => runAccess({ ...state, ...patch } as Parameters<typeof runAccess>[0]);
  expect(classify({})).toBe("read_only");
  expect(classify({ wakes: [{}, wake] })).toBe("writable");
  expect(classify({ reopened: [{}] })).toBe("unknown");
  expect(classify({ reopened: [{}], readonly_epochs: 2, write_authorized: true })).toBe("writable");
  expect(classify({ reopened: [{}], readonly_epochs: 2, wakes: [wake, wake] })).toBe("read_only");
  expect(classify({ wakes: [{ error: "interrupted" }, wake] })).toBe("unknown");
  expect(classify({ active: { dev: {} } })).toBe("unknown");
  expect(classify({ wakes: [{ read_only: true }] })).toBe("unknown");
  expect(classify({ result_branch: { base: "a", head: "b", files: 0 } })).toBe("writable");
});

it("SAFE1 verifies again after implementation followed by a read-only review", async () => {
  const env = makeEnv();
  try {
    initGitRepo(env.repo);
    env.editProjectYaml(y => y + "\nverify:\n  cross_runtime: false\n  commands: [{name: check, run: 'true'}]\n");
    const project = env.project();
    const runDir = path.join(project.paths.runs, "mixed");
    let head: string | undefined;
    const invoker: NonNullable<Parameters<typeof runTeam>[0]["invoker"]> = async input => {
      if (!head) write(path.join(input.workspace!.root, "src/web/change.txt"), "x");
      const pin = head ? `review_head: ${head}\nverdict: pass\n` : "";
      write(path.join(outboxDir(input.project, input.agent.name), "done.md"),
        `---\ntype: done\nsubject: result\noutcome: completed\n${pin}---\n## Result\nOK\n## Files\nsrc/web/change.txt\n## Verification\ncheck\n## Decisions\nNone\n## Not done\nNone\n`);
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    };
    const options = { project, runDir, invoker, log: () => {} };
    await runTeam({ ...options, plan: planWorkspace(project), soloAgent: "fe-member",
      task: prepareTask({ text: "Add a file", cwd: env.root, runDir }) });
    const resume = loadRunState(runDir);
    head = resume.result_branch!.head;
    expect(head).not.toBe(resume.result_branch!.base);
    expect(resume.verify).toHaveLength(1);
    const text = `---\nreview_base: ${resume.result_branch!.base}\nreview_head: ${head}\n---\nReview the change`;
    await runTeam({ ...options, plan: planWorkspace(project, resume), resume, followup: { text } });
    const state = loadRunState(runDir);
    expect(state.wakes.at(-1)?.read_only).toBe(true);
    expect(state.verify).toHaveLength(2);
    expect(runAccess(state)).toBe("writable");
    expect(buildRunReport({ dir: runDir, state }, project).delivery?.report).toBeUndefined();
  } finally { env.cleanup(); }
});
