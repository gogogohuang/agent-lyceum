import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Invoker } from "../src/adapters/index.js";
import { resolveProject } from "../src/config.js";
import { runTeam } from "../src/dispatcher.js";
import { discoverCommands, localApproval } from "../src/local-verification.js";
import { projectPaths } from "../src/paths.js";
import { outboxDir } from "../src/policy.js";
import { collectFacts } from "../src/review-facts.js";
import { loadRunState, newRunState } from "../src/run-store.js";
import { TRUSTED } from "../src/schema.js";
import { soloProject } from "../src/solo.js";
import { buildRunReport } from "../src/status.js";
import { prepareTask } from "../src/task.js";
import { runVerify } from "../src/verify.js";
import { planWorkspace, prepareAgentWorkspace, snapshotCommit } from "../src/worktree.js";
import { FULL_DONE, git, initGitRepo, write } from "./helpers.js";

vi.setConfig({ testTimeout: 45000 });
let root: string, repo: string, home: string, registration: string;
const scripts = { lint: 'if test -f "$HOME/advance"; then git -C "$HOME/repo" merge --ff-only advance; fi', test: 'echo A >> "$HOME/tests"' };
const project = () => resolveProject(home, "demo");
const head = () => git(repo, "rev-parse", "HEAD");

function register(commands: Record<string, string>) {
  const list = discoverCommands(repo, commands);
  const approval = localApproval("demo", repo, head(), list);
  write(registration, JSON.stringify({ version: 2, dir: repo, developer: "codex", reviewer: "claude-code",
    commands: list.map(({ name, run }) => ({ name, run })), approval }));
  return approval;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-approval-")));
  repo = path.join(root, "repo");
  home = path.join(root, "data");
  vi.stubEnv("HOME", root);
  vi.stubEnv("npm_config_offline", "true");
  vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(root, "config"));
  registration = path.join(projectPaths(home, "demo").root, "registration.json");
  write(path.join(home, "access.json"), JSON.stringify({ version: 1, runtime_access: TRUSTED }));
  initGitRepo(repo, { "package.json": JSON.stringify({ scripts }), ".npmrc": "audit=false\n" });
  register(scripts);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function workspace(id: string) {
  const p = soloProject(project(), "developer");
  const ws = prepareAgentWorkspace(p, id, p.lead, snapshotCommit(p, id, head()));
  const runDir = path.join(p.paths.runs, id);
  const verify = (end?: () => void) => runVerify(p.verify!, runDir, [], { project: p, workspace: ws, cwd: ws.dir }, { end });
  return { ws, verify };
}

