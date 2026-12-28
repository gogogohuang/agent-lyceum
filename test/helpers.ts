import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveProject, type ResolvedProject } from "../src/config.js";
import { addProject, initHome } from "../src/scaffold.js";

import { GLOBAL_TEAM_YAML, PERSONAS, projectSettings } from "./custom-team.js";

export interface TestEnv {
  config: string;
  root: string;
  home: string;
  repo: string;
  project: () => ResolvedProject;
  editProjectYaml: (fn: (text: string) => string) => void;
  cleanup: () => void;
}

export function makeEnv(name = "demo"): TestEnv {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-lyceum-test-")));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  initHome(home);
  const config = path.join(root, "config");
  const previous = process.env.AGENT_LYCEUM_CONFIG_HOME;
  process.env.AGENT_LYCEUM_CONFIG_HOME = config;
  write(path.join(home,"access.json"),JSON.stringify({ version: 1, runtime_access: "i-trust-this-host-and-providers-without-read-isolation" }));
  write(path.join(config, "preferences.yaml"), GLOBAL_TEAM_YAML);
  for (const [role, persona] of Object.entries(PERSONAS)) {
    write(path.join(config, "agents", role, "AGENT.md"), persona);
    fs.mkdirSync(path.join(home, "memory", role), {recursive:true});
  }
  addProject(home, name, repo);
  const cfg = path.join(config, "projects", name, "project.yaml");
  write(cfg, projectSettings(name, repo));
  write(path.join(home,"projects",name,"shared/common/COMMON.md"), "# Shared\n");
  return {
    root,
    home,
    config,
    repo,
    project: () => resolveProject(home, name),
    editProjectYaml: (fn) => fs.writeFileSync(cfg, fn(fs.readFileSync(cfg, "utf8"))),
    cleanup: () => {
      if (process.env.AGENT_LYCEUM_CONFIG_HOME === config) {
        if (previous === undefined) delete process.env.AGENT_LYCEUM_CONFIG_HOME;
        else process.env.AGENT_LYCEUM_CONFIG_HOME = previous;
      }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A `done` body that meets the completion contract for `outcome: completed`. */
export const FULL_DONE = "## Result\nShipped.\n\n## Files\n- src/x.ts\n\n## Verification\nnpm test: passed\n\n## Decisions\nNone\n\n## Not done\nNone\n";

/** A `reply` body that carries every required heading. */
export const REPLY_BODY = "## Changes\nNone\n## Verification\nNone\n## Open items\nNone\n## Risks\nNone";

/** A `task` body that carries every required heading. */
export const TASK_BODY = "## Goal\nx\n## Acceptance criteria\n- `npm test`\n## Scope\nNone\n## Upstream\nNone";

/** `text` followed by the headings a `task` or `reply` must carry, so the mail is not sent back. */
export function withSections(type: string, text: string): string {
  return `${text}\n\n${type === "task" ? TASK_BODY : REPLY_BODY}`;
}

/** A role whose name ends with `-reviewer`. Project agents come from project.yaml; the persona file is the global default. */
export function registerReviewer(env: TestEnv, name: string): void {
  const projects = fs.readdirSync(path.join(env.home, "projects"));
  const cfg = path.join(env.config, "projects", projects[0]!, "project.yaml");
  const text = fs.readFileSync(cfg, "utf8");
  if (!text.includes(`\n  ${name}:\n`)) {
    fs.writeFileSync(cfg, text.replace("  fe-member:\n", `  ${name}:\n    runtime: claude-code\n    can_message: [lead]\n  fe-member:\n`));
  }
  const dir = path.join(env.config, "agents", name);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, "AGENT.md");
  if (!fs.existsSync(dest)) fs.copyFileSync(path.join(env.config, "agents", "fe-member", "AGENT.md"), dest);
}

export function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
}

/** A git repo with one commit holding `files` (default: src/web/a.txt and tests/t.txt). */
export function initGitRepo(dir: string, files: Record<string, string> = { "src/web/a.txt": "a\n", "tests/t.txt": "t\n" }): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  for (const [f, c] of Object.entries(files)) write(path.join(dir, f), c);
  write(path.join(dir, ".gitignore"), "ignored.log\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
}

/** Parallel agents and concurrent runs need no setting any more: a git repo with a commit gets worktrees. Kept so tests read the same. */
export function makeParallel(_env: TestEnv): void {}

/** See `makeParallel`. */
export function makeConcurrent(_env: TestEnv, _n = 2): void {}

export function makeMemoryEnv(name = "demo"): TestEnv {
  return makeEnv(name);
}

/** The parts of `buildClaudeSettings` output the tests read. */
export interface ClaudeSettingsView {
  permissions: { allow: string[]; deny: string[] };
  sandbox: { enabled: boolean; allowUnsandboxedCommands: boolean; filesystem: { allowWrite: string[]; denyWrite: string[] } };
}

/** Plain-read snapshot of memory roots: the hardened reader the dispatcher uses returns `unsupported` in this sandbox. */
export function plainMemorySnapshot(roots: readonly { scope: "global" | "project" | "task" | "shared-global" | "shared-project"; dir: string }[]) {
  const files: { scope: (typeof roots)[number]["scope"]; rel: string; path: string; read: { ok: true; buf: Buffer; mtimeMs: number; truncated: false } }[] = [];
  const indexes: { scope: (typeof roots)[number]["scope"]; buf: Buffer }[] = [];
  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    for (const name of fs.readdirSync(root.dir)) {
      if (name.startsWith(".") || !name.endsWith(".md")) continue;
      const abs = path.join(root.dir, name);
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      const buf = fs.readFileSync(abs);
      if (name === "MEMORY.md") indexes.push({ scope: root.scope, buf });
      else files.push({ scope: root.scope, rel: name, path: abs, read: { ok: true, buf, mtimeMs: st.mtimeMs, truncated: false } });
    }
  }
  return { indexes, files, scanTruncated: false as const, skips: {} };
}
