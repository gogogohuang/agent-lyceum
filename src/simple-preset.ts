import { reuseCandidate, gitReader, readManifest, discoverCommands, mismatch, localApproval, priorCommands, type LocalApproval } from "./local-verification.js";
import { isDeepStrictEqual } from "node:util";
import { acquireProjectLock, inspectRunLock, listUnreadableRunLocks, LOCKS_DIR } from "./project-lock.js";
import { assertRealChain, readRegularFileCappedNoFollow } from "./fs-util.js";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanVerificationEnvironment } from "./verification-environment.js";
import {
  type ApprovalModels, initialApprovalModels, settingsForReapproval, readRegistration, registrationForUpdate,
  type ResolvedProject, listProjects, loadGlobal, resolveProject,
} from "./config.js";
import type { Cap, ProbeOptions } from "./doctor.js";
import { canonicalPath, assertName, homePaths, NAME_RE, PathUsageError, projectPaths } from "./paths.js";
// Simple setup accepts trusted access only. Keep run dispatch out of workspace planning.
import { requireRuntimeAccess, runtimeAccess } from "./runtime-access.js";
import { TRUSTED } from "./schema.js";
import { validateProject } from "./validate.js";

const choices = ["codex", "claude-code"] as const;
type Engine = typeof choices[number];
export interface SimpleOptions {
  managed?: boolean;
  approveLocalCommit?: string;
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
  const { probeRuntime } = await import("./doctor.js");
  const caps = await probeRuntime(engine, probes);
  const installed: Cap = caps.binary === "missing" ? "no" : caps.version ? "yes" : "unknown";
  return {
    installed, signedIn: installed === "no" ? "unknown" : signIn(engine, probes),
    json: caps.json, resume: caps.resume,
    source: engine === "codex" ? "codex --version, codex exec --help, codex login status" : "claude --version, claude --help, claude auth status --json",
  };
}

function accessAt(home: string) {
  const hp = homePaths(home);
  if (fs.existsSync(path.join(home, "access.json"))) return { fresh: false, ...runtimeAccess(home) };
  const fresh = !fs.existsSync(home) || fs.readdirSync(home).length === 0;
  if (!fresh) return { fresh: false, allowed: false, message: "Missing v1 access receipt. Check the data directory." };
  const isolated = fs.existsSync(hp.globalConfig) && loadGlobal(home).runtime_access === "require-read-isolation";
  return { fresh: !isolated, allowed: false, message: isolated ? "Read isolation required." :
    "No OS read isolation. Agents, reviewers and semantic calls that select or evaluate Skills run with your current runtime sign-in. Their processes may read other projects, memory and credentials accessible to your account and send data to their providers." };
}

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
      throw new PathUsageError("Use an unambiguous " + option + " path without .. segments.");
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

const uncertainBase = "Automatic verification and delivery review disabled. A fetch or cached origin ref may select a different base. Local HEAD commands are informational only. Inspect and reconfirm scripts and lifecycle hooks with --approve-local-commit <full SHA> to use the exact local commit.";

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
  const npmAvailable = !!commands.length && !manifestMismatch && query("npm", ["--version"], probes).status === 0;
  const [codex, claude] = await Promise.all([runtime("codex", probes), runtime("claude-code", probes)]);
  return {
    sources: { node: "process.version", git: "git --version", repo: "git rev-parse --show-toplevel" },
    scopes: { node: "process", git: "PATH", repo: "project" },
    home, repo, node: process.version, git: git.text("--version"), commit, hasCommit: !!commit, manifestMismatch,
    runtimes: { codex, "claude-code": claude }, access: accessAt(home),
    localOnly, npmAvailable,
    committedCommands: manifestMismatch || !localOnly ? commands : undefined,
    commands: localOnly && npmAvailable ? commands : [],
    registered: listProjects(home).find(p => p.dir === repo)?.name,
  };
}

export type SimpleEnvironment = Awaited<ReturnType<typeof detectEnvironment>>;

type PlannedEnvironment = SimpleEnvironment & { approval?: ReturnType<typeof localApproval>; models?: ApprovalModels; previousModels?: ApprovalModels };

