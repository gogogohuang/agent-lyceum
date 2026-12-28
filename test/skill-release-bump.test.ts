import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(version: string, extra: string[] = []) {
  const cwd = mkdtempSync(join(tmpdir(), "release bump "));
  roots.push(cwd);
  mkdirSync(join(cwd, "scripts"));
  for (const file of ["release.sh", "next-version.sh", "skill-release.mjs"]) {
    cpSync("scripts/" + file, join(cwd, "scripts", file));
  }
  cpSync("skills/lyceum", join(cwd, "skills/lyceum"), { recursive: true });
  writeFileSync(join(cwd, "skills/lyceum/VERSION"), "1.0.0-rc.1\n");
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "agent-lyceum", version }));
  function stub(name: string, body: string) {
    writeFileSync(join(cwd, name), '#!/bin/bash\necho "' + name + ' $*" >> calls\n' + body, { mode: 0o700 });
  }
  stub("git", `case "$1 $2" in
    "rev-parse --show-toplevel") pwd ;;
    "rev-parse --is-shallow-repository") echo false ;;
    "rev-parse --verify") echo verified ;;
    "tag --list") echo "$TAGS" ;;
    "for-each-ref "*) echo "$TAGS" | grep '^v' ;;
    "ls-tree "*|"ls-remote "*|"fetch "*) : ;;
    "log "*) echo verified ;;
    *) exit 98 ;;
  esac`);
  stub("npm", "exit 99");
  stub("sleep", "exit 0");
  stub("gh", `case "$1 $2" in
    "run list") if [[ -f dispatched ]]; then echo 12; else echo 11; fi ;;
    "workflow run") touch dispatched ;;
    "run watch") exit 7 ;;
    *) exit 98 ;;
  esac`);
  const env = {
    HOME: cwd, TMPDIR: cwd, PATH: cwd + ":" + process.env.PATH,
    TAGS: ["ctx-v9.0.0", "v" + version, "v0.84.0", ...extra].join("\n"),
  };
  function run(...args: string[]) {
    const r = spawnSync(args[0]!.endsWith(".sh") ? "bash" : process.execPath, args, {
      cwd, env, input: "", timeout: 5000, encoding: "utf8",
    });
    expect(r.error).toBeUndefined();
    return r;
  }
  return {
    next(bump: string) {
      const r = run("scripts/next-version.sh", bump);
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    },
    dry: (...args: string[]) => run("scripts/release.sh", ...args, "--dry-run"),
    gate: (candidate: string, dry: boolean) =>
      run("scripts/skill-release.mjs", "--version", candidate, ...(dry ? ["--dry-run"] : [])),
    calls: () => readFileSync(join(cwd, "calls"), "utf8"),
  };
}

it("promotes patch from the RC and passes the real gate", () => {
  const f = fixture("0.85.0-rc.1");
  const patch = f.next("patch");
  const gate = f.gate(patch, true);
  expect([patch, gate.status, gate.stderr]).toEqual(["0.85.0", 0, ""]);
  const stable = f.gate(patch, false);
  expect(stable.status).toBe(1);
  expect(stable.stderr).toMatch(/prerelease/);
  expect(f.dry("0.85.0-rc.2").status).toBe(0);
});

it.each([
  ["0.85.0-rc.1", "0.85.0", "0.85.0", "1.0.0"],
  ["1.0.0-beta.2", "1.0.0", "1.0.0", "1.0.0"],
  ["1.2.3-rc.1", "1.2.3", "1.3.0", "2.0.0"],
  ["1.10.0", "1.10.1", "1.11.0", "2.0.0"],
])("uses npm bump semantics for %s", (version, patch, minor, major) => {
  const f = fixture(version, ["v1.0.0-01", "v99.0.0-bad..rc", "v0.84.0-rc.2"]);
  expect(["patch", "minor", "major"].map(f.next)).toEqual([patch, minor, major]);
});

it("keeps main dry-run local and uses the gate for numeric RC ordering", () => {
  const f = fixture("0.85.0-rc.2", ["v0.85.0-rc.10"]);
  const rejected = f.dry("0.85.0-rc.9");
  expect(rejected.status).toBe(1);
  expect(rejected.stderr).toMatch(/below latest/);
  expect(f.dry("0.85.0-rc.11").status).toBe(0);
  expect(f.calls()).toContain("ls-tree -rlz refs/tags/v0.85.0-rc.10");
  expect(f.calls()).not.toMatch(/gh |npm |git (fetch|ls-remote|push)/);
});

it("dispatches ctx dry-run without stdin and propagates watch status", () => {
  const f = fixture("0.85.0-rc.1");
  const r = f.dry("--ctx", "minor");
  expect([r.status, f.calls()]).toEqual([7, expect.stringContaining(
    "gh workflow run npm-publish-ctx.yml --ref main -f version=9.1.0 -f dry_run=true",
  )]);
  expect(f.calls()).toContain("gh run watch 12 --interval 30 --exit-status");
  expect(f.calls()).not.toMatch(/for-each-ref|npm |git push/);
});
