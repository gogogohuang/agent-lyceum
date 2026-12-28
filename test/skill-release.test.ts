import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";

const gate = resolve("scripts/skill-release.mjs");
const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Synthetic Git loose objects and refs. No Git commands during setup, no remotes.
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "skill release "));
  scratch.push(home);
  const cwd = join(home, "repo");
  const skill = join(cwd, "skills/lyceum");
  cpSync("skills/lyceum", skill, { recursive: true });
  const put = (path: string, bytes: string | Buffer) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  };
  const set = (version: string) => put("skills/lyceum/VERSION", version);
  const pkg = (version: string) => put("package.json", JSON.stringify({ name: "agent-lyceum", version }));
  function object(type: string, bytes: Buffer) {
    const raw = Buffer.concat([Buffer.from(type + " " + bytes.length + "\0"), bytes]);
    const id = createHash("sha1").update(raw).digest("hex");
    put(".git/objects/" + id.slice(0, 2) + "/" + id.slice(2), deflateSync(raw));
    return id;
  }
  function tree(dir: string): string {
    const entries = readdirSync(dir, { withFileTypes: true }).filter(e => e.name !== ".git");
    return object("tree", Buffer.concat(entries.map(e => {
      const path = join(dir, e.name);
      const id = e.isDirectory() ? tree(path) : object("blob", readFileSync(path));
      const mode = e.isDirectory() ? "40000" : statSync(path).mode & 0o100 ? "100755" : "100644";
      return Buffer.concat([Buffer.from(mode + " " + e.name + "\0"), Buffer.from(id, "hex")]);
    })));
  }
  function snapshot(parent?: string) {
    const author = "Test <test@example.org> 1700000000 +0000";
    return object("commit", Buffer.from("tree " + tree(cwd) + "\n" + (parent ? "parent " + parent + "\n" : "") +
      "author " + author + "\ncommitter " + author + "\n\ntest\n"));
  }
  const ref = (name: string, id = snapshot()) => put(".git/refs/tags/" + name, id + "\n");
  pkg("0.84.0");
  set("1.0.0\n");
  const head = snapshot();
  put(".git/HEAD", "ref: refs/heads/main\n");
  put(".git/refs/heads/main", head + "\n");
  // Avoid the Apple developer-tools shim writing xcrun caches on each invocation.
  const env = { HOME: home, TMPDIR: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "" };
  if (process.platform === "darwin") {
    const git = execFileSync("xcrun", ["--find", "git"], { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
    env.PATH = dirname(git) + ":" + env.PATH;
  }
  function run(...args: string[]) {
    const r = spawnSync(process.execPath, [gate, ...args], {
      cwd, encoding: "utf8", timeout: 5000,
      env,
    });
    expect(r.error).toBeUndefined();
    expect(r.stderr).not.toContain("MODULE_NOT_FOUND");
    return r;
  }
  function pass(...args: string[]) {
    const r = run(...args);
    expect(r.status, r.stderr).toBe(0);
  }
  function block(pattern: RegExp, ...args: string[]) {
    const r = run(...args);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(pattern);
  }
  return { cwd, skill, head, pkg, put, set, snapshot, ref, pass, block };
}

const publish = ["--version", "0.85.0"];
const dry = "--dry-run";

it("admits a complete untagged history and first introduction after a Core-only tag", () => {
  const f = fixture();
  f.pass(...publish);
  rmSync(f.skill, { recursive: true });
  f.ref("v0.84.0");
  cpSync("skills/lyceum", f.skill, { recursive: true });
  f.set("1.0.0-rc.1");
  f.pass(dry);
  f.pass(...publish, dry);
  f.pass("--version", "0.85.0-rc.1");
  f.block(/prerelease/i, ...publish);
});

it("allows Core-only edits and checks nested binary changes, additions and deletions independently of VERSION", () => {
  const f = fixture();
  const file = "skills/lyceum/assets/nested/a b";
  f.put(file, Buffer.from([255]));
  f.ref("v0.84.0");
  f.put("core.ts", "edit");
  f.pass(...publish);
  f.pass(dry);
  f.put(file, Buffer.from([254]));
  f.block(/changed/i, ...publish);
  f.block(/changed/i, dry);
  f.put(file, Buffer.from([255]));
  f.put(file + "2", "new");
  f.block(/changed/i, ...publish);
  rmSync(join(f.skill, "assets/nested"), { recursive: true });
  f.block(/changed/i, ...publish);
  f.set("1.0.0+build.2");
  f.block(/changed/i, ...publish);
  f.set("1.0.1");
  f.pass(...publish);
});

it("orders both prereleases numerically and ignores unrelated tags", () => {
  const f = fixture();
  f.set("1.1.0-rc.10");
  f.ref("v0.85.0-rc.10");
  f.set("1.1.0-rc.2");
  f.ref("v0.85.0-rc.2");
  f.ref("ctx-v99.0.0");
  f.ref("v80.0.0-01");
  f.block(/VERSION/, "--version", "0.85.0-rc.11");
  f.set("1.1.0-rc.11");
  f.block(/npm/i, "--version", "0.85.0-rc.9", dry);
  f.pass("--version", "0.85.0-rc.11");
  f.set("1.1.0");
  f.pass(...publish);
});

it("blocks missing required files even on initial release", () => {
  const f = fixture();
  for (const path of ["SKILL.md", "scripts/auto-update.mjs", "scripts/issue.mjs", "references/query.md", "scripts/launch.mjs", "references/status.md", "assets/task-template.md", "VERSION"]) {
    rmSync(join(f.skill, path));
    f.block(new RegExp(path), dry);
    cpSync(join("skills/lyceum", path), join(f.skill, path));
  }
});

it("blocks malformed or incompatible Skill versions and downgrades", () => {
  const f = fixture();
  f.set("1.1.0");
  f.ref("v0.84.0");
  for (const v of ["", " ", "1.2", "1.02.0", "1.2.0-01", "1.2.0+abc.", "1.2.0\nx", "2.0.0", "1.0.9"]) {
    f.set(v);
    f.block(/VERSION/, dry);
  }
});

it.each([undefined, "bad", "2.0.0"])("distinguishes broken prior Skill VERSION %s from first introduction", version => {
  const f = fixture();
  if (version) f.set(version);
  else rmSync(join(f.skill, "VERSION"));
  f.ref("v0.84.0");
  f.set("1.2.0");
  f.block(/VERSION/, ...publish);
});

it("rejects shallow history, unreadable release objects and missing repository", () => {
  const f = fixture();
  f.put(".git/shallow", f.head + "\n");
  f.block(/shallow/i, dry);
  rmSync(join(f.cwd, ".git/shallow"));
  f.ref("v0.84.0", "a".repeat(40));
  f.block(/git/i, dry);
  rmSync(join(f.cwd, ".git"), { recursive: true });
  f.block(/git/i, dry);
});

it("rejects invalid argv and invalid or non-increasing npm versions even in explicit dry runs", () => {
  const f = fixture();
  f.ref("v0.84.0");
  for (const args of [[], ["--version"], [dry, dry], [...publish, ...publish], [dry, "--latest"], ["--version", "0.85.x"]]) {
    f.block(/version|usage/i, ...args);
  }
  for (const v of ["0.83.0", "0.84.0", "0.84.0+meta"]) f.block(/npm/i, "--version", v, dry);
  f.block(/npm/i, "--version", "0.84.0");
  f.pkg("invalid");
  f.block(/version/i, dry);
});

it("only retries the matching release child of the verified commit", () => {
  const f = fixture();
  f.ref("v0.84.0");
  f.put("package.json", JSON.stringify({ name: "agent-lyceum", version: "0.85.0", extra: true }));
  f.ref("v0.85.0", f.snapshot(f.head));
  f.pkg("0.84.0");
  f.block(/npm/i, ...publish);
  f.pkg("0.85.0");
  f.ref("v0.85.0", f.snapshot(f.head));
  f.pkg("0.84.0");
  f.pass(...publish);
  f.block(/npm/i, ...publish, dry);
  f.put("skills/lyceum/SKILL.md", "changed");
  f.block(/retry|changed/i, ...publish);
  f.ref("v0.85.0", f.head);
  f.block(/npm/i, ...publish);
});

it("allows the 0.1 Preview line independently of the npm version and prevents downgrades", () => {
  const f = fixture();
  f.set("0.1.0");
  f.pass(...publish);
  f.ref("v0.84.0");
  f.put("skills/lyceum/SKILL.md", "updated");
  f.block(/changed/i, ...publish);
  f.set("0.1.1");
  f.pass(...publish);
  f.set("0.2.0");
  f.block(/VERSION/, ...publish);
  f.set("1.0.0");
  f.ref("v0.85.0");
  f.set("0.1.1");
  f.block(/decreased/, "--version", "0.86.0");
});
