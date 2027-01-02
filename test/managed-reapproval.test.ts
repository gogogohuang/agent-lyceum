import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { git, initGitRepo } from "./helpers.js";
import { projectPaths } from "../src/paths.js";
import { projectForRun, resolveProject } from "../src/config.js";
import { acquireProjectLock, listRunLocks } from "../src/project-lock.js";
import { applySimplePreset, detectEnvironment, planSimplePreset } from "../src/simple-preset.js";
import { newRunState } from "../src/run-store.js";
import { planWorkspace } from "../src/worktree.js";

const c1 = "1".repeat(40), c2 = "2".repeat(40);
const options = { managed: true, name: "demo", acceptRuntimeAccess: true };
let root: string, repo: string, home: string;
const detect = () => detectEnvironment(home, repo);
const head = (commit: string) => fs.writeFileSync(path.join(root, "head"), commit + "\n");
const read = (file: string) => fs.readFileSync(file, "utf8");

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "reapprove-")));
  repo = path.join(root, "repo");
  home = path.join(root, "data");
  fs.mkdirSync(repo);
  vi.stubEnv("HOME", root);
  vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(root, "config"));
  vi.stubEnv("PATH", root + path.delimiter + process.env.PATH);
  const bin = (name: string, script: string) => fs.writeFileSync(path.join(root, name), "#!/bin/sh\n" + script, { mode: 0o700 });
  for (const runtime of ["codex", "claude", "npm"]) bin(runtime, `
case "$*" in
  --version) echo v1 ;;
  *--help) echo '--sandbox --json --settings --resume --output-format' ;;
  'login status') echo 'Logged in' ;;
  'auth status --json') echo '{"loggedIn":true}' ;;
  *) exit 3 ;;
esac`);
  // Model an empty commit on a checkout with origin. Only object reads are available.
  head(c1);
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { pretest: "echo pre", test: "echo test" } }));
  bin("git", `
if [ "$1" = "-C" ]; then shift 2; fi
case "$*" in
  --version) echo 'git version 2.45' ;;
  remote) echo origin ;;
  'rev-parse --show-toplevel') echo "$HOME/repo" ;;
  'rev-parse --is-inside-work-tree') echo true ;;
  'rev-parse --verify HEAD'|'rev-parse --verify HEAD^{commit}'|'rev-parse --verify -q HEAD') cat "$HOME/head" ;;
  'rev-parse --verify 2222222222222222222222222222222222222222^{commit}') echo 2222222222222222222222222222222222222222 ;;
  'rev-parse --verify 1111111111111111111111111111111111111111^{commit}') echo 1111111111111111111111111111111111111111 ;;
  'rev-parse --verify '*'^{tree}') echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
  'rev-parse --path-format=absolute --git-common-dir') echo "$HOME" ;;
  'ls-tree '*" -- package.json") echo '100644 blob' ;;
  'cat-file blob 1111111111111111111111111111111111111111:package.json') if [ -f "$HOME/old" ]; then cat "$HOME/old"; else cat "$HOME/repo/package.json"; fi ;;
  'cat-file blob '*:package.json) cat "$HOME/repo/package.json" ;;
  'ls-tree 1111111111111111111111111111111111111111 -- .npmrc') if [ -f "$HOME/unreadable" ]; then exit 1; fi ;;
  'ls-tree '*" -- .npmrc"|'for-each-ref '*refs/replace/) ;;
  *) exit 1 ;;
esac`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("uses Skill detect and explicit managed apply to replace only C1 approval, keeping historical runs pinned", () => {
  const cli = [process.execPath, "--import", path.resolve("node_modules/tsx/dist/loader.mjs"), path.resolve("src/cli.ts")];
  const skill = (op: string, commit?: string) => {
    const args = [path.resolve("skills/lyceum/scripts/setup.mjs"), op, "--home", home, "--dir", repo, "--project", "demo"];
    if (op === "apply") args.push("--accept-runtime-access");
    if (commit) args.push("--approve-local-commit", commit);
    const r = spawnSync(process.execPath, args, { cwd: repo, encoding: "utf8",
      env: { HOME: root, PATH: process.env.PATH, LYCEUM_CLI_JSON: JSON.stringify(cli), AGENT_LYCEUM_CONFIG_HOME: path.join(root, "config") } });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    return JSON.parse(r.stdout).data;
  };
  const first = skill("apply", c1);
  const before = JSON.parse(read(first.config));
  const receipt = fs.statSync(path.join(home, "access.json"));
  head(c2);
  const preview = skill("detect");
  expect(preview.commit).toBe(c2);
  expect(preview.error.code).toBe("consent_required");
  expect(preview.committedCommands[0].lifecycle).toEqual({ pretest: "echo pre", test: "echo test" });
  const approved = skill("detect", c2);
  expect(approved.error.code).toBe("consent_required");
  expect(approved.previousApproval).toEqual(first.approval);
  expect(JSON.parse(read(first.config))).toEqual(before);
  const result = skill("apply", c2);
  expect(result).toMatchObject({ updated: true, config: first.config, approval: { commit: c2 } });
  expect(JSON.parse(read(first.config))).toEqual({ ...before, approval: approved.approval });
  expect(fs.statSync(path.join(home, "access.json")).ino).toBe(receipt.ino);
  const project = resolveProject(home, "demo");
  expect(project.verify?.commands[0]).toMatchObject({ timeout_sec: 0, approvalDigest: approved.approval.digest });
  const fetch = vi.fn();
  expect(planWorkspace(project, undefined, { fetch })).toMatchObject({ baseSha: c2, leadWorktree: true });
  expect(fetch).not.toHaveBeenCalled();
  const old = newRunState({ project: "demo", run_id: "old", workspace_mode: "worktree", lead_workspace: true, base_sha: c1, base_ref: c1 });
  expect(planWorkspace(project, { ...old, local_approval: first.approval.digest })).toMatchObject({ baseSha: c1 });
}, 45000);

async function pending() {
  const initial = planSimplePreset(await detect(), { ...options, approveLocalCommit: c1 });
  const saved = applySimplePreset(initial);
  const retry = planSimplePreset(await detect(), { ...options, approveLocalCommit: c1 });
  head(c2);
  const d = await detect();
  const plan = planSimplePreset(d, { ...options, approveLocalCommit: c2 });
  expect(plan.error).toBeUndefined();
  return { ...saved, d, plan, retry };
}

it("refuses implicit, partial or stale consent and changed roles, registration identity, commands or hooks", async () => {
  const { config, d, retry } = await pending();
  const original = read(config);
  expect(() => applySimplePreset(retry)).toThrow(/approval/);
  const approved = { ...options, approveLocalCommit: c2 };
  for (const change of [{ approveLocalCommit: undefined }, { approveLocalCommit: c1 }, { approveLocalCommit: c2.slice(0, 9) },
    { managed: false }, { acceptRuntimeAccess: false }, { name: "other" }, { reviewer: "none" as const }, { developer: "claude-code" as const }]) {
    expect(planSimplePreset(d, { ...approved, ...change }).error).toBeDefined();
  }
  expect(read(config)).toBe(original);
  const record = JSON.parse(original);
  for (const change of [{ commands: [] }, { commands: [{ name: "test", run: "other" }] }, { extra: true },
    { approval: { ...record.approval, commonDir: repo } }, { approval: { ...record.approval, digest: "0".repeat(64) } }]) {
    fs.writeFileSync(config, JSON.stringify({ ...record, ...change }));
    expect(planSimplePreset(d, approved).error?.code).toBe("ambiguous_project");
  }
  fs.writeFileSync(config, original);
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { pretest: "changed", test: "echo test" } }));
  expect(planSimplePreset(await detect(), approved).error?.code).toBe("ambiguous_project");
});

