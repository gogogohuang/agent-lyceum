import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { readOnlyPolicy, scratchCwd } from "../src/policy.js";
import { buildSystemPromptParts } from "../src/prompt.js";
import { prepareAgentWorkspace } from "../src/worktree.js";
import { git, initGitRepo, makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

it.each([[1,false],[2,false],[1,true]] as const)("maps read-only verification to instance %i's assigned project directory, with no write grant", (k, solo) => {
  env = makeEnv();
  const p = env.project();
  initGitRepo(env.repo, { "nested project/input.txt": "test" });
  p.dir = path.join(env.repo, "nested project");
  const role = "fe-member";
  const name = k === 1 ? role : role + "--2";
  const agent = { ...p.agents[role]!, name, instance: { role, k } };
  p.agents[name] = agent;
  if (solo) { p.solo = "run"; p.lead = name; }
  const ws = prepareAgentWorkspace(p, "run-1", name, "HEAD");
  p.workspaces = { [name]: ws };
  const scratch = scratchCwd(path.join(env.root, "agents", name));
  fs.mkdirSync(scratch, { recursive: true });
  const check = (cwd: string) => spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: env.root } });
  expect(check(scratch).status).toBe(128);
  const policy = readOnlyPolicy(p, agent);
  expect(policy.readDirs).toContain(ws.dir);
  expect(policy.allowDirs).not.toContain(ws.dir);
  const prompt = buildSystemPromptParts(p, agent, { readOnly: true }).map(x => x.text).join("");
  expect(prompt).toContain("Your initial cwd is scratch");
  expect(prompt).toContain("stop and report");
  const dir = JSON.parse(prompt.match(/^Read-only project directory: (.+)$/m)![1]!);
  expect(dir).toBe(ws.dir);
  expect(dir).not.toBe(ws.root);
  const checked = check(dir);
  expect(checked.status).toBe(0);
  expect(checked.stdout.trim()).toBe(git(env.repo, "rev-parse", "HEAD"));
  expect(readOnlyPolicy(p, agent)).toEqual(policy);
  expect(prompt).not.toContain("dispatcher collects your changes");
  expect(buildSystemPromptParts(p, agent).map(x => x.text).join("")).not.toContain("Read-only project directory:");
});

it("does not infer a worktree from the project directory", () => {
  env = makeEnv();
  const p = env.project();
  const prompt = buildSystemPromptParts(p, p.agents["fe-member"]!, { readOnly: true });
  expect(prompt.map(x => x.text).join("")).not.toContain("Read-only project directory:");
});
