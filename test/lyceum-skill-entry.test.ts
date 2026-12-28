import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { RUN_A, sandbox, skill, SOLO, TEAM, type Sandbox } from "./fixtures/lyceum-skill/launch/harness.js";

let box: Sandbox;
beforeEach(() => {
  box = sandbox();
});
afterEach(() => box.cleanup());

const read = (rel: string) => fs.readFileSync(path.join(skill, rel), "utf8");
const resolve = (args: string[] = [], opts = {}) => box.sh("project", ["resolve", ...args], opts);

describe("SKILL.md", () => {
  const text = read("SKILL.md");
  const front = YAML.parse(/^---\n([\s\S]*?)\n---\n/.exec(text)![1]!) as Record<string, string>;

  it("has frontmatter both hosts accept and tells workers not to trigger it", () => {
    expect(Object.keys(front).sort()).toEqual(["description", "name"]);
    expect(front.name).toBe("lyceum");
    expect(front.description!.length).toBeLessThanOrEqual(1024);
    expect(front.description).toMatch(/not .*(inside|worker)/i);
    expect(front.description).toMatch(/Lyceum/);
  });

  it("routes each operation to one reference and stays short (A-AC1, A-AC5)", () => {
    expect(text.split("\n").length).toBeLessThan(90);
    const row = (op: string) => text.split("\n").find((l) => l.startsWith("|") && l.includes(op))!;
    expect(row("Eval or memory lookup")).toContain("references/query.md | scripts/query.mjs (read only, never dispatch)");
    expect(row("GitHub Issue implementation")).toContain("references/issue.md | scripts/issue.mjs");
    expect(row("New task")).toContain("references/run.md");
    expect(row("Follow-up")).toContain("references/resume.md");
    expect(row("Progress")).toContain("references/status.md");
    expect(row("Progress")).not.toMatch(/references\/(run|resume|review|setup)\.md/);
    expect(row("Review")).toContain("references/review.md");
    expect(row("Recovery")).toContain("references/recovery.md");
    expect(row("Setup")).toContain("references/setup.md");
    expect(row("Install")).toContain("references/install.md");
    expect(row("One-off analysis")).toMatch(/`call`/);
    expect(text).toMatch(/`call`[^\n]*web/i);
  });

  it("names only scripts and references of the agreed layout", () => {
    const names = new Set([...(text + read("references/run.md") + read("references/resume.md") + read("references/contract.md")).matchAll(/(?:scripts|references)\/[a-z]+\.(?:mjs|md)/g)].map((m) => m[0]));
    const agreed = ["project", "launch", "status", "review", "setup", "install", "query", "issue", "intent", "epic"].map((n) => `scripts/${n}.mjs`).concat(["run", "resume", "contract", "status", "review", "recovery", "setup", "install", "query", "issue", "intent", "epic"].map((n) => `references/${n}.md`));
    expect([...names].filter((n) => !agreed.includes(n))).toEqual([]);
  });

  it("keeps the project's own acceptance rules and asks before Team, push and PR (B-AC6)", () => {
    expect(text).toMatch(/push/);
    expect(text).toMatch(/pull request/i);
    expect(read("references/run.md")).toMatch(/before and after/i);
  });
});

