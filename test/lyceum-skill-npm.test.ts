import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let home: string;
const source = path.resolve("skills/lyceum");
const target = (host = "codex") => path.join(home, host === "codex" ? ".agents" : ".claude", "skills/lyceum");
const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "cli.ts", "skill", ...args], {
  encoding: "utf8", env: { HOME: home, PATH: home },
});
beforeEach(() => { home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "managed-skill-"))); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it("detects none, one and both without executing a Host, then updates installed targets only", () => {
  expect(cli("install").stderr).toContain("--host codex");
  fs.writeFileSync(home + "/claude", "#!/bin/sh\nexit 1", { mode: 0o700 });
  expect(cli("install").status).toBe(0);
  expect(fs.existsSync(target())).toBe(false);
  fs.writeFileSync(home + "/codex", "#!/bin/sh\nexit 1", { mode: 0o700 });
  const both = cli("install");
  expect(both.stdout).toContain("codex:");
  expect(both.stdout).toContain("claude:");
  const file = target() + "/VERSION";
  const stat = fs.statSync(file);
  expect(cli("update").stdout.match(/unchanged/g)).toHaveLength(2);
  expect(fs.statSync(file).ino).toBe(stat.ino);
  fs.appendFileSync(file, "edited");
  expect(cli("update", "--host", "codex").status).toBe(1);
  expect(fs.readFileSync(file, "utf8")).toContain("edited");
  expect(cli("update", "--host", "claude").status).toBe(0);
}, 30000);

it("reports missing or foreign targets and never replaces foreign content", () => {
  expect(cli("update", "--host", "claude").stderr).toContain("skill install");
  fs.mkdirSync(target(), { recursive: true });
  fs.writeFileSync(target() + "/VERSION", "mine");
  expect(cli("install", "--host", "codex").status).toBe(1);
  expect(fs.readFileSync(target() + "/VERSION", "utf8")).toBe("mine");
});

it("accepts newer stable versions only and leaves local edits intact", () => {
  const pkg = home + "/package";
  fs.cpSync(source, pkg, { recursive: true });
  const step = (version: string, op = "update") => {
    fs.writeFileSync(pkg + "/VERSION", version);
    const r = spawnSync(process.execPath, [pkg + "/scripts/install.mjs", op, "--host", "codex", "--managed"], {
      encoding: "utf8", env: { HOME: home, PATH: home },
    });
    return JSON.parse(r.stdout);
  };
  expect(step("1.0.0-rc.1", "install").ok).toBe(true);
  for (const v of ["1.1.0-beta", "2.0.0", "0.9.9"]) expect(step(v).error.code).toBe("incompatible_version");
  expect(step("1.0.0").data.changed).toBe(true);
  expect(step("1.1.0").data.from_version).toBe("1.0.0");
  expect(step("1.0.9").ok).toBe(false);
  fs.appendFileSync(target() + "/SKILL.md", "keep");
  expect(step("1.2.0").error.code).toBe("modified_files");
  expect(fs.readFileSync(target() + "/VERSION", "utf8")).toBe("1.1.0");
});