it("rechecks under exclusive lock and leaves the old receipt intact on conflict, drift or rename failure", async () => {
  const { root: project, config, plan } = await pending();
  const original = read(config);
  const busy = acquireProjectLock(project, "active", { checkout: false });
  try { expect(() => applySimplePreset(plan)).toThrow(/active/); }
  finally { busy.release(); }
  head(c1);
  expect(() => applySimplePreset(plan)).toThrow(/approval/);
  head(c2);
  const rename = fs.renameSync;
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === config) throw new Error("rename failed");
    rename(from, to);
  });
  try { expect(() => applySimplePreset(plan)).toThrow("rename failed"); }
  finally { spy.mockRestore(); }
  expect(read(config)).toBe(original);
  expect(fs.readdirSync(project).some(f => f.startsWith(".registration-"))).toBe(false);
  expect(listRunLocks(project)).toEqual([]);
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(original), reviewer: null }));
  expect(() => applySimplePreset(plan)).toThrow(/Registration changed/);
  fs.writeFileSync(config, original);
  fs.linkSync(config, path.join(root, "linked"));
  expect(() => applySimplePreset(plan)).toThrow(/Registration changed/);
  expect(read(config)).toBe(original);
});

it("refuses a stale update after another writer wins and keeps an exact C2 retry read-only", async () => {
  const { config, plan } = await pending();
  applySimplePreset(plan);
  const after = fs.statSync(config);
  expect(after.mode & 0o777).toBe(0o600);
  expect(() => applySimplePreset(plan)).toThrow(/Registration changed/);
  const retry = planSimplePreset(await detect(), { ...options, approveLocalCommit: c2 });
  expect(applySimplePreset(retry)).toMatchObject({ reused: true });
  expect(fs.statSync(config).ino).toBe(after.ino);
});

