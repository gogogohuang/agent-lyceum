import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { listProjects, loadGlobal, resolveProject } from "./config.js";
import { type Cap, type ProbeOptions, probeRuntime } from "./doctor.js";
import { checkRunAccess } from "./isolation-policy.js";
import { isManaged, assertName, homePaths, NAME_RE, projectPaths } from "./paths.js";
import { runtimeAccess } from "./runtime-access.js";
import { ProjectConfig, TRUSTED } from "./schema.js";
import { validateProject } from "./validate.js";

const choices = ["codex", "claude-code"] as const;
type Engine = typeof choices[number];
export interface SimpleOptions {
  managed?: boolean;
  name?: string;
  developer?: Engine;
  reviewer?: Engine | "none";
  acceptRuntimeAccess?: boolean;
}

function query(cmd: string, args: string[], probes: ProbeOptions) {
  return spawnSync(cmd, args, {
    cwd: os.tmpdir(), env: probes.env, encoding: "utf8", shell: false,
    timeout: probes.timeoutMs ?? 5000, killSignal: "SIGKILL", maxBuffer: 65536, stdio: ["ignore", "pipe", "pipe"],
  });
}

function signIn(engine: Engine, probes: ProbeOptions): Cap {
  if (engine === "codex") {
    const result = query("codex", ["login", "status"], probes);
    const text = [result.stdout, result.stderr].join("\n");
    if (/^Not logged in\b/im.test(text)) return "no";
    return result.status === 0 && /^Logged in\b/im.test(text) ? "yes" : "unknown";
  }
  const result = query("claude", ["auth", "status", "--json"], probes);
  try {
    const value = JSON.parse(result.stdout).loggedIn;
    if (value === false) return "no";
    if (value === true && result.status === 0) return "yes";
  } catch {
    // Older CLIs do not necessarily provide structured login status.
  }
  return "unknown";
}

async function runtime(engine: Engine, probes: ProbeOptions) {
  const caps = await probeRuntime(engine, probes);
  const installed: Cap = caps.binary === "missing" ? "no" : caps.version ? "yes" : "unknown";
  return {
    installed, signedIn: installed === "no" ? "unknown" : signIn(engine, probes),
    json: caps.json, resume: caps.resume,
    source: engine === "codex" ? "codex --version, codex exec --help, codex login status" : "claude --version, claude --help, claude auth status --json",
  };
}

function gitReader(dir: string, probes: ProbeOptions = {}) {
  const env = Object.fromEntries(Object.entries(probes.env ?? process.env).filter(([k]) => !k.startsWith("GIT_")));
  const read = (...args: string[]) => {
    const r = spawnSync("git", ["-C", path.resolve(dir), ...args], {
      cwd: os.tmpdir(), env: { ...env, GIT_NO_LAZY_FETCH: "1" }, timeout: probes.timeoutMs ?? 5000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    });
    return r.status === 0 ? r.stdout : null;
  };
  return { read, text: (...args: string[]) => read(...args)?.toString("utf8").replace(/\n$/, "") ?? null };
}

const mismatch = "package.json does not match a readable committed manifest. Restore or commit it, detect again and reconfirm scripts and hooks.";

function readManifest(repo: string, commit: string, git: ReturnType<typeof gitReader>) {
  const entry = git.text("ls-tree", commit, "--", "package.json");
  const file = path.join(repo, "package.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (entry === "") return { matches: !stat, scripts: {} };
  if (!entry?.startsWith("100")) return null;
  const blob = git.read("cat-file", "blob", commit + ":package.json");
  if (!blob) return null;
  const matches = !!stat?.isFile() && stat.size === blob.length && blob.equals(fs.readFileSync(file));
  try {
    const pkg = JSON.parse(blob.toString("utf8"));
    const scripts = pkg?.scripts ?? {};
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg) || typeof scripts !== "object" || Array.isArray(scripts)) return null;
    return { matches, scripts: scripts as Record<string, unknown> };
  } catch {
    return null;
  }
}

