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

it("keeps protected roots relative to the caller when auto-update changes cwd", () => {
  const scripts = path.join(target(), "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(target() + "/.lyceum-skill.json", JSON.stringify({
    schema: "lyceum-skill-install/1", name: "lyceum", host: "codex",
  }));
  fs.copyFileSync(source + "/scripts/auto-update.mjs", scripts + "/auto-update.mjs");
  fs.writeFileSync(scripts + "/cli-bootstrap.mjs", `
    export function guardOuter() {}
    export function resolveCli() {}
    export const registryInstaller = handle => handle;
  `);
  fs.symlinkSync(target(), home + "/link");
  const update = (env: Record<string, string>) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { beforeRun } from "./.agents/skills/lyceum/scripts/auto-update.mjs";
      console.log(await beforeRun({ cwd: process.cwd(), home: process.env.AGENT_LYCEUM_DATA_HOME || "data", handle: process.argv[1] }));
    `, source + "/scripts/install.mjs"], { cwd: home, encoding: "utf8", env: { HOME: home, ...env } });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const nested = ".agents/skills/lyceum/private";
  expect(update({ AGENT_LYCEUM_HOME: nested })).toContain("contains the Lyceum home");
  expect(update({ AGENT_LYCEUM_DATA_HOME: nested })).toContain("outside the data Home");
  expect(update({ AGENT_LYCEUM_CONFIG_HOME: nested })).toContain("Keep configuration");
  expect(update({ AGENT_LYCEUM_CONFIG_HOME: "~/" + nested })).toContain("Keep configuration");
  expect(update({ AGENT_LYCEUM_CONFIG_HOME: "link/../config" })).toContain("Cannot safely traverse ..");
});

it("reports the installed package origin separately from the invoking npm version on update", () => {
  const current = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
  expect(cli("install", "--host", "codex").status).toBe(0);
  const file = path.join(target(), ".lyceum-skill.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(manifest.npm_version).toBe(current);
  for (const prior of ["0.80.0", undefined]) {
    fs.writeFileSync(file, JSON.stringify({ ...manifest, npm_version: prior }));
    const before = fs.statSync(file);
    const result = cli("update", "--host", "codex");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`npm package ${prior ?? "unknown"} -> ${current}`);
    expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
  }
}, 30000);

it("preserves each package origin while installing a stable Skill update", () => {
  const root = path.join(home, "fixture");
  const pkg = path.join(root, "skills/lyceum");
  fs.cpSync(source, pkg, { recursive: true });
  const step = (npm: string, skill: string, operation: string) => {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "agent-lyceum", version: npm }));
    fs.writeFileSync(path.join(pkg, "VERSION"), skill);
    const result = spawnSync(process.execPath, [pkg + "/scripts/install.mjs", operation, "--host", "claude", "--managed"], {
      encoding: "utf8", env: { HOME: home, PATH: home },
    });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout).data;
  };
  step("0.80.0", "1.0.0-rc.1", "install");
  expect(step("0.81.0", "1.0.0", "update")).toMatchObject({ from_npm_version: "0.80.0", changed: true });
  expect(step("0.82.0", "1.0.0", "update")).toMatchObject({ from_npm_version: "0.81.0", changed: false });
  expect(JSON.parse(fs.readFileSync(target("claude") + "/.lyceum-skill.json", "utf8")).npm_version).toBe("0.81.0");
});