it("rejects unsafe lock state and revoked runtime access without changing registration or trust", async () => {
  customProject("gpt-custom");
  const { root: project, config, plan } = await pending();
  const original = read(config);
  const locks = path.join(project, "locks");
  fs.symlinkSync(repo, locks);
  expect(() => applySimplePreset(plan)).toThrow(/symlink/);
  fs.unlinkSync(locks);
  fs.mkdirSync(locks);
  const broken = path.join(locks, "broken.json");
  fs.writeFileSync(broken, "{");
  expect(() => applySimplePreset(plan)).toThrow(/Unsafe/);
  fs.unlinkSync(broken);
  const receipt = path.join(home, "access.json");
  fs.renameSync(receipt, receipt + ".old");
  expect(() => applySimplePreset(plan)).toThrow(/Access changed/);
  expect(fs.existsSync(receipt)).toBe(false);
  expect(read(config)).toBe(original);
});

const manifest = (scripts: object) => fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts }));
const runs = (commands: { run: string }[] | undefined) => commands?.map(c => c.run);

// C1 keeps its own committed manifest while C2 and the checkout move on.
async function changed(before: object, after: object) {
  manifest(before);
  const saved = applySimplePreset(planSimplePreset(await detect(), { ...options, approveLocalCommit: c1 }));
  fs.copyFileSync(path.join(repo, "package.json"), path.join(root, "old"));
  head(c2);
  manifest(after);
  return saved;
}

// A receipt written by a release that did not know type-check yet.
async function legacy() {
  const lifecycle = { pretest: "echo pre", test: "echo test" };
  manifest({ "pretype-check": "echo first", "type-check": "tsc -b", ...lifecycle });
  const saved = applySimplePreset(planSimplePreset(await detect(), { ...options, approveLocalCommit: c1 }));
  const record = JSON.parse(read(saved.config));
  const { digest: _, ...identity } = record.approval;
  const commands = [{ name: "test", run: "npm test", scope: repo, source: "package.json#scripts.test", lifecycle }];
  const digest = createHash("sha256").update(JSON.stringify({ ...identity, commands })).digest("hex");
  const old = { ...record, approval: { ...identity, digest }, commands: [{ name: "test", run: "npm test" }] };
  fs.writeFileSync(saved.config, JSON.stringify(old));
  return { ...saved, old };
}