function registration(env: PlannedEnvironment, developer: Engine | null, reviewer: Engine | null) {
  const models = env.models && Object.keys(env.models).length ? { models: env.models } : {};
  return { ...(env.approval ? { version: 2, approval: env.approval, ...models } : { version: 1 }), dir: env.repo, developer, reviewer, commands: env.commands.map(({ name, run }) => ({ name, run })) };
}

// Without an approval the registration was never pinned to a commit.
type Prior = { approval: LocalApproval | undefined; commands: ReturnType<typeof discoverCommands> };
type Match = { state: "current" | "needsApproval" | "update"; prior: Prior | undefined };

// An unpinned registration from a release that did not know type-check. It keeps
// its commands until an explicit approval replaces it with a pinned one.
function unpinnedPrior(saved: unknown, env: PlannedEnvironment, developer: Engine | null, reviewer: Engine | null): Prior | undefined {
  const commands = env.commands.filter(c => c.name !== "type-check");
  if (commands.length === env.commands.length) return undefined;
  const old = registration({ ...env, approval: undefined, commands }, developer, commands.length ? reviewer : null);
  return isDeepStrictEqual(saved, old) ? { approval: undefined, commands } : undefined;
}

function withoutAudit({ reuse: _, ...record }: Extract<ReturnType<typeof readRegistration>, { version: 2 }>) {
  return record;
}

function matchRegistration(env: PlannedEnvironment, name: string, developer: Engine | null, reviewer: Engine | null, allowUpdate = false): Match | false {
  if (env.registered !== name || !env.repo) return false;
  const root = projectPaths(env.home, name).root;
  try {
    if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(path.dirname(root)).isDirectory()) return false;
    const record = readRegistration(env.home, name);
    if (record.version === 2 && env.previousModels && !isDeepStrictEqual(record.models ?? {}, env.previousModels)) return false;
    const saved = record.version === 2 ? withoutAudit(record) : record;
    const expected = registration(env, developer, reviewer);
    const matches = listProjects(env.home).filter(project => canonicalPath(project.dir) === env.repo);
    if (matches.length !== 1 || matches[0]!.name !== name) return false;
    if (isDeepStrictEqual(saved, expected)) return { state: "current", prior: undefined };
    let prior = unpinnedPrior(saved, env, developer, reviewer);
    if (prior && !env.approval) return { state: "current", prior };
    if (!allowUpdate) return false;
    if (!prior) {
      if (saved.version !== 2 || !saved.approval) return false;
      // Verify the old receipt against its own commit before looking at the new commands.
      const old = priorCommands(saved.approval, name, env.repo);
      // Without an approved commit the reviewer is not settled yet. The approved plan compares it.
      const verified = old && isDeepStrictEqual(saved, registration({
        ...env, models: env.previousModels, approval: saved.approval as LocalApproval, commands: old,
      }, developer, env.approval ? reviewer : saved.reviewer));
      if (verified) prior = { approval: saved.approval as LocalApproval, commands: old };
      if (!env.approval) return { state: "needsApproval", prior };
      if (!prior) return false;
    }
    assertRealChain(env.home, path.join(root, LOCKS_DIR));
    const receipt = readRegularFileCappedNoFollow(path.join(env.home, "access.json"), 1024 * 1024, { singleLink: true });
    if (!receipt.ok || receipt.truncated || !env.access.allowed) return false;
    return { state: "update", prior };
  } catch {
    return false;
  }
}