function discoverCommands(repo: string, scripts: Record<string, unknown>) {
  return ["typecheck", "lint", "test"].flatMap(name => {
    const script = scripts[name];
    if (typeof script !== "string" || !script.trim() || script.includes("no test specified")) return [];
    const lifecycle = Object.fromEntries(["pre" + name, name, "post" + name]
      .filter(key => typeof scripts[key] === "string").map(key => [key, scripts[key]]));
    const run = name === "test" ? "npm test" : "npm run " + name;
    return [{ name, run, scope: repo, source: "package.json#scripts." + name, lifecycle }];
  });
}

function accessAt(home: string) {
  const hp = homePaths(home);
  if (isManaged(home)) return { fresh: false, ...runtimeAccess(home) };
  if (!fs.existsSync(hp.globalConfig)) {
    const fresh = !fs.existsSync(home) || fs.readdirSync(home).length === 0;
    return { fresh, allowed: false, message: fresh
      ? "No OS read isolation. Agents and reviewers may read other projects, memory and credentials accessible to your account and send data to their providers."
      : "Existing home without team.yaml. Choose an empty home or configure access manually." };
  }
  return { fresh: false, ...runtimeAccess(home) };
}

export class SimplePathError extends Error {}

// Check each parent before normalization, even when the final Home does not exist.
function checkedPath(raw: string, option: string): string {
  let dir = path.isAbsolute(raw) ? "/" : process.cwd();
  for (const part of raw.split("/")) {
    if (part === "..") {
      const parent = path.dirname(dir);
      try {
        if (fs.realpathSync.native(dir + "/..") === fs.realpathSync.native(parent)) {
          dir = parent;
          continue;
        }
      } catch { /* An unresolved parent cannot be safely collapsed. */ }
      throw new SimplePathError("Use an unambiguous " + option + " path without .. segments.");
    } else dir = path.join(dir, part);
  }
  return dir;
}

// planWorkspace may fetch origin or use cached origin refs even without a remote.
function localBaseOnly(git: ReturnType<typeof gitReader>): boolean {
  const remotes = git.text("remote");
  return remotes !== null && !remotes.split("\n").includes("origin") &&
    git.text("for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes/origin/") === "";
}

const uncertainBase = "Automatic verification and delivery review disabled. A fetch or cached origin ref may select a different base, or locality could not be established. Local HEAD commands are informational only. Inspect the actual run base and reconfirm scripts and lifecycle hooks before enabling verification.";

export async function detectEnvironment(home: string, dir: string, probes: ProbeOptions = {}) {
  home = checkedPath(home.replace(/^~(?=$|\/)/, () => os.homedir()), "--home or AGENT_LYCEUM_DATA_HOME");
  dir = checkedPath(dir, "--dir");
  const git = gitReader(dir, probes);
  const repo = git.text("rev-parse", "--show-toplevel");
  const commit = git.text("rev-parse", "--verify", "HEAD");
  const manifest = repo && commit ? readManifest(repo, commit, gitReader(repo, probes)) : null;
  const commands = repo && manifest ? discoverCommands(repo, manifest.scripts) : [];
  const manifestMismatch = !!commit && !manifest?.matches;
  const localOnly = !!commit && localBaseOnly(git);
  const [codex, claude] = await Promise.all([runtime("codex", probes), runtime("claude-code", probes)]);
  return {
    home, repo, node: process.version, git: git.text("--version"), commit, hasCommit: !!commit, manifestMismatch,
    runtimes: { codex, "claude-code": claude }, access: accessAt(home),
    localOnly,
    committedCommands: manifestMismatch || !localOnly ? commands : undefined,
    commands: localOnly && !manifestMismatch && commands.length && query("npm", ["--version"], probes).status === 0 ? commands : [],
    registered: listProjects(home).find(p => p.dir === repo)?.name,
  };
}

export type SimpleEnvironment = Awaited<ReturnType<typeof detectEnvironment>>;