it("shows old and new commands without writing, then replaces them only after approval of the new commit", async () => {
  const { config } = await changed({ test: "echo test", lint: "eslint" }, { "type-check": "tsc -b", "posttype-check": "echo done", test: "echo test" });
  const before = read(config);
  const preview = planSimplePreset(await detect(), options);
  expect(preview.error?.code).toBe("consent_required");
  expect(preview.previousApproval?.commit).toBe(c1);
  expect(runs(preview.previousCommands)).toEqual(["npm run lint", "npm test"]);
  expect(runs(preview.committedCommands)).toEqual(["npm run type-check", "npm test"]);
  expect(preview.committedCommands![0]!.lifecycle).toEqual({ "type-check": "tsc -b", "posttype-check": "echo done" });
  expect(() => applySimplePreset(preview)).toThrow();
  const plan = planSimplePreset(await detect(), { ...options, approveLocalCommit: c2 });
  expect(plan.error).toBeUndefined();
  expect(runs(plan.previousCommands)).toEqual(["npm run lint", "npm test"]);
  expect(read(config)).toBe(before);
  expect(applySimplePreset(plan)).toMatchObject({ updated: true });
  expect(JSON.parse(read(config))).toEqual({ ...JSON.parse(before), approval: plan.approval,
    commands: [{ name: "type-check", run: "npm run type-check" }, { name: "test", run: "npm test" }] });
  expect(resolveProject(home, "demo").verify?.commands.map(c => c.run)).toEqual(["npm run type-check", "npm test"]);
});

it("renews a receipt from an older release at the same commit, keeping its runs pinned", async () => {
  const { config, old } = await legacy();
  const before = read(config);
  // The old receipt cannot start work with a command list nobody approved.
  expect(() => planWorkspace(resolveProject(home, "demo"), undefined, { fetch: vi.fn() })).toThrow(/approval/);
  const preview = planSimplePreset(await detect(), options);
  expect(preview.error?.code).toBe("consent_required");
  expect(preview.previousApproval).toEqual(old.approval);
  expect(runs(preview.previousCommands)).toEqual(["npm test"]);
  expect(runs(preview.committedCommands)).toEqual(["npm run type-check", "npm test"]);
  expect(read(config)).toBe(before);
  const plan = planSimplePreset(await detect(), { ...options, approveLocalCommit: c1 });
  expect(plan.error).toBeUndefined();
  expect(applySimplePreset(plan)).toMatchObject({ updated: true });
  expect(JSON.parse(read(config)).commands.map((c: { run: string }) => c.run)).toEqual(["npm run type-check", "npm test"]);
  const project = resolveProject(home, "demo");
  const run = newRunState({ project: "demo", run_id: "old", workspace_mode: "worktree", lead_workspace: true, base_sha: c1, base_ref: c1 });
  const historical = { ...run, local_approval: old.approval.digest };
  expect(planWorkspace(project, historical).baseSha).toBe(c1);
  expect(projectForRun(project, historical).verify?.commands.map(c => c.run)).toEqual(["npm test"]);
  expect(project.verify?.commands.map(c => c.run)).toEqual(["npm run type-check", "npm test"]);
  const retry = planSimplePreset(await detect(), { ...options, approveLocalCommit: c1 });
  expect(applySimplePreset(retry)).toMatchObject({ reused: true });
});

it.each(["same commit", "new commit"])("refuses changed commands at the %s when the old receipt does not verify", async kind => {
  const same = kind === "same commit";
  const { config } = same ? await legacy() : await changed({ test: "echo test" }, { lint: "eslint", test: "echo test" });
  const approved = { ...options, approveLocalCommit: same ? c1 : c2 };
  const original = read(config);
  const record = JSON.parse(original);
  const d = await detect();
  const plan = planSimplePreset(d, approved);
  expect(plan.error).toBeUndefined();
  const approval = (change: object) => ({ approval: { ...record.approval, ...change } });
  for (const change of [approval({ digest: "0".repeat(64) }), approval({ commit: "3".repeat(40) }), approval({ tree: "b".repeat(40) }),
    approval({ commonDir: repo }), approval({ dir: root }), approval({ project: "other" }), { dir: root }, { reviewer: null },
    { commands: [] }, { commands: plan.commands.map(({ name, run }) => ({ name, run })) },
    { commands: [{ name: "test", run: "other" }] }, { extra: true }]) {
    fs.writeFileSync(config, JSON.stringify({ ...record, ...change }));
    expect(planSimplePreset(d, approved).error, JSON.stringify(change)).toBeDefined();
    expect(() => applySimplePreset(plan)).toThrow();
    expect(JSON.parse(read(config))).toEqual({ ...record, ...change });
  }
  // A preview never presents a receipt that does not verify as the previous approval.
  fs.writeFileSync(config, JSON.stringify({ ...record, ...approval({ digest: "0".repeat(64) }) }));
  const tampered = planSimplePreset(d, options);
  expect(tampered.error).toBeDefined();
  expect(tampered.previousApproval).toBeUndefined();
  expect(tampered.previousCommands).toBeUndefined();
  fs.writeFileSync(config, original);
  for (const change of [{ developer: "claude-code" as const }, { reviewer: "none" as const }, { name: "other" }]) {
    expect(planSimplePreset(d, { ...approved, ...change }).error).toBeDefined();
  }
  const busy = acquireProjectLock(path.dirname(config), "active", { checkout: false });
  try { expect(() => applySimplePreset(plan)).toThrow(/active/); }
  finally { busy.release(); }
  expect(read(config)).toBe(original);
});