export function planSimplePreset(d: SimpleEnvironment, options: SimpleOptions = {}) {
  const managed = true;
  const key = d.repo && managed ? createHash("sha256").update(fs.realpathSync(d.repo)).digest("hex").slice(0, 24) : null;
  const name = options.name ?? (key ? "repo-" + key : d.repo ? path.basename(d.repo) : "");
  let approval: PlannedEnvironment["approval"];
  if (d.commit && options.approveLocalCommit === d.commit && d.repo && d.npmAvailable) {
    const commands = d.committedCommands ?? d.commands;
    try {
      approval = localApproval(name, d.repo, d.commit, commands);
      d = { ...d, commands };
    } catch {
      // A changed checkout or unreadable object must leave the request unapproved.
    }
  }
  const ready = choices.filter(engine => {
    const r = d.runtimes[engine];
    return r.installed === "yes" && r.signedIn === "yes" && r.json === "yes" && r.resume === "yes";
  });
  const developer = options.developer ?? ready[0] ?? null;
  const selected = options.reviewer ?? ready.find(engine => engine !== developer);
  let reviewer = selected && selected !== "none" && ready.includes(selected) && d.commands.length ? selected : null;
  const limits: string[] = [];
  if (approval) limits.push("Verification uses a dedicated worktree at approved local commit " + approval.commit + " without fetching origin.");
  else if (d.commit && !d.localOnly) limits.push(uncertainBase);
  else if (!d.commands.length) limits.push("No verification commands detected. Delivery review requires verification.");
  if (d.commands.length) limits.push("Verify runs project scripts outside the sandbox. Inspect scripts and lifecycle hooks before applying.");
  let prior: Prior | undefined;
  let models: ApprovalModels | undefined, previousModels: ApprovalModels | undefined;
  function refusal() {
    if (!d.access.fresh && !d.access.allowed) return { code: "consent_required", message: d.access.message };
    if (!d.repo || !d.hasCommit || Number(d.node.slice(1).split(".")[0]) < 22) return { code: "usage", message: "Use Node 22+ and a Git repository with a commit." };
    if (/\$\{?[A-Za-z_]/.test(d.repo)) return { code: "usage", message: "Repository path would expand environment variables on reload. Use a literal path without variable references." };
    if (options.approveLocalCommit !== undefined && !approval) return { code: "consent_required", message: "Approve the full current local HEAD with readable npm scripts. Detect again and reconfirm." };
    if (d.manifestMismatch) return { code: "consent_required", message: mismatch };
    if (!NAME_RE.test(name)) return { code: "usage", message: "Supply --name with letters, digits, hyphens or underscores, starting with a letter or digit." };
    if (options.managed || approval) {
      try {
        if (options.managed && fs.existsSync(path.join(projectPaths(d.home, name).root, "registration.json"))) {
          ({ models, previousModels } = settingsForReapproval(d.home, name, d.committedCommands ?? d.commands));
        } else if (approval) {
          models = initialApprovalModels(d.home, name);
        }
      } catch (error) {
        return { code: "ambiguous_project", message: (error as Error).message };
      }
    }
    if (d.registered) {
      const match = matchRegistration({ ...d, approval, models, previousModels }, name, developer, reviewer, options.managed);
      if (!match) return { code: "ambiguous_project", message: "Already registered as " + d.registered };
      prior = match.prior;
      if (match.state === "current" && prior) {
        // Without registered commands there is no registered reviewer either.
        if (!prior.commands.length) reviewer = null;
        limits.push("Commands changed since registration. The project keeps its previous commands (" + (prior.commands.map(c => c.run).join(", ") || "none") + ") until you approve the new ones with --approve-local-commit <full SHA>, which also pins it to that commit.");
      }
      if (match.state === "needsApproval") return { code: "consent_required", message: "Inspect local HEAD and its scripts and hooks before supplying --approve-local-commit <full SHA>." };
    }
    if (!developer || !ready.includes(developer)) return { code: "runtime_missing", message: "Install and sign in to a supported Codex or Claude Code CLI with JSON and resume support." };
    if (options.reviewer && options.reviewer !== "none" && options.reviewer !== reviewer) return { code: "review_unavailable", message: "Requested review requires verification commands and a signed-in runtime." };
    if (options.acceptRuntimeAccess !== true) return { code: "consent_required", message: d.access.message + " Confirm with --accept-runtime-access." };
    return undefined;
  }
  const error = refusal();
  if (!reviewer) limits.push(options.reviewer === "none" ? "Independent review disabled by request." : "No qualified independent reviewer.");
  else if (reviewer === developer) limits.push("Review uses a separate read-only session on the same runtime.");
  else limits.push("Review uses the other runtime. A passing review is not guaranteed.");
  return { ...d, approval, models, previousModels, name, managed, developer, reviewer, limits, accepted: options.acceptRuntimeAccess === true, error, previousApproval: prior?.approval, previousCommands: prior?.commands };
}

export type SimplePlan = ReturnType<typeof planSimplePreset>;

// Only pass a freshly computed in-process plan, never a deserialized client payload.
export function applySimplePreset(plan: SimplePlan) {
  if (plan.error) throw new Error(plan.error.message);
  const { home, name, developer } = plan;
  assertName("project", name);
  if (!plan.accepted || !developer || !plan.repo) throw new Error("Invalid simple preset");
  if (!plan.approval || !plan.previousCommands) return applyChecked(plan);
  const { root } = projectPaths(home, name);
  assertRealChain(home, path.join(root, LOCKS_DIR));
  if (!plan.registered || !plan.managed || !plan.approval || !fs.lstatSync(root).isDirectory()) throw new Error("Invalid approval update");
  const lease = acquireProjectLock(root, "setup-" + randomUUID(), { exclusive: true });
  try {
    return applyChecked(plan, lease);
  } finally {
    lease.release();
  }
}

function checkGlobalRoles(home: string, developer: Engine, reviewer: Engine | null, managed: boolean) {
  const global = loadGlobal(home);
  const roles = ["developer", ...(managed ? ["coordinator", "inspector"] : []), ...(reviewer ? ["reviewer"] : [])];
  // An explicit shared runtime can reuse model pins, never grants or a fallback chain.
  if (roles.some(name => {
    const pin = global.agents[name];
    if (!pin) return false;
    return developer !== reviewer || !pin.model || (pin.runtime !== undefined && pin.runtime !== developer) ||
      !!pin.fallback?.length || Object.keys(pin).some(k => !["model", "runtime", "effort", "fallback"].includes(k));
  })) {
    throw new Error("Existing global role would change preset permissions. Use a separate home.");
  }
}

function applyChecked(plan: SimplePlan, lease?: ReturnType<typeof acquireProjectLock>) {
  const { home, name, developer, reviewer } = plan;
  if (!plan.repo || !developer) throw new Error("Invalid simple preset");
  const hp = homePaths(home);
  const pp = projectPaths(home, name);
  const access = accessAt(home);
  if ((!access.fresh && !access.allowed) || access.fresh !== plan.access.fresh) throw new Error("Access changed. " + access.message);
  if (!access.fresh) checkGlobalRoles(home, developer, reviewer, plan.managed);
  const git = gitReader(plan.repo);
  function checkApproval() {
    if (!plan.repo || !plan.commit || !isDeepStrictEqual(plan.approval, localApproval(name, plan.repo, plan.commit, plan.commands))) throw new Error(mismatch);
  }
  if (plan.approval) checkApproval();
  else if (plan.commands.length && !localBaseOnly(git)) throw new Error(uncertainBase);
  if (!plan.commit || git.text("rev-parse", "--verify", "HEAD") !== plan.commit ||
      !readManifest(plan.repo, plan.commit, git)?.matches) throw new Error(mismatch);
  if (plan.registered) {
    // Recheck at apply time. A retry must never recreate a removed registration.
    const checkRegistration = () => {
      if (lease) {
        try {
          const current = settingsForReapproval(home, name, plan.commands);
          if (!isDeepStrictEqual(current, { models: plan.models, previousModels: plan.previousModels })) {
            throw new Error("Project models changed");
          }
        } catch (error) {
          throw new Error("Registration changed during setup: " + (error as Error).message);
        }
      }
      if (!lease && plan.approval && !isDeepStrictEqual(initialApprovalModels(home, name), plan.models)) {
        throw new Error("Project models changed");
      }
      const match = matchRegistration(plan, name, developer, reviewer, !!lease);
      const expected = { state: lease ? "update" : "current", prior: plan.previousCommands && { approval: plan.previousApproval, commands: plan.previousCommands } };
      if (!isDeepStrictEqual(match, expected)) throw new Error("Registration changed during setup");
    };
    checkRegistration();
    const project = resolveProject(home, name);
    const validation = validateProject(project);
    if (!validation.ok) throw new Error(validation.issues.map(i => i.message).join("\n"));
    requireRuntimeAccess(project.home);
    const config = path.join(pp.root, "registration.json");
    if (lease) {
      replaceRegistration(config, registration(plan, developer, reviewer), () => {
        checkApproval();
        checkRegistration();
        if (!accessAt(home).allowed || listUnreadableRunLocks(pp.root).length ||
            inspectRunLock(pp.root, lease.info.run_id)?.token !== lease.info.token) throw new Error("Unsafe approval update");
      });
      return { root: pp.root, config, updated: true };
    }
    return { root: pp.root, config, reused: true };
  }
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
    requireRuntimeAccess(project.home);
    if (plan.approval && !isDeepStrictEqual(initialApprovalModels(home, name), plan.models)) throw new Error("Project models changed");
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
  return { root: pp.root, config: path.join(pp.root, "registration.json") };
}

function auditEnvironment(dir: string, commands: string[]) {
  const version = query("npm", ["--version"], {});
  const npm = version.status === 0 && /^v?\d[\w.+-]{0,79}$/.test(version.stdout.trim()) ? version.stdout.trim() : "unknown";
  let dependencies = "unknown";
  try {
    const findings = scanVerificationEnvironment(dir, commands);
    if (findings.some(f => f.status === "missing")) dependencies = "missing";
    else if (findings.length && findings.every(f => f.status === "available")) dependencies = "available";
  } catch { /* Best effort only. The run still performs its own dependency preflight. */ }
  return { node: process.version, npm, dependencies };
}

// Called only for a new plan. Keep the resolved settings, replacing just the
// pin and command digests used by the session after the atomic write succeeds.
export function refreshLocalApproval(project: ResolvedProject) {
  const { home, name, dir, verify } = project;
  const pin = verify?.approval;
  if (!pin) return;
  const head = gitReader(dir).text("rev-parse", "--verify", "HEAD^{commit}");
  if (head === pin.commit) return;
  if (!head) throw new Error("Cannot verify local HEAD for approval");
  const { root } = projectPaths(home, name);
  assertRealChain(home, path.join(root, LOCKS_DIR));
  const lease = acquireProjectLock(root, "setup-" + randomUUID(), { exclusive: true });
  try {
    const inspect = () => {
      const record = registrationForUpdate(home, name);
      const receipt = readRegularFileCappedNoFollow(path.join(home, "access.json"), 1024 * 1024, { singleLink: true });
      const matches = listProjects(home).filter(p => canonicalPath(p.dir) === dir);
      const live = resolveProject(home, name);
      if (!receipt.ok || receipt.truncated || !accessAt(home).allowed || matches.length !== 1 || matches[0]?.name !== name ||
          listUnreadableRunLocks(root).length || inspectRunLock(root, lease.info.run_id)?.token !== lease.info.token ||
          record.version !== 2 || record.dir !== dir || !isDeepStrictEqual(record.approval, pin) ||
          !isDeepStrictEqual(live.verify, verify) || !isDeepStrictEqual(live.agents, project.agents) ||
          !isDeepStrictEqual(live.pipeline, project.pipeline)) throw new Error("Missing or changed local approval");
      checkGlobalRoles(home, record.developer, record.reviewer, true);
      const { approval, commands } = reuseCandidate(pin, name, dir, head);
      if (!isDeepStrictEqual(record.commands, commands.map(({ name, run }) => ({ name, run })))) throw new Error("Invalid registered approval");
      return { record, approval };
    };
    const candidate = inspect();
    const { record, approval } = candidate;
    const reuse = { sourceCommit: pin.commit, reason: "unchanged_commands_hooks_npmrc",
      ...auditEnvironment(dir, record.commands.map(c => c.run)) };
    const updated = { ...record, approval, reuse };
    replaceRegistration(path.join(root, "registration.json"), updated, () => {
      if (!isDeepStrictEqual(candidate, inspect())) throw new Error("Registration changed during approval update");
    });
    project.verify = { ...verify, approval, commands: verify.commands.map(c => ({ ...c, approvalDigest: approval.digest })) };
  } finally {
    lease.release();
  }
}

function replaceRegistration(config: string, record: ReturnType<typeof registration>, recheck: () => void) {
  const tmp = path.join(path.dirname(config), ".registration-" + randomUUID());
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(record));
    } finally {
      fs.closeSync(fd);
    }
    recheck();
    fs.renameSync(tmp, config);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function stageProject(stage: string, plan: SimplePlan) {
  const pp = projectPaths(stage, plan.name);
  const { reviewer } = plan;
  fs.mkdirSync(pp.runs, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(pp.shared, "common"), { recursive: true, mode: 0o700 });
  const save = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  save(path.join(stage, "access.json"), { version: 1, runtime_access: TRUSTED });
  save(path.join(pp.root, "registration.json"), registration(plan, plan.developer, reviewer));
}
