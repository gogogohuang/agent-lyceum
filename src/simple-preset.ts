import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { listProjects, loadGlobal, resolveProject } from "./config.js";
import { type Cap, type ProbeOptions, probeRuntime, suggestVerify } from "./doctor.js";
import { checkRunAccess } from "./isolation-policy.js";
import { assertName, homePaths, NAME_RE, projectPaths } from "./paths.js";
import { runtimeAccess } from "./runtime-access.js";
import { ProjectConfig, TRUSTED } from "./schema.js";
import { validateProject } from "./validate.js";

const choices = ["codex", "claude-code"] as const;
type Engine = typeof choices[number];
export interface SimpleOptions {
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

function discoverCommands(repo: string) {
  const manifest = fs.lstatSync(path.join(repo, "package.json"), { throwIfNoEntry: false });
  if (!manifest?.isFile() || manifest.size > 1024 * 1024) return [];
  const hint = suggestVerify(repo);
  if (!hint) return [];
  const scripts = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).scripts;
  return [...hint.matchAll(/\{ name: (test|typecheck|lint), run: "(npm [a-z ]+)" \}/g)]
    .flatMap(([, name, run]) => name && run && scripts[name]?.trim() && !scripts[name].includes("no test specified")
      ? [{ name, run, scope: repo, source: "package.json#scripts." + name }] : []);
}

function accessAt(home: string) {
  const hp = homePaths(home);
  if (!fs.existsSync(hp.globalConfig)) {
    const fresh = !fs.existsSync(home) || fs.readdirSync(home).length === 0;
    return { fresh, allowed: false, message: fresh
      ? "No OS read isolation. Agents and reviewers may read other projects, memory and credentials accessible to your account and send data to their providers."
      : "Existing home without team.yaml. Choose an empty home or configure access manually." };
  }
  return { fresh: false, ...runtimeAccess(home) };
}

export async function detectEnvironment(home: string, dir: string, probes: ProbeOptions = {}) {
  home = path.resolve(home);
  const env = Object.fromEntries(Object.entries(probes.env ?? process.env).filter(([k]) => !k.startsWith("GIT_")));
  const git = (...args: string[]) => {
    const r = query("git", ["-C", path.resolve(dir), ...args], { ...probes, env });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const repo = git("rev-parse", "--show-toplevel");
  const [codex, claude] = await Promise.all([runtime("codex", probes), runtime("claude-code", probes)]);
  return {
    home, repo, node: process.version, git: git("--version"), hasCommit: !!git("rev-parse", "--verify", "HEAD"),
    runtimes: { codex, "claude-code": claude }, access: accessAt(home),
    commands: repo && query("npm", ["--version"], probes).status === 0 ? discoverCommands(repo) : [],
    registered: listProjects(home).find(p => p.dir === repo)?.name,
  };
}

export type SimpleEnvironment = Awaited<ReturnType<typeof detectEnvironment>>;

export function planSimplePreset(d: SimpleEnvironment, options: SimpleOptions = {}) {
  const name = options.name ?? (d.repo ? path.basename(d.repo) : "");
  const ready = choices.filter(engine => {
    const r = d.runtimes[engine];
    return r.installed === "yes" && r.signedIn === "yes" && r.json === "yes" && r.resume === "yes";
  });
  const developer = options.developer ?? ready[0] ?? null;
  const second = ready.find(engine => engine !== developer);
  const reviewer = options.reviewer === "none" || !d.commands.length ? null : second ?? null;
  const limits: string[] = [];
  if (!d.commands.length) limits.push("No verification commands detected. Delivery review requires verification.");
  if (!reviewer) limits.push(options.reviewer === "none" ? "Independent review disabled by request." : "No qualified independent reviewer.");
  else limits.push("Review uses the other runtime. A passing review is not guaranteed.");
  if (d.commands.length) limits.push("Verify runs project scripts outside the sandbox. Inspect scripts and lifecycle hooks before applying.");
  function refusal() {
    if (!d.access.fresh && !d.access.allowed) return { code: "consent_required", message: d.access.message };
    if (!d.repo || !d.hasCommit || Number(d.node.slice(1).split(".")[0]) < 22) return { code: "usage", message: "Use Node 22+ and a Git repository with a commit." };
    if (!NAME_RE.test(name)) return { code: "usage", message: "Supply --name with letters, digits, hyphens or underscores, starting with a letter or digit." };
    if (d.registered) return { code: "ambiguous_project", message: "Already registered as " + d.registered };
    if (!developer || !ready.includes(developer)) return { code: "runtime_missing", message: "Install and sign in to a supported Codex or Claude Code CLI with JSON and resume support." };
    if (options.reviewer && options.reviewer !== "none" && options.reviewer !== reviewer) return { code: "review_unavailable", message: "Requested review requires verification commands and a different signed-in runtime." };
    if (options.acceptRuntimeAccess !== true) return { code: "consent_required", message: d.access.message + " Confirm with --accept-runtime-access." };
    return undefined;
  }
  return { ...d, name, developer, reviewer, limits, accepted: options.acceptRuntimeAccess === true, error: refusal() };
}

export type SimplePlan = ReturnType<typeof planSimplePreset>;

function projectYaml(plan: SimplePlan) {
  const role = (runtime: Engine, name: string) => ({ runtime, agent_md: "agents/" + name + "/AGENT.md" });
  const config = {
    dir: plan.repo, team: { lead: "developer" },
    agents: { developer: { ...role(plan.developer!, "developer"), resume: true, can_edit_agent_md: false } },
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
  if (!access.fresh) {
    const global = loadGlobal(home);
    if (Object.hasOwn(global.agents, "developer") || (reviewer && Object.hasOwn(global.agents, "reviewer"))) {
      throw new Error("Existing global role would change preset permissions. Use a separate home.");
    }
  }
  const yaml = projectYaml(plan);
  const mkdir = (dir: string) => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const write = (file: string, content: string) => fs.writeFileSync(file, content, { flag: "wx", mode: 0o600 });
  mkdir(hp.projectsDir);
  if (fs.lstatSync(hp.projectsDir).isSymbolicLink()) throw new Error("Refusing symlinked projects directory");
  fs.mkdirSync(pp.root, { mode: 0o700 });
  if (access.fresh) write(hp.globalConfig, YAML.stringify({ runtime_access: TRUSTED, agents: {} }));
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
  const project = resolveProject(home, name);
  const validation = validateProject(project);
  if (!validation.ok) throw new Error(validation.issues.map(i => i.message).join("\n"));
  checkRunAccess(project, "developer");
  return { root: pp.root, config: pp.config };
}
