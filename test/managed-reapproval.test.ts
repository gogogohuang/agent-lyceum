import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveProject } from "../src/config.js";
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
  'rev-parse --verify 1111111111111111111111111111111111111111^{commit}') echo 1111111111111111111111111111111111111111 ;;
  'rev-parse --verify '*'^{tree}') echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
  'rev-parse --path-format=absolute --git-common-dir') echo "$HOME" ;;
  'ls-tree '*" -- package.json") echo '100644 blob' ;;
  'cat-file blob '*:package.json) cat "$HOME/repo/package.json" ;;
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
  expect(() => planWorkspace(project, { ...old, local_approval: first.approval.digest })).toThrow(/approval/);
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