it("reuses unchanged verification at new Run planning and records its source", async () => {
  const { config } = await pending();
  expect(planWorkspace(resolveProject(home, "demo"))).toMatchObject({ baseSha: c2 });
  expect(JSON.parse(read(config))).toMatchObject({ approval: { commit: c2 }, reuse: { sourceCommit: c1 } });
});

it.each([{ pretest: "first" }, { posttest: "last" }, { "type-check": "tsc" }, { test: "different" }])("prompts for changed verification %j", async change => {
  customProject("gpt-custom");
  const { config } = await changed({ test: "test" }, { test: "test", ...change });
  const before = read(config);
  expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow(/approval required.*Previous:.*New:/);
  const preview = planSimplePreset(await detect(), options);
  expect(preview.error?.code).toBe("consent_required");
  expect(preview.previousCommands).not.toEqual(preview.committedCommands);
  expect(read(config)).toBe(before);
});

it("allows dispatcher tuning but names protected project settings on both update paths", async () => {
  const { config, plan, d } = await pending();
  const file = resolveProject(home, "demo").paths.config;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = read(config);
  for (const [field, value] of Object.entries({ agents: "{developer: {runtime: claude-code}}", reviewers: "{}",
    solo: "{pipeline: {enabled: false}}", verify: "{commands: []}", screenshots: "true", dispatcher: "{fallback: [{runtime: codex}]}" })) {
    fs.writeFileSync(file, field + ": " + value);
    expect(planSimplePreset(d, { ...options, approveLocalCommit: c2 }).error?.message).toContain(field);
    expect(() => applySimplePreset(plan)).toThrow(field);
    expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow(field);
    expect(read(config)).toBe(original);
  }
  fs.writeFileSync(file, "dispatcher:\n  wake_timeout_sec: 0\n  max_instances: 2\n");
  expect(applySimplePreset(plan).updated).toBe(true);
  head(c1);
  expect(planWorkspace(resolveProject(home, "demo")).baseSha).toBe(c1);
  expect(resolveProject(home, "demo").dispatcher).toMatchObject({ wake_timeout_sec: 0, max_instances: 2 });
});

it("serializes concurrent new plans and rejects a stale writer after atomic replacement", async () => {
  const { config, root: project } = await pending();
  const original = read(config);
  const stale = resolveProject(home, "demo");
  const rename = fs.renameSync;
  let contested = false;
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === config && !contested) {
      contested = true;
      expect(read(config)).toBe(original);
      expect(() => planWorkspace(stale)).toThrow(/active|holds|itself/);
    }
    rename(from, to);
  });
  try { expect(planWorkspace(resolveProject(home, "demo")).baseSha).toBe(c2); }
  finally { spy.mockRestore(); }
  expect(contested).toBe(true);
  const winner = read(config);
  expect(() => planWorkspace(stale)).toThrow(/approval/);
  expect(planWorkspace(resolveProject(home, "demo")).baseSha).toBe(c2);
  expect(read(config)).toBe(winner);
  expect(listRunLocks(project)).toEqual([]);
  expect(fs.readdirSync(project).some(f => f.startsWith(".registration-"))).toBe(false);
});

it("never treats an unreadable source .npmrc as absent", async () => {
  customProject("gpt-custom");
  const { config } = await pending();
  const original = read(config);
  fs.writeFileSync(path.join(root, "unreadable"), "");
  expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow(/approval required/);
  expect(read(config)).toBe(original);
});

