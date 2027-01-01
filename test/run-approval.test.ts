import { spawnSync } from "node:child_process";
import { readRecovery } from "../src/recovery.js";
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
  const task = prepareTask({ cwd: repo, runDir, text: "Add a file\n## Review policy\ncross_runtime: inherit\nsource: task" });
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
  await runTeam({ project: project(), runDir, invoker, resume, followup: { text: "Update the file\n## Review policy\ncross_runtime: inherit\nsource: task" }, log: () => {} });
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

function pipeline(saved: boolean) {
  const file = path.join(root, "script.json");
  const calls = ["first", "second"].flatMap(change => [
    { writes: { change }, mail: [{ type: "done", outcome: "completed", body: FULL_DONE }] },
    { agent: "reviewer", evidence: true, result: "Looks right.\nREVIEW_VERDICT: pass" },
  ]);
  write(file, JSON.stringify({ calls }));
  for (const bin of ["codex", "claude"]) {
    const fake = path.resolve("test/fixtures/runtime/fake-" + bin + ".mjs");
    fs.writeFileSync(path.join(root, bin), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
  }
  const prefs = path.join(root, "config/preferences.yaml");
  if (saved) write(prefs, JSON.stringify({ agents: {
    developer: { model: "gpt-6.3-astra" }, reviewer: { model: "claude-opus-5-6" },
  } }));
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", path.resolve("node_modules/tsx/dist/loader.mjs"),
      path.resolve("src/cli.ts"), "--home", home, ...args, "-p", "demo"], {
      cwd: repo, encoding: "utf8", timeout: 30000,
      env: { HOME: root, PATH: root + path.delimiter + process.env.PATH, FAKE_SCRIPT: file,
        AGENT_LYCEUM_CONFIG_HOME: path.dirname(prefs), npm_config_offline: "true" },
    });
    return { code: r.status, output: r.stdout + r.stderr };
  };
  const start = cli("run", "Add a file");
  expect(start.code, start.output).toBe(0);
  const runs = project().paths.runs;
  const [id] = fs.readdirSync(runs);
  const dir = path.join(runs, id!);
  const state = () => loadRunState(dir);
  const initial = state();
  expect(initial.recovery).toBeDefined();
  expect(Boolean(readRecovery(dir)[0]!.data.models)).toBe(saved);
  expect(initial.verify?.at(-1)?.passed).toBe(true);
  if (saved) fs.renameSync(path.dirname(prefs), path.join(root, "old-config"));
  const resume = () => cli("resume", id!, "Update the file");
  const rejectDrift = () => {
    write(prefs, JSON.stringify({ agents: { reviewer: { model: "different" } } }));
    const blocked = resume();
    expect(blocked.code, blocked.output).toBe(1);
    expect(blocked.output).toContain("Recovery policy conflict");
    expect(fs.readFileSync(path.join(root, "tests"), "utf8")).toBe("A\n");
    fs.renameSync(path.dirname(prefs), path.join(root, "changed-config"));
  };
  return { initial, state, resume, rejectDrift };
}

it.each([false, true])("CLI pipeline resumes A after B approval with saved models=%s", saved => {
  const { initial, state, resume, rejectDrift } = pipeline(saved);
  const b = { test: 'echo B >> "$HOME/tests"' };
  write(path.join(repo, "package.json"), JSON.stringify({ scripts: b }));
  git(repo, "commit", "-qam", "B");
  register(b);
  rejectDrift();
  const result = resume();
  expect(result.code, result.output).toBe(0);
  expect(state().local_approval).toBe(initial.local_approval);
  expect(state().verify?.at(-1)).toMatchObject({ passed: true, commands: [{ name: "lint" }, { name: "test" }] });
  expect(fs.readFileSync(path.join(root, "tests"), "utf8")).toBe("A\nA\n");
});

it("CLI pipeline preserves the approved workspace on merged follow-up", () => {
  const { initial, state, resume, rejectDrift } = pipeline(false);
  const { branch, head: first } = initial.result_branch!;
  git(repo, "merge", "--ff-only", branch);
  const ws = path.join(home, "worktrees", "demo", initial.run_id, "developer");
  const identity = () => ({
    inode: fs.statSync(ws).ino, branch: git(ws, "branch", "--show-current"),
    snapshot: git(repo, "rev-parse", "refs/agent-lyceum/" + initial.run_id + "/base-0"),
    base: state().base_sha, approval: state().local_approval,
  });
  const before = identity();
  expect(before).toMatchObject({ branch, snapshot: initial.base_sha });
  rejectDrift();
  expect(identity()).toEqual(before);
  expect(git(repo, "rev-parse", branch)).toBe(first);
  const result = resume();
  expect.soft(identity(), result.output).toEqual(before);
  expect(result.code, result.output).toBe(0);
  expect(git(repo, "rev-parse", branch + "^")).toBe(first);
  expect(fs.readFileSync(path.join(ws, "change"), "utf8")).toBe("second");
  expect(fs.readFileSync(path.join(root, "tests"), "utf8")).toBe("A\nA\n");
});
