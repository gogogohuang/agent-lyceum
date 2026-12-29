import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveProject } from "../src/config.js";
import { validateProject } from "../src/validate.js";

const cli = [process.execPath, "--import", path.resolve("node_modules/tsx/dist/loader.mjs"), path.resolve("src/cli.ts")];
const setup = path.resolve("skills/lyceum/scripts/setup.mjs");
const project = path.resolve("skills/lyceum/scripts/project.mjs");
let root: string, home: string, repo: string, env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "simple-cli-")));
  home = path.join(root, "home");
  repo = path.join(root, "demo");
  env = { HOME: root, PATH: root + path.delimiter + process.env.PATH, LYCEUM_CLI_JSON: JSON.stringify(cli), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  execFileSync("git", ["init", "-q", repo], { env });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "echo ok" } }));
  execFileSync("git", ["-C", repo, "add", "package.json"], { env });
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-q", "-m", "base"], { env });
  for (const bin of ["claude", "codex"]) fs.writeFileSync(path.join(root, bin), `#!/bin/sh
echo probe >> "$HOME/probes"
case "$*" in
  --version) echo v1 ;;
  *--help) echo '--sandbox --json --settings --resume --output-format' ;;
  'login status') echo 'Logged in' ;;
  'auth status --json') echo '{"loggedIn":true}' ;;
  *) exit 3 ;;
esac
`, { mode: 0o700 });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function invoke(args: string[], code = 0, skill?: string) {
  const argv = skill ? [skill, ...args, "--home", home] : [...cli.slice(1), "--home", home, ...args];
  const r = spawnSync(process.execPath, argv, { cwd: repo, env, encoding: "utf8", timeout: 15000 });
  expect(r.status, r.stderr + r.stdout).toBe(code);
  return r.stdout;
}
const snapshot = (dir: string) => fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().flatMap(f =>
  fs.statSync(path.join(dir, f)).isFile() ? [[f, fs.readFileSync(path.join(dir, f), "utf8")]] : []);

it("previews from cwd, refuses without consent, applies project add once and keeps the files", () => {
  const flags = ["--preset", "simple", "--json", "--developer", "claude-code", "--reviewer", "codex"];
  const add = ["project", "add", "demo", "--dir", repo, ...flags];
  const plan = JSON.parse(invoke(["init", "--name", "demo", ...flags, "--dry-run"]));
  expect(plan).toMatchObject({ name: "demo", repo, developer: "claude-code", reviewer: "codex", error: { code: "consent_required" } });
  expect(plan.commit).toBe(execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim());
  expect(plan.manifestMismatch).toBe(false);
  expect(plan.commands[0].lifecycle).toEqual({ test: "echo ok" });
  expect(JSON.parse(invoke(add, 1)).error.code).toBe("consent_required");
  expect(fs.existsSync(home)).toBe(false);
  const apply = [...add, "--accept-runtime-access"];
  expect(JSON.parse(invoke(apply))).toMatchObject({ config: path.join(home, "projects/demo/registration.json"), accepted: true });
  const p = resolveProject(home, "demo");
  expect(validateProject(p).ok).toBe(true);
  expect(p.defaultSoloAgent).toBe("developer");
  expect(p.pipeline.enabled).toBe(true);
  const before = snapshot(home);
  expect(JSON.parse(invoke(apply))).toMatchObject({ reused: true, accepted: true, name: "demo" });
  expect(snapshot(home)).toEqual(before);
}, 30000);

it("reports the committed scripts and blocks a changed manifest even with consent", () => {
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "echo changed" } }));
  const result = JSON.parse(invoke(["init", "--preset", "simple", "--accept-runtime-access", "--json"], 1));
  expect(result).toMatchObject({ manifestMismatch: true, error: { code: "consent_required" } });
  expect(result.committedCommands[0].lifecycle).toEqual({ test: "echo ok" });
  expect(fs.existsSync(home)).toBe(false);
});