it.each([{ "type-check": "extra" }, { pretest: 42 }])("refuses a shadowed type-check addition or malformed hook %j", async change => {
  const scripts = { typecheck: "tsc", test: "test" };
  const { config } = await changed(scripts, { ...scripts, ...change });
  const original = read(config);
  expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow(/approval required/);
  expect(read(config)).toBe(original);
});

function customProject(model: string) {
  const file = projectPaths(home, "demo").config;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const role = (id: string, runtime: string) => ({ runtime, agent_md: path.resolve("defaults", id, "AGENT.md"), can_edit_agent_md: false });
  fs.writeFileSync(file, JSON.stringify({ agents: {
    developer: { ...role("developer", "codex"), resume: true, can_message: ["coordinator"], model },
    coordinator: { ...role("coordinator", "codex"), resume: true, can_message: "all" },
    inspector: { ...role("inspector", "claude-code"), can_message: ["coordinator"] },
  }, reviewers: { reviewer: role("reviewer", "claude-code") },
    solo: { default_agent: "developer", pipeline: { enabled: true, reviewer: "reviewer" } } }));
}

it("plans C2 without additional approval for the same registered developer model", async () => {
  customProject("gpt-custom");
  const { config } = applySimplePreset(planSimplePreset(await detect(), { ...options, approveLocalCommit: c1 }));
  const before = resolveProject(home, "demo");
  head(c2);
  expect(planWorkspace(resolveProject(home, "demo")).baseSha).toBe(c2);
  expect(JSON.parse(read(config))).toMatchObject({ approval: { commit: c2 }, reuse: { sourceCommit: c1 },
    models: { developer: "gpt-custom" } });
  const after = resolveProject(home, "demo");
  expect(after.agents.developer!.model).toBe("gpt-custom");
  expect(after.pipeline).toEqual(before.pipeline);
});

it("preserves approved models over code commits and removal but stops for a committed .npmrc change", async () => {
  fs.renameSync(path.join(root, "git"), path.join(root, "unused-git"));
  initGitRepo(repo, { "package.json": read(path.join(repo, "package.json")), "index.js": "1" });
  const sha = () => git(repo, "rev-parse", "HEAD");
  customProject("gpt-custom");
  const file = projectPaths(home, "demo").config;
  const settings = JSON.parse(read(file));
  settings.agents.coordinator.model = "gpt-other";
  settings.agents.inspector.model = "sonnet";
  settings.reviewers.reviewer.model = "opus";
  fs.writeFileSync(file, JSON.stringify(settings));
  const { config } = applySimplePreset(planSimplePreset(await detect(), { ...options, approveLocalCommit: sha() }));
  const models = { developer: "gpt-custom", coordinator: "gpt-other", inspector: "sonnet", reviewer: "opus" };
  for (const change of ["2", "3", "4"]) {
    const sourceCommit = sha();
    fs.writeFileSync(path.join(repo, "index.js"), change);
    git(repo, "commit", "-am", change);
    if (change === "4") {
      delete settings.agents.developer.model;
      fs.writeFileSync(file, JSON.stringify(settings));
    }
    expect(planWorkspace(resolveProject(home, "demo")).baseSha).toBe(sha());
    expect(JSON.parse(read(config))).toMatchObject({ models, approval: { commit: sha() }, reuse: { sourceCommit } });
  }
  const before = read(config);
  fs.writeFileSync(path.join(repo, ".npmrc"), "audit=false\n");
  git(repo, "add", ".npmrc");
  git(repo, "commit", "-m", "npm config");
  expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow(/approval required.*npmrc.*Previous:.*New:/);
  expect(read(config)).toBe(before);
}, 60000);