describe("contract samples (A-AC4)", () => {
  const dir = path.join(skill, "assets", "contract");
  it("follow the envelope and hold no secret or private path", () => {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const f of files) {
      const raw = fs.readFileSync(path.join(dir, f), "utf8");
      expect(raw, f).not.toMatch(/\/Users\/|\/home\/[a-z]|gh[pousr]_|\bsk-|AKIA|PRIVATE KEY|@[a-z]+\.com/);
      const o = JSON.parse(raw) as Record<string, unknown>;
      if (f.startsWith("cli-")) continue;
      expect(o.schema, f).toBe("lyceum-skill/1");
      for (const k of ["ok", "op", "home", "project", "run_id", "name", "cli"]) expect(o, f).toHaveProperty(k);
      if (o.ok) expect(o, f).toHaveProperty("data");
      else expect(Object.keys(o.error).sort(), f).toEqual(["candidates", "code", "message", "next"]);
    }
  });

  it("every error code the scripts use is documented", () => {
    const source = read("scripts/project.mjs") + read("scripts/launch.mjs");
    const used = [...source.matchAll(/refuse\(\s*"([a-z_]+)"/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(10);
    for (const code of new Set(used)) expect(read("references/contract.md")).toContain(`\`${code}\``);
  });
});

describe("project.mjs resolve (A-AC2, AB-L1)", () => {
  it("finds the project from a subdirectory and reports how a run would start", () => {
    box.git(box.repo, "init", "-q");
    box.configure({ values: { ...SOLO, "solo.pipeline.enabled": true, "verify.cross_runtime": false, "solo.pipeline.reviewer": "audit" } });
    fs.mkdirSync(path.join(box.repo, "a b"));
    const r = resolve([], { cwd: path.join(box.repo, "a b") });
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ schema: "lyceum-skill/1", ok: true, op: "project.resolve", home: box.home, project: "demo", run_id: null, name: null });
    expect(r.json.data).toMatchObject({ dir: box.repo, git_root: box.repo, members: [{ name: "dev", runtime: "claude-code" }], launch: { mode: "solo", agent: "dev", needs_team_consent: false } });
    expect(r.json.data.review).toEqual({ solo_pipeline: true, cross_runtime: false, reviewer: "audit" });
    expect(read("references/run.md")).toContain("project.yaml");
    for (const c of box.calls()) expect(c.slice(0, 2)).toEqual(["--home", box.home]);
  });

  it("refuses malformed resolved review settings without guessing from files", () => {
    box.configure({ values: { ...SOLO, "solo.pipeline.enabled": "true" } });
    expect(resolve().json.error.code).toBe("config_invalid");
  });

  it("uses only the explicit absolute CLI, with one version probe and no package guessing", () => {
    const r = resolve(["--cli-json", box.env.LYCEUM_CLI_JSON!], { env: { LYCEUM_CLI_JSON: "invalid" } });
    expect(r.json.cli).toEqual({ command: JSON.parse(box.env.LYCEUM_CLI_JSON!), version: "0.84.0" });
    expect(box.calls().filter(c => c.includes("--version"))).toHaveLength(1);
    box.configure({ version: "9.8.7" });
    expect(resolve().json.cli!.version).toBe("9.8.7");
    box.configure({ version: "invalid PRIVATE" });
    const bad = resolve();
    expect(bad.json.error?.code).toBe("cli_failed");
    expect(bad.json.error?.next.length).toBeGreaterThan(0);
    expect(bad.stdout + bad.stderr).not.toContain("PRIVATE");
  });

  it.each(["project","doctor"])("keeps private %s diagnostics out of the envelope", sub => {
    const fake = box.file("diagnostic.mjs", `
      if (process.argv[4] === "${sub}" && !process.argv.includes("--help")) {
        console.error("PRIVATE diagnostic");
        process.exit(1);
      }
      await import(${JSON.stringify(JSON.parse(box.env.LYCEUM_CLI_JSON!)[1])});
    `);
    const r = resolve(["--cli-json", JSON.stringify([process.execPath, fake])]);
    expect(r.json.ok).toBe(false);
    expect(r.stdout + r.stderr).not.toContain("PRIVATE");
    expect(r.json.error?.next.length).toBeGreaterThan(0);
    if (sub === "doctor") {
      expect(r.json.error?.code).toBe("config_invalid");
      expect(r.json.error!.next.join(" ")).toContain("Ask the Lyceum Skill");
      expect(r.json.error!.next.join(" ")).not.toMatch(/\bdoctor\b/i);
    }
  });

  it("never searches PATH for an override", () => {
    const marker = path.join(box.dir, "invoked");
    const bin = box.file("fake-cli", '#!/bin/sh\ntouch "' + marker + '"\nexit 1\n');
    fs.chmodSync(bin, 0o755);
    const r = resolve(["--cli-json", '["fake-cli"]'], { env: { PATH: box.dir + ":" + process.env.PATH } });
    expect(fs.existsSync(marker)).toBe(false);
    expect(r.json.error?.code).toBe("usage");
  });

  it("guards empty markers, lexical and physical worker targets before override parsing", () => {
    const worker = path.join(box.home, "projects/demo/worktrees/w/dev");
    fs.mkdirSync(worker, {recursive:true});
    const alias = path.join(box.dir, "alias");
    fs.symlinkSync(worker, alias);
    const link = path.join(worker, "outside");
    fs.symlinkSync(box.repo, link);
    const results = [
      resolve([], {env:{ AGENT_LYCEUM_AGENT:"" }}),
      resolve([], {env:{ PWD:link }}),
      resolve(["--cwd",link]),
      box.sh("launch", ["run","--cwd",alias,"--task-file","missing","--cli-json","bad"]),
      box.sh("launch", ["match","--query","x"], {env:{LYCEUM_BUILD_DIR:""}}),
    ];
    expect(box.calls()).toEqual([]);
    for (const r of results) expect(r.json.error?.code).toBe("inside_worker");
  });

  it("refuses an unregistered directory and an unknown project, listing what exists", () => {
    const other = path.join(box.dir, "other");
    fs.mkdirSync(other);
    const r = resolve([], { cwd: other });
    expect(r.code).toBe(1);
    expect(r.json.error).toMatchObject({ code: "not_registered", candidates: [{ project: "demo", dir: box.repo }] });
    expect(r.json.error!.next.join(" ")).toContain("references/setup.md");
    expect(resolve(["--project", "nope"]).json.error!.code).toBe("not_registered");
    expect(box.starts()).toEqual([]);
  });

  it("takes the innermost registration, and calls two registrations of one directory ambiguous until one is named", () => {
    const sub = path.join(box.repo, "pkg");
    fs.mkdirSync(sub);
    box.configure({ projects: [{ name: "demo", dir: box.repo }, { name: "pkg", dir: sub }] });
    expect(resolve([], { cwd: sub }).json.project).toBe("pkg");
    box.configure({ projects: [{ name: "one", dir: box.repo }, { name: "two", dir: box.repo }] });
    const r = resolve();
    expect(r.json.error!.code).toBe("ambiguous_project");
    expect(r.json.error!.candidates.map((c) => c.project)).toEqual(["one", "two"]);
    expect(box.starts()).toEqual([]);
    expect(resolve(["--project", "two"]).json.project).toBe("two");
  });

  it("does not guess at the root of a repo of which only a part is registered", () => {
    box.git(box.repo, "init", "-q");
    fs.mkdirSync(path.join(box.repo, "pkg"));
    box.configure({ projects: [{ name: "pkg", dir: path.join(box.repo, "pkg") }] });
    expect(resolve().json.error).toMatchObject({ code: "ambiguous_project", candidates: [{ project: "pkg" }] });
    expect(box.starts()).toEqual([]);
  });

  it("refuses when the named project is not the one of the current directory", () => {
    const b = path.join(box.dir, "b");
    fs.mkdirSync(b);
    box.configure({ projects: [{ name: "demo", dir: box.repo }, { name: "b", dir: b }] });
    const r = resolve(["--project", "b"]);
    expect(r.json.error!.code).toBe("ambiguous_project");
    expect(r.json.error!.candidates.map((c) => c.project).sort()).toEqual(["b", "demo"]);
    expect(box.starts()).toEqual([]);
    expect(resolve(["--project", "b", "--cwd", b]).json.project).toBe("b");
  });

  it("refuses a different git repo nested inside the registered one", () => {
    box.git(box.repo, "init", "-q");
    const nested = path.join(box.repo, "vendor", "lib");
    fs.mkdirSync(nested, { recursive: true });
    box.git(nested, "init", "-q");
    expect(resolve([], { cwd: nested }).json.error!.code).toBe("ambiguous_project");
    expect(resolve(["--project", "demo"], { cwd: nested }).json.error?.code).toBe("ambiguous_project");
    expect(box.starts()).toEqual([]);
  });

  it("maps a linked worktree outside the repo to its project and warns that the run starts from the project's HEAD", () => {
    box.git(box.repo, "init", "-q");
    box.git(box.repo, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = path.join(box.dir, "wt");
    box.git(box.repo, "worktree", "add", "-q", wt);
    const r = resolve([], { cwd: wt });
    expect(r.json.project).toBe("demo");
    expect(r.json.data.warnings.join(" ")).toContain("worktree");
  });

  it("maps doctor errors: missing runtime, refused access, broken configuration", () => {
    const doctor = (subject: string, message: string) => box.configure({ doctor: { ok: false, checks: [{ level: "error", subject, message }], runtimes: [{ runtime: "claude-code" }] } });
    doctor("claude-code", "claude not found on PATH (needed by dev).");
    const missing = resolve().json.error!;
    expect(missing.code).toBe("runtime_missing");
    expect(missing.next.join(" ")).toContain("Ask the Lyceum Skill");
    expect(missing.next.join(" ")).not.toMatch(/\bdoctor\b/i);
    doctor("runtime_access", "Launch refused. Only if you accept these risks, set runtime_access: x in team.yaml.");
    expect(resolve().json.error).toMatchObject({ code: "consent_required" });
    doctor("runtime_access", "Default launch unsupported: no isolation");
    expect(resolve().json.error).toMatchObject({ code: "config_invalid" });
    doctor("config", "team.lead is not an agent");
    const invalid = resolve().json.error!;
    expect(invalid.code).toBe("config_invalid");
    expect(invalid.next.join(" ")).toContain("Ask the Lyceum Skill");
    expect(invalid.next.join(" ")).not.toMatch(/\bdoctor\b/i);
    expect(box.starts()).toEqual([]);
  });

  it("honours required runtime errors even when doctor omits the runtime from its list", () => {
    const checks = [{ level: "error", subject: "codex", message: "codex not found on PATH (needed by dev)." }];
    box.configure({ values: TEAM, doctor: { ok: false, checks, runtimes: [] } });
    expect(resolve().json.error?.code).toBe("runtime_missing");
    box.configure({ values: { ...TEAM, "solo.default_agent": "dev" } });
    expect(resolve().json.error?.code).toBe("runtime_missing");
    box.configure({ values: { ...TEAM, "solo.default_agent": "qa" } });
    expect(resolve().json.ok).toBe(true);
    expect(box.starts()).toEqual([]);
  });

  it("ignores project.yaml in Data when the resolved default is absent", () => {
    box.configure({ values: TEAM });
    const cfg = path.join(box.home, "projects", "demo", "project.yaml");
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    const agentWith = (yaml: string) => {
      fs.writeFileSync(cfg, yaml);
      return resolve().json.data.launch;
    };
    expect(agentWith("solo:\n  pipeline: { enabled: true }\n  default_agent: dev # why\nagents:\n")).toMatchObject({ mode: "team", needs_team_consent: true });
    expect(agentWith('solo: { pipeline: { enabled: true }, default_agent: "qa" }\n')).toMatchObject({ mode: "team", needs_team_consent: true });
    expect(agentWith("# solo:\n#   default_agent: dev\nother:\n  default_agent: dev\n")).toMatchObject({ mode: "team", needs_team_consent: true });
    expect(agentWith("solo:\n  pipeline:\n    default_agent: dev\n")).toMatchObject({ mode: "team", needs_team_consent: true });
    expect(agentWith("solo:\n  default_agent: stranger\n")).toMatchObject({ mode: "team", needs_team_consent: true });
  });
});

it.each(["--cwd", "--home"])("rejects ambiguous %s before project probes", flag => {
  fs.mkdirSync(box.repo + "/deep");
  fs.symlinkSync(box.repo + "/deep", box.dir + "/alias");
  const r = resolve([flag, box.dir + "/alias/.."]);
  expect(box.calls()).toEqual([]);
  expect(r.json.error?.code).toBe("usage");
});

describe("shared behaviour", () => {
  it("returns inside_worker from a worker's environment or directory, before any CLI call (A-AC4, AB-L6)", () => {
    const id = RUN_A;
    const dirs = ["runs", "worktrees"].map((d) => path.join(box.home, "projects", "demo", d, id, "dev")).concat(path.join(box.home, "calls", id));
    for (const d of dirs) fs.mkdirSync(d, { recursive: true });
    const results = [
      resolve([], { env: { AGENT_LYCEUM_AGENT: "dev" } }),
      box.sh("launch", ["match", "--query", "x"], { env: { AGENT_LYCEUM_AGENT: "dev" } }),
      resolve([], { env: { LYCEUM_BUILD_DIR: "/x" } }),
      ...dirs.map((d) => resolve([], { cwd: d })),
      resolve(["--cwd", dirs[1]!, "--home", path.join(box.dir, "elsewhere")]),
    ];
    for (const r of results) expect([r.code, r.json.error?.code]).toEqual([1, "inside_worker"]);
    expect(box.calls()).toEqual([]);
  });

  it("reports usage errors with exit 2 and a missing CLI as cli_missing", () => {
    for (const r of [resolve(["--nope"]), box.sh("project", []), box.sh("launch", ["fly"]), resolve([], { env: { LYCEUM_CLI_JSON: "not json" } })]) {
      expect([r.code, r.json.error!.code]).toEqual([2, "usage"]);
    }
    expect(resolve(["--cli-json", '["/no/such/cli"]']).json.error!.code).toBe("cli_missing");
  });

  it("works through a symlinked skill directory, as an installer may create", () => {
    const link = path.join(box.dir, "linked skill");
    fs.symlinkSync(skill, link);
    expect(box.sh("project", ["resolve"], { script: link }).json.ok).toBe(true);
  });

  it("keeps preferences and repository intact and records launches only in Data (A-AC4)", () => {
    const settings = path.join(box.dir, ".config/agent-lyceum");
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(path.join(settings, "preferences.yaml"), "agents: {}\n");
    const list = () => spawnSync("find", [settings, box.repo, "-type", "f"], { encoding: "utf8" }).stdout;
    const before = list();
    box.configure({ values: SOLO });
    resolve();
    box.sh("launch", ["run", "--task-file", box.file("t.md", "# T\n"), "--wait-ms", "8000"]);
    expect(list()).toBe(before);
    expect(fs.readdirSync(box.home)).toEqual(["logs"]);
    expect(fs.existsSync(path.join(box.home,"logs/skill/launches"))).toBe(true);
    expect(fs.readFileSync(path.join(settings, "preferences.yaml"), "utf8")).toBe("agents: {}\n");
  });
});