it("keeps A through HEAD advancement during verification, review, status and resume after B approval", async () => {
  const a = project();
  const base = head();
  const runDir = path.join(a.paths.runs, "old");
  const task = prepareTask({ cwd: repo, runDir, text: "Add a file" });
  let calls = 0;
  const invoker: Invoker = async i => {
    if (++calls > 2) throw Error("unexpected retry");
    write(path.join(i.project.workspaces![i.agent.name]!.dir, "change"), String(calls));
    write(path.join(outboxDir(i.project, i.agent.name), "done-" + calls + ".md"),
      "---\ntype: done\nsubject: finished " + calls + "\noutcome: completed\n---\n\n" + FULL_DONE);
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  const check = () => {
    const state = loadRunState(runDir);
    expect(state.verify?.at(-1)).toMatchObject({ passed: true, commands: [{ name: "lint" }, { name: "test" }] });
    expect(collectFacts({ home, project: "demo", implRunId: "old" }).verifyError).toBeUndefined();
    expect(buildRunReport({ dir: runDir, state }, project()).delivery).toMatchObject({ state: "in_review", evidence: { verification: "passed" } });
    expect(planWorkspace(project(), state).baseSha).toBe(base);
    return state;
  };
  const advance = git(repo, "commit-tree", "HEAD^{tree}", "-p", base, "-m", "advance");
  git(repo, "branch", "advance", advance);
  write(path.join(root, "advance"), "");
  await runTeam({ project: a, task, runDir, invoker, log: () => {} });
  expect(head()).toBe(advance);
  check();
  fs.unlinkSync(path.join(root, "advance"));
  const b = { test: 'echo B >> "$HOME/tests"' };
  write(path.join(repo, "package.json"), JSON.stringify({ scripts: b }));
  git(repo, "commit", "-qam", "B");
  expect(() => planWorkspace(a)).toThrow(/approval/);
  check();
  register(b);
  const resume = check();
  await runTeam({ project: project(), runDir, invoker, resume, followup: { text: "Update the file" }, log: () => {} });
  const final = check();
  expect(fs.readFileSync(path.join(root, "tests"), "utf8")).toBe("A\nA\n");
  const branch = "refs/heads/" + final.result_branch!.branch;
  git(repo, "update-ref", branch, head());
  expect(buildRunReport({ dir: runDir, state: final }, project()).delivery?.reason).toBe("head_moved");
  git(repo, "update-ref", branch, final.result_branch!.head);
  fs.chmodSync(path.join(runDir, "task.md"), 0o600);
  write(path.join(runDir, "task.md"), "different requirements");
  expect(collectFacts({ home, project: "demo", implRunId: "old" }).verifyError).toMatch(/bound/);
  expect(buildRunReport({ dir: runDir, state: final }, project()).delivery?.reason).toBe("verification_stale");
});

it("isolates concurrent worktrees and accepts version, description and dependency edits", async () => {
  const a = workspace("one");
  const other = { test: 'echo B >> "$HOME/tests"' };
  write(path.join(repo, "package.json"), JSON.stringify({ scripts: other }));
  git(repo, "commit", "-qam", "B");
  register(other);
  const b = workspace("two");
  write(path.join(a.ws.dir, "package.json"), JSON.stringify({ scripts, version: "2.0.0", description: "x", dependencies: { x: "1" } }));
  expect(await Promise.all([a.verify(), b.verify()])).toMatchObject([{ passed: true }, { passed: true }]);
  expect(fs.readFileSync(path.join(root, "tests"), "utf8").trim().split("\n").sort()).toEqual(["A", "B"]);
});

it.each(["registration", "approval", "access", "invalid"])("stops before test when %s is revoked or unreadable after lint", async kind => {
  const { verify } = workspace("one");
  let first = true;
  const out = await verify(() => {
    if (!first) return;
    first = false;
    if (kind === "approval") {
      const record = JSON.parse(fs.readFileSync(registration, "utf8"));
      delete record.approval;
      write(registration, JSON.stringify({ ...record, version: 1 }));
    } else if (kind === "invalid") write(registration, "{");
    else fs.unlinkSync(kind === "access" ? path.join(home, "access.json") : registration);
  });
  expect(out).toMatchObject({ passed: false, commands: [{ exit: 0 }, { name: "test", exit: null }] });
  expect(fs.existsSync(path.join(root, "tests"))).toBe(false);
});

it("rejects new hooks, malformed manifests, changed npmrc and a replaced workspace", async () => {
  const { ws, verify } = workspace("one");
  const file = path.join(ws.dir, "package.json");
  for (const text of ["{", JSON.stringify({ scripts: { ...scripts, pretest: "echo unexpected" } })]) {
    write(file, text);
    expect(await verify()).toMatchObject({ passed: false, failed: { exit: null } });
  }
  write(file, JSON.stringify({ scripts }));
  write(path.join(ws.dir, ".npmrc"), "audit=true\n");
  expect(await verify()).toMatchObject({ passed: false, failed: { exit: null } });
  write(path.join(ws.dir, ".npmrc"), "audit=false\n");
  fs.renameSync(ws.dir, ws.dir + "-moved");
  fs.symlinkSync(ws.dir + "-moved", ws.dir);
  expect(await verify()).toMatchObject({ passed: false, failed: { exit: null } });
  fs.unlinkSync(ws.dir);
  fs.cpSync(ws.dir + "-moved", ws.dir, { recursive: true });
  expect(await verify()).toMatchObject({ passed: false, failed: { exit: null } });
});

it("fails closed on missing base objects or an incorrect run digest", () => {
  const pin = project().verify!.approval!;
  for (const [base, digest] of [["0".repeat(40), pin.digest], [pin.commit, "0".repeat(64)]] as const) {
    const state = newRunState({ project: "demo", run_id: "old", workspace_mode: "worktree", lead_workspace: true, base_sha: base, base_ref: base });
    expect(() => planWorkspace(project(), { ...state, local_approval: digest })).toThrow();
  }
});
