import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { discoverCommands, localApproval } from "../src/local-verification.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { TRUSTED } from "../src/schema.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, git, initGitRepo, write } from "./helpers.js";
import { resolveProject, registrationForUpdate } from "../src/config.js";
import { projectPaths } from "../src/paths.js";

let root: string, home: string, file: string;
const commands = [{ name: "test", run: "npm test" }];
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "approval-config-")));
  vi.stubEnv("HOME", root);
  vi.stubEnv("npm_config_offline", "true");
  vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(root, "config"));
  home = path.join(root, "data");
  const paths = projectPaths(home, "demo");
  file = paths.config;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(paths.root, { recursive: true });
  fs.writeFileSync(path.join(paths.root, "registration.json"), JSON.stringify({
    version: 2, dir: home, developer: "codex", reviewer: "claude-code", commands,
    approval: { project: "demo", dir: home, commonDir: home, tree: "a".repeat(40), commit: "b".repeat(40), digest: "c".repeat(64) },
  }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("permits equivalent protected fields but checks explicit verification against the replacement too", () => {
  fs.writeFileSync(file, JSON.stringify({ team: { lead: "coordinator" }, verify: { commands },
    dispatcher: { retry: 3, wake_timeout_sec: 0, max_instances: 2 }, screenshots: false }));
  expect(registrationForUpdate(home, "demo", commands).commands).toEqual(commands);
  expect(() => registrationForUpdate(home, "demo", [{ name: "lint", run: "npm run lint" }])).toThrow("verify.commands");
});

it.each([
  ["agents", { developer: { runtime: "codex", sandbox: { network: ["example.org"], write: ["/tmp/extra"] } } }],
  ["reviewers", { reviewer: { runtime: "codex" } }],
  ["team", { lead: "developer" }],
  ["solo", { pipeline: { enabled: false } }],
  ["verify", { commands, cross_runtime: false }],
  ["dispatcher", { fallback: [{ runtime: "claude-code" }] }],
] as const)("identifies a protected %s change", (key, value) => {
  fs.writeFileSync(file, JSON.stringify({ [key]: value }));
  expect(() => registrationForUpdate(home, "demo")).toThrow(key);
});

it("starts and verifies three successive Runs with distinct pins and unchanged .npmrc", async () => {
  const repo = path.join(root, "repo");
  const scripts = { test: "echo verified" };
  initGitRepo(repo, { "package.json": JSON.stringify({ scripts }), ".npmrc": "audit=false\n" });
  const head = () => git(repo, "rev-parse", "HEAD");
  const config = path.join(projectPaths(home, "demo").root, "registration.json");
  const approval = localApproval("demo", repo, head(), discoverCommands(repo, scripts));
  write(config, JSON.stringify({ version: 2, dir: repo, developer: "codex", reviewer: "claude-code", commands, approval }));
  write(path.join(home, "access.json"), JSON.stringify({ version: 1, runtime_access: TRUSTED }));
  write(file, "dispatcher:\n  max_instances: 2\n  wake_timeout_sec: 0\n");
  for (const id of ["one", "two", "three"]) {
    const sourceCommit = head();
    git(repo, "commit", "--allow-empty", "-m", id);
    const project = resolveProject(home, "demo");
    const runDir = path.join(project.paths.runs, id);
    const task = prepareTask({ cwd: repo, runDir, text: "Add a file" });
    await runTeam({ project, task, runDir, log: () => {}, invoker: async i => {
      write(path.join(i.project.workspaces![i.agent.name]!.dir, "change"), id);
      write(path.join(outboxDir(i.project, i.agent.name), "done.md"),
        "---\ntype: done\nsubject: finished\noutcome: completed\n---\n\n" + FULL_DONE);
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    } });
    const saved = JSON.parse(fs.readFileSync(config, "utf8"));
    expect(saved).toMatchObject({ approval: { commit: head() }, reuse: { sourceCommit } });
    const state = loadRunState(runDir);
    expect(state).toMatchObject({ base_sha: head(), local_approval: saved.approval.digest });
    expect(state.verify?.at(-1)?.passed).toBe(true);
  }
}, 60000);

it("rejects unknown roles and non-string values in registration models", () => {
  const config = path.join(projectPaths(home, "demo").root, "registration.json");
  const record = JSON.parse(fs.readFileSync(config, "utf8"));
  for (const models of [{ extra: "gpt-custom" }, { developer: 1 }]) {
    fs.writeFileSync(config, JSON.stringify({ ...record, models }));
    expect(() => registrationForUpdate(home, "demo")).toThrow(/extra|developer/);
  }
});
