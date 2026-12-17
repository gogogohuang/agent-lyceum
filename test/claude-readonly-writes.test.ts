import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import type { WakeInput } from "../src/adapters/types.js";
import { callReadOnlyPolicy } from "../src/call.js";
import { canonicalPath } from "../src/paths.js";
import { coordinatePolicy, memoryDirs, outboxDir, readOnlyPolicy, writePolicy } from "../src/policy.js";
import { type ClaudeSettingsView, makeEnv, registerReviewer, type TestEnv } from "./helpers.js";

let env: TestEnv;
beforeEach(() => {
  env = makeEnv();
  registerReviewer(env, "cli-reviewer");
});
afterEach(() => env.cleanup());

function invoke(project: WakeInput["project"], name: string, policy?: WakeInput["policy"]) {
  const workDir = path.join(env.root, "wake");
  const invocation = buildClaudeInvocation({
    project, agent: project.agents[name], policy, workDir,
    systemPrompt: "SYS", userPrompt: "USER", timeoutSec: 5,
  });
  const settingsPath = path.join(workDir, "claude-settings.json");
  const settings: ClaudeSettingsView = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const addDirs = invocation.args.flatMap((arg, i) => arg === "--add-dir" ? [invocation.args[i + 1]] : []);
  return { ...invocation, settings, settingsPath, addDirs };
}

it.each([
  { name: "cli-reviewer", mode: "reviewer without a worktree", policyFor: readOnlyPolicy, worktree: false },
  { name: "cli-reviewer", mode: "reviewer in a monorepo worktree", policyFor: readOnlyPolicy, worktree: true },
  { name: "lead", mode: "coordinate wake", policyFor: coordinatePolicy, worktree: true },
  { name: "cli-reviewer", mode: "read-only call", policyFor: callReadOnlyPolicy, worktree: false },
])("protects read-only directories for $mode", ({ name, policyFor, worktree }) => {
  const project = env.project();
  const agent = project.agents[name];
  const root = path.join(env.root, "checkout");
  const dir = path.join(root, "package");
  const gitDir = path.join(env.repo, ".git", "worktrees", name);
  if (worktree) {
    fs.mkdirSync(dir, { recursive: true });
    project.workspaces = { [name]: { agent: name, root, dir, gitDir, commonDir: path.join(env.repo, ".git"), branch: "review" } };
  }
  const policy = policyFor(project, agent);
  const { settings, addDirs } = invoke(project, name, policy);
  const { allowWrite, denyWrite } = settings.sandbox.filesystem;
  expect(settings.permissions.allow).toContain("Read");
  for (const target of worktree ? [root, dir, gitDir] : [project.dir]) {
    const real = canonicalPath(target);
    expect(denyWrite.map(canonicalPath)).toContain(real);
    expect(settings.permissions.deny).toContain(`Edit(/${real}/**)`);
    expect(addDirs.map(canonicalPath)).not.toContain(real);
  }
  if (policyFor === readOnlyPolicy) {
    for (const target of [...memoryDirs(agent), outboxDir(project, name)]) {
      expect(allowWrite).toContain(target);
      const real = canonicalPath(target);
      expect(denyWrite.map(canonicalPath).some((d) => real === d || real.startsWith(d + path.sep))).toBe(false);
    }
  }
});

it("withholds memory inside the checkout even through an alias", () => {
  const project = env.project();
  const name = "cli-reviewer";
  const agent = project.agents[name];
  const alias = path.join(env.root, "repo-alias");
  fs.symlinkSync(project.dir, alias);
  const memory = path.join(alias, "memory");
  agent.memory.global = memory;
  const policy = readOnlyPolicy(project, agent);
  expect(policy.allowDirs).not.toContain(memory);
  const { settings, addDirs } = invoke(project, name, policy);
  expect(settings.sandbox.filesystem.allowWrite).not.toContain(memory);
  expect(settings.sandbox.filesystem.denyWrite.map(canonicalPath)).toContain(canonicalPath(project.dir));
  expect(settings.permissions.deny).toContain(`Edit(/${canonicalPath(project.dir)}/**)`);
  expect(addDirs.map(canonicalPath)).not.toContain(canonicalPath(project.dir));
  expect(addDirs).not.toContain(memory);
});

it("preserves the implementer settings and argv", () => {
  const project = env.project();
  const agent = project.agents["fe-member"];
  const policy = writePolicy(project, agent);
  const { args, cwd, settings, settingsPath } = invoke(project, agent.name);
  expect(cwd).toBe(project.dir);
  expect(args).toEqual([
    "-p", "--output-format", "json", "--permission-mode", "dontAsk",
    "--settings", settingsPath, "--append-system-prompt-file", path.join(path.dirname(settingsPath), "system-prompt.md"),
    ...[...new Set([...policy.allowDirs, ...policy.readDirs, ...policy.allowFiles.map((file) => path.dirname(file))])]
      .filter((dir) => dir !== cwd && !dir.startsWith(cwd + path.sep))
      .flatMap((dir) => ["--add-dir", dir]),
  ]);
  expect(settings).toMatchObject({
    disableAllHooks: true,
    permissions: { allow: ["Bash", "Read", "Glob", "Grep", `Edit(/${cwd}/**)`, ...policy.allowDirs.map((dir) => `Edit(/${dir}/**)`)] },
    sandbox: { enabled: true, allowUnsandboxedCommands: false, filesystem: { allowWrite: [cwd, ...policy.allowDirs], denyWrite: policy.deny } },
  });
  expect(settings.permissions.deny).toEqual(policy.deny.flatMap((target) => [
    `Edit(/${target})`, ...(fs.statSync(target, { throwIfNoEntry: false })?.isFile() ? [] : [`Edit(/${target}/**)`]),
  ]));
});