it("applies setup with reviewer none, resolves from cwd and preserves registration on retry", () => {
  const args = ["--name", "solo", "--developer", "codex", "--reviewer", "none"];
  expect(JSON.parse(invoke(["detect", ...args], 0, setup))).toMatchObject({ ok: true, data: { reviewer: null, developer: "codex" } });
  expect(fs.existsSync(home)).toBe(false);
  const apply = ["apply", ...args, "--accept-runtime-access"];
  expect(JSON.parse(invoke(apply, 0, setup))).toMatchObject({ ok: true, op: "setup.apply", home, project: "solo", data: { accepted: true } });
  const p = resolveProject(home, "solo");
  expect(validateProject(p).ok).toBe(true);
  expect(p.pipeline.enabled).toBe(false);

  const before = snapshot(home);
  expect(JSON.parse(invoke(["resolve"], 0, project))).toMatchObject({
    ok: true, op: "project.resolve", home, project: "solo", run_id: null,
    cli: { version: JSON.parse(fs.readFileSync("package.json", "utf8")).version },
    data: { dir: repo, git_root: repo, launch: { mode: "solo", agent: "developer" } },
  });
  expect(snapshot(home)).toEqual(before);
  expect(JSON.parse(invoke(apply, 0, setup))).toMatchObject({
    ok: true, op: "setup.apply", data: { reused: true, name: "solo" },
  });
  expect(snapshot(home)).toEqual(before);
}, 60000);

for (const command of [["init"], ["project", "add", "demo"]]) {
  it.each(["--home", "env", "--dir"])(command.join(" ") + " refuses ambiguous %s before probes", source => {
    fs.mkdirSync(root + "/physical/deep", { recursive: true });
    fs.symlinkSync(root + "/physical/deep", root + "/alias");
    execFileSync("git", ["clone", "-q", repo, root + "/physical/demo"], { env });
    fs.mkdirSync(root + "/physical/trust");
    fs.writeFileSync(root + "/physical/trust/team.yaml", "isolation: required");
    const trust = source === "--dir" ? home : root + "/alias/../trust";
    const dir = source === "--dir" ? root + "/alias/../demo" : repo;
    const args = source === "env" ? [] : ["--home", trust];
    const r = spawnSync(process.execPath, [...cli.slice(1), ...args, ...command, "--dir", dir,
      "--preset", "simple", "--json", "--accept-runtime-access"], {
      cwd: repo, env: { ...env, AGENT_LYCEUM_DATA_HOME: trust }, encoding: "utf8", timeout: 15000,
    });
    expect([r.status, fs.existsSync(root + "/probes"), fs.existsSync(home), fs.existsSync(root + "/trust")]).toEqual([1,false,false,false]);
    expect(JSON.parse(r.stdout).error.code).toBe("usage");
    expect(snapshot(root + "/physical/trust")).toEqual([["team.yaml","isolation: required"]]);
  });
}

it("rejects bad options as one JSON error before writing", () => {
  for (const args of [["--preset", "bad"], ["--preset", "simple", "--developer", "other"], ["--preset", "simple", "--reviewer", "other"], ["--bad-option"], ["--preset", "simple", "--developer"]]) {
    expect(JSON.parse(invoke(["init", "--json", ...args], 1)).error.code).toBe("usage");
  }
  expect(fs.existsSync(home)).toBe(false);
}, 20000);

it("requires runtime consent for default initialization and writes only v1 data", () => {
  expect(JSON.parse(invoke(["init","--json"], 1)).error.code).toBe("consent_required");
  expect(fs.existsSync(home)).toBe(false);
  const result = JSON.parse(invoke(["init","--json","--accept-runtime-access"]));
  expect(result.name).toMatch(/^repo-[a-f0-9]{24}$/);
  expect(snapshot(home).map(([file]) => file)).toEqual(["access.json", "projects/" + result.name + "/registration.json"]);
}, 15000);