it.each([undefined, "gpt-old"])("renews model snapshot %s only with explicit consent and rechecks it before replacement", async old => {
  if (old) customProject(old);
  const { config } = applySimplePreset(planSimplePreset(await detect(), { ...options, approveLocalCommit: c1 }));
  const before = read(config);
  if (!old) expect(JSON.parse(before)).not.toHaveProperty("models");
  head(c2);
  customProject("gpt-new");
  expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow("agents.developer.model");
  const d = await detect();
  expect(planSimplePreset(d, options)).toMatchObject({ error: { code: "consent_required" },
    previousModels: old ? { developer: old } : {}, models: { developer: "gpt-new" } });
  const approved = { ...options, approveLocalCommit: c2 };
  const plan = planSimplePreset(d, approved);
  customProject("gpt-changed");
  expect(() => applySimplePreset(plan)).toThrow("models changed");
  customProject("gpt-new");
  const close = fs.closeSync;
  const spy = vi.spyOn(fs, "closeSync").mockImplementation(fd => {
    close(fd);
    if (fs.readdirSync(path.dirname(config)).some(f => f.startsWith(".registration-"))) {
      spy.mockRestore();
      customProject("gpt-changed");
    }
  });
  try { expect(() => applySimplePreset(plan)).toThrow("models changed"); }
  finally { spy.mockRestore(); }
  expect(read(config)).toBe(before);
  customProject("gpt-new");
  expect(applySimplePreset(plan).updated).toBe(true);
  expect(JSON.parse(read(config)).models).toEqual({ developer: "gpt-new" });
  expect(applySimplePreset(planSimplePreset(d, approved)).reused).toBe(true);
  const historical = newRunState({ project: "demo", run_id: "old", workspace_mode: "worktree", lead_workspace: true, base_sha: c1, base_ref: c1 });
  expect(planWorkspace(resolveProject(home, "demo"), { ...historical, local_approval: JSON.parse(before).approval.digest }).baseSha).toBe(c1);
  head(c1);
  expect(planWorkspace(resolveProject(home, "demo")).baseSha).toBe(c1);
  expect(JSON.parse(read(config)).reuse.sourceCommit).toBe(c2);
});

it("keeps all other managed fields protected even with a matching model", async () => {
  customProject("gpt-custom");
  const { config, d } = await pending();
  const before = read(config);
  const file = projectPaths(home, "demo").config;
  const original = read(file);
  const changes = {
    "agents.developer.runtime": "claude-code", "agents.developer.provider": "other",
    "agents.developer.effort": "medium", "agents.developer.agent_md": undefined,
    "agents.developer.sandbox": { write: ["/tmp/extra"] }, "agents.developer.allow_web": "search",
    "agents.developer.allow_mcp": ["mcp__test__tool"], "agents.developer.fallback": [{ model: "gpt-other" }],
    "agents.extra": { model: "gpt-custom" }, "agents.developer.unknown": true,
    "reviewers.reviewer.runtime": "codex", "solo.pipeline.enabled": false, "model_tiers": { codex: ["gpt-custom"] },
  };
  for (const [field, value] of Object.entries(changes)) {
    const settings = JSON.parse(original);
    const keys = field.split(".");
    const key = keys.pop()!;
    keys.reduce((parent, name) => parent[name], settings)[key] = value;
    fs.writeFileSync(file, JSON.stringify(settings));
    for (const approveLocalCommit of [undefined, c2]) {
      const error = planSimplePreset(d, { ...options, approveLocalCommit }).error;
      expect(error?.code, field).toBe("ambiguous_project");
      expect(error?.message, field).toContain(field.split(".").at(-1));
    }
    expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow(field.split(".").at(-1)!);
    expect(read(config)).toBe(before);
  }
});

it("names reviewer model drift and renews only the snapshot at the same SHA", async () => {
  customProject("gpt-custom");
  const file = projectPaths(home, "demo").config;
  const settings = JSON.parse(read(file));
  settings.reviewers.reviewer.model = "opus";
  fs.writeFileSync(file, JSON.stringify(settings));
  const approved = { ...options, approveLocalCommit: c1 };
  const { config } = applySimplePreset(planSimplePreset(await detect(), approved));
  const before = JSON.parse(read(config));
  settings.reviewers.reviewer.model = "sonnet";
  fs.writeFileSync(file, JSON.stringify(settings));
  head(c2);
  expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow("reviewers.reviewer.model");
  expect(JSON.parse(read(config))).toEqual(before);
  head(c1);
  const d = await detect();
  expect(planSimplePreset(d, options)).toMatchObject({ error: { code: "consent_required" },
    previousModels: { reviewer: "opus" }, models: { reviewer: "sonnet" } });
  expect(applySimplePreset(planSimplePreset(d, approved)).updated).toBe(true);
  expect(JSON.parse(read(config))).toEqual({ ...before, models: { ...before.models, reviewer: "sonnet" } });
});