export function planSimplePreset(d: SimpleEnvironment, options: SimpleOptions = {}) {
  const managed = options.managed === true;
  const key = d.repo && managed ? createHash("sha256").update(fs.realpathSync(d.repo)).digest("hex").slice(0, 24) : null;
  const name = options.name ?? (key ? "repo-" + key : d.repo ? path.basename(d.repo) : "");
  const ready = choices.filter(engine => {
    const r = d.runtimes[engine];
    return r.installed === "yes" && r.signedIn === "yes" && r.json === "yes" && r.resume === "yes";
  });
  const developer = options.developer ?? ready[0] ?? null;
  const second = ready.find(engine => engine !== developer);
  const reviewer = options.reviewer === "none" || !d.commands.length ? null : second ?? null;
  const limits: string[] = [];
  if (d.commit && !d.localOnly) limits.push(uncertainBase);
  else if (!d.commands.length) limits.push("No verification commands detected. Delivery review requires verification.");
  if (!reviewer) limits.push(options.reviewer === "none" ? "Independent review disabled by request." : "No qualified independent reviewer.");
  else limits.push("Review uses the other runtime. A passing review is not guaranteed.");
  if (d.commands.length) limits.push("Verify runs project scripts outside the sandbox. Inspect scripts and lifecycle hooks before applying.");
  function refusal() {
    if (!d.access.fresh && !d.access.allowed) return { code: "consent_required", message: d.access.message };
    if (!d.repo || !d.hasCommit || Number(d.node.slice(1).split(".")[0]) < 22) return { code: "usage", message: "Use Node 22+ and a Git repository with a commit." };
    if (/\$\{?[A-Za-z_]/.test(d.repo)) return { code: "usage", message: "Repository path would expand environment variables on reload. Use a literal path without variable references." };
    if (d.manifestMismatch) return { code: "consent_required", message: mismatch };
    if (!NAME_RE.test(name)) return { code: "usage", message: "Supply --name with letters, digits, hyphens or underscores, starting with a letter or digit." };
    if (d.registered) return { code: "ambiguous_project", message: "Already registered as " + d.registered };
    if (!developer || !ready.includes(developer)) return { code: "runtime_missing", message: "Install and sign in to a supported Codex or Claude Code CLI with JSON and resume support." };
    if (options.reviewer && options.reviewer !== "none" && options.reviewer !== reviewer) return { code: "review_unavailable", message: "Requested review requires verification commands and a different signed-in runtime." };
    if (options.acceptRuntimeAccess !== true) return { code: "consent_required", message: d.access.message + " Confirm with --accept-runtime-access." };
    return undefined;
  }
  return { ...d, name, managed, developer, reviewer, limits, accepted: options.acceptRuntimeAccess === true, error: refusal() };
}

export type SimplePlan = ReturnType<typeof planSimplePreset>;

function projectYaml(plan: SimplePlan) {
  const role = (runtime: Engine, name: string) => ({ runtime, agent_md: "agents/" + name + "/AGENT.md" });
  const config = {
    dir: plan.repo, team: { lead: plan.managed ? "coordinator" : "developer" },
    ...(plan.managed ? { dispatcher: { max_instances: 4 } } : {}),
    agents: {
      developer: { ...role(plan.developer!, "developer"), resume: true, can_edit_agent_md: false,
        ...(plan.managed ? { can_message: ["coordinator"] } : {}) },
      ...(plan.managed ? {
        coordinator: { ...role(plan.developer!, "coordinator"), can_message: "all", resume: true },
        ...(plan.reviewer ? { inspector: { ...role(plan.reviewer, "inspector"), can_message: ["coordinator"] } } : {}),
      } : {}),
    },
    solo: { default_agent: "developer", pipeline: plan.reviewer ? { enabled: true, reviewer: "reviewer" } : { enabled: false } },
    reviewers: plan.reviewer ? { reviewer: role(plan.reviewer, "reviewer") } : undefined,
    verify: plan.commands.length ? { commands: plan.commands.map(({ name, run }) => ({ name, run })) } : undefined,
  };
  ProjectConfig.parse(config);
  return YAML.stringify(config);
}

// Only pass a freshly computed in-process plan, never a deserialized client payload.
export function applySimplePreset(plan: SimplePlan) {
  if (plan.error) throw new Error(plan.error.message);
  const { home, name, developer, reviewer } = plan;
  assertName("project", name);
  if (!plan.accepted || !developer || !plan.repo || developer === reviewer) throw new Error("Invalid simple preset");
  const hp = homePaths(home);
  const pp = projectPaths(home, name);
  const access = accessAt(home);
  if ((!access.fresh && !access.allowed) || access.fresh !== plan.access.fresh) throw new Error("Access changed. " + access.message);
  if (!access.fresh && plan.managed !== isManaged(home)) throw new Error("Select an independent data directory.");
  if (!access.fresh) {
    const global = loadGlobal(home);
    if ((plan.managed && ["coordinator", "inspector"].some(key => Object.hasOwn(global.agents, key))) || Object.hasOwn(global.agents, "developer") || (reviewer && Object.hasOwn(global.agents, "reviewer"))) {
      throw new Error("Existing global role would change preset permissions. Use a separate home.");
    }
  }
  const git = gitReader(plan.repo);
  if (plan.commands.length && !localBaseOnly(git)) throw new Error(uncertainBase);
  if (!plan.commit || git.text("rev-parse", "--verify", "HEAD") !== plan.commit ||
      !readManifest(plan.repo, plan.commit, git)?.matches) throw new Error(mismatch);
  const parent = access.fresh ? path.dirname(home) : hp.projectsDir;
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!access.fresh && fs.lstatSync(parent).isSymbolicLink()) throw new Error("Refusing symlinked staging parent");
  if (fs.lstatSync(pp.root, { throwIfNoEntry: false })) throw new Error("Project already exists");
  const stage = fs.mkdtempSync(path.join(parent, ".simple-"));
  let moved = false;
  try {
    stageProject(stage, plan);
    const project = resolveProject(stage, name);
    if (fs.realpathSync(project.dir) !== fs.realpathSync(plan.repo)) throw new Error("Repository changed on reload");
    const validation = validateProject(project);
    if (!validation.ok) throw new Error(validation.issues.map(i => i.message).join("\n"));
    checkRunAccess(project, "developer");
    if (access.fresh) {
      if (!accessAt(home).fresh) throw new Error("Home changed during setup");
      fs.renameSync(stage, home);
      moved = true;
    } else {
      if (!accessAt(home).allowed || fs.lstatSync(pp.root, { throwIfNoEntry: false })) throw new Error("Home changed during setup");
      fs.renameSync(projectPaths(stage, name).root, pp.root);
    }
  } finally {
    if (!moved) fs.rmSync(stage, { recursive: true, force: true });
  }
  return { root: pp.root, config: plan.managed ? path.join(pp.root, "registration.json") : pp.config };
}