it.each(["custom", "default", "unset"])("isolates v1 setup and queries with legacy Home %s", source => {
  const defaultHome = path.join(root, "agent-lyceum-config");
  const legacy = source === "custom" ? path.join(root, "old-home") : defaultHome;
  const oldHomes = [...new Set([defaultHome, legacy])];
  const config = path.join(root, "missing-config");
  const isolated = {
    ...env, AGENT_LYCEUM_DATA_HOME: home, AGENT_LYCEUM_CONFIG_HOME: config,
    ...(source === "unset" ? {} : { AGENT_LYCEUM_HOME: legacy }),
  };
  const markers = {
    "team.yaml": "runtime_access: require-read-isolation\n",
    "agents/developer.md": "legacy-developer",
    "projects/legacy-demo/project.yaml": `dir: ${JSON.stringify(repo)}\n`,
    "projects/legacy-demo/runs/old/run.json": '{"name":"legacy-run"}',
    "projects/legacy-demo/evals/old/eval.json": '{"name":"legacy-eval"}',
    "projects/legacy-demo/memory/old.md": "legacy-memory",
  };
  for (const dir of oldHomes) {
    for (const [file, content] of Object.entries(markers)) {
      const target = path.join(dir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
  }
  const legacyState = () => oldHomes.map(dir => ({
    entries: fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort(),
    files: snapshot(dir),
  }));
  const before = legacyState();
  function run(args: string[], code = 0) {
    expect(fs.existsSync(config)).toBe(false);
    const r = spawnSync(process.execPath, [...cli.slice(1), ...args, "--json"], {
      cwd: repo, env: isolated, encoding: "utf8", timeout: 15000,
    });
    expect(legacyState()).toEqual(before);
    expect(fs.existsSync(config)).toBe(false);
    expect(r.status, r.stderr + r.stdout).toBe(code);
    expect(r.stdout).not.toContain("legacy-");
    return JSON.parse(r.stdout);
  }

  const init = ["init", "--accept-runtime-access"];
  const result = run(init);
  expect(result.name).toMatch(/^repo-[a-f0-9]{24}$/);
  const registration = `projects/${result.name}/registration.json`;
  expect(result).toMatchObject({ accepted: true, config: path.join(home, registration) });
  const data = snapshot(home);
  expect(data.map(([file]) => file)).toEqual(["access.json", registration]);
  expect(JSON.parse(data[1][1])).toMatchObject({ version: 1, dir: repo, developer: "codex" });
  expect(JSON.stringify(data)).not.toContain("legacy-");

  expect(run(init)).toMatchObject({ reused: true, name: result.name, config: result.config });
  expect(snapshot(home)).toEqual(data);
  expect(run(["init", "--dry-run"])).toMatchObject({ home, registered: result.name });
  expect(snapshot(home)).toEqual(data);
}, 45000);

it("requires separate local commit approval for managed verification with origin", () => {
  execFileSync("git", ["-C", repo, "remote", "add", "origin", path.join(root, "absent.git")], { env });
  const args = ["init", "--preset", "managed", "--name", "demo", "--reviewer", "claude-code", "--json"];
  const preview = JSON.parse(invoke([...args, "--dry-run"]));
  expect(preview.committedCommands[0].lifecycle).toEqual({ test: "echo ok" });
  expect(JSON.parse(invoke([...args, "--accept-runtime-access"], 1)).error.code).toBe("review_unavailable");
  const approved = [...args, "--approve-local-commit", preview.commit];
  expect(JSON.parse(invoke(approved, 1)).error.code).toBe("consent_required");
  expect(fs.existsSync(home)).toBe(false);
  const result = JSON.parse(invoke([...approved, "--accept-runtime-access"]));
  expect(result.approval.commit).toBe(preview.commit);
  expect(resolveProject(home, "demo").verify?.approval).toEqual(result.approval);
  expect(fs.existsSync(path.join(repo, ".git/FETCH_HEAD"))).toBe(false);
}, 30000);

it("accepts the same explicit runtime through managed detect and apply", () => {
  const flags = ["--name", "demo", "--developer", "codex", "--reviewer", "codex"];
  const plan = JSON.parse(invoke(["detect", ...flags], 0, setup));
  expect(plan.data).toMatchObject({ developer: "codex", reviewer: "codex" });
  expect(JSON.parse(invoke(["apply", ...flags, "--accept-runtime-access"], 0, setup)).ok).toBe(true);
  expect(resolveProject(home, "demo").pipeline).toMatchObject({ enabled: true, reviewer: "reviewer" });
});