function stageProject(stage: string, plan: SimplePlan) {
  const pp = projectPaths(stage, plan.name);
  const { reviewer } = plan;
  if (plan.managed) {
    fs.mkdirSync(pp.runs, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(pp.shared, "common"), { recursive: true, mode: 0o700 });
    const save = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    save(path.join(stage, "access.json"), { version: 1, runtime_access: TRUSTED });
    save(path.join(pp.root, "registration.json"), {
      version: 1, dir: plan.repo, developer: plan.developer, reviewer,
      commands: plan.commands.map(({ name, run }) => ({ name, run })),
    });
    return;
  }
  const yaml = projectYaml(plan);
  const mkdir = (dir: string) => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const write = (file: string, content: string) => fs.writeFileSync(file, content, { flag: "wx", mode: 0o600 });
  const team = plan.access.fresh ? YAML.stringify({ runtime_access: TRUSTED, agents: {} })
    : fs.readFileSync(homePaths(plan.home).globalConfig, "utf8");
  write(homePaths(stage).globalConfig, team);
  mkdir(pp.runs);
  mkdir(path.join(pp.shared, "common"));
  function persona(role: string, body: string) {
    const dir = path.join(pp.root, "agents", role);
    mkdir(path.join(dir, "memory"));
    write(path.join(dir, "AGENT.md"), body + "\n");
  }
  persona("developer", "# Developer\nFollow the user's scope and repository instructions. Test the change, inspect your diff and report evidence and gaps. Ask before destructive or external actions.");
  if (reviewer) persona("reviewer", "# Reviewer\nIndependently inspect the diff against the request and verification evidence. Report concrete defects with paths and line numbers. Do not edit files.");
  write(pp.config, yaml);
}
