import { checkRunAccess } from "./isolation-policy.js";
import { defaultSoloAgent } from "./solo.js";
import { loadGlobal } from "./config.js";
import { runtimeAccess } from "./runtime-access.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { cursorConfigDir, hasCursorAuth } from "./adapters/cursor.js";
import type { Invocation } from "./adapters/types.js";
import type { ResolvedProject } from "./config.js";
import { findOnPath, isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import { packageRootFrom } from "./package-layout.js";
import { ARCHIVE_DIR, listArchives, tidyAdvice } from "./memory-tidy.js";
import { cleanupAdviceLines } from "./status.js";
import { teamRunFindings } from "./review-gate.js";
import { lessonGuardFindings, listRecords, parseEntry, RECORD_KINDS, type RecordKind } from "./records.js";
import { listRunLocks, listUnreadableRunLocks, lockHolderAlive } from "./project-lock.js";
import { checkDecisions, checkFindingMail, isRunId, listProposals, oldestPending, pendingProposals, proposalOwner } from "./proposals.js";
import { recordsDir, reviewerNames } from "./policy.js";
import { runInvocation } from "./process-runner.js";
import type { Runtime } from "./schema.js";
import { validateProject } from "./validate.js";
import { diagnoseInstances } from "./doctor-instances.js";
import { dirtyPaths, git, isolationBlocker } from "./worktree.js";

/** A ready-to-paste `verify:` block built from the project's package.json scripts; undefined when there is nothing to suggest. Never throws. */
export function suggestVerify(dir: string): string | undefined {
  let scripts: Record<string, unknown>;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { scripts?: unknown };
    if (!pkg || typeof pkg.scripts !== "object" || pkg.scripts === null || Array.isArray(pkg.scripts)) return undefined;
    scripts = pkg.scripts as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const lines = ["typecheck", "lint", "test"]
    .filter((n) => typeof scripts[n] === "string")
    .map((n) => `    - { name: ${n}, run: "${n === "test" ? "npm test" : `npm run ${n}`}" }`);
  if (!lines.length) return undefined;
  return `\`verify\` is not set, so a lead's \`done\` is not checked. To check it, add to project.yaml:\n  verify:\n    commands:\n${lines.map((l) => `  ${l}`).join("\n")}\nSee docs/configuration.md#verify. These commands run outside the sandbox.`;
}

export type Cap = "yes" | "no" | "unknown";

export interface RuntimeCapabilities {
  runtime: Runtime;
  binary: "found" | "missing";
  /** First line of `<cli> --version`, when it could be read. */
  version?: string;
  /** Prints machine-readable (JSON) results. */
  json: Cap;
  /** Can continue an earlier session. */
  resume: Cap;
  /** Offers a sandbox / permission settings to scope writes. */
  sandbox: Cap;
  /** Accepts a reasoning-effort setting. */
  effort: Cap;
  /** What could not be determined, and why. */
  notes: string[];
}

export interface ProbeOptions {
  env?: NodeJS.ProcessEnv;
  /** Per command; a CLI that does not answer in time leaves its capabilities `unknown`. Default 5000. */
  timeoutMs?: number;
}

const BINARY: Record<Runtime, string> = { "claude-code": "claude", codex: "codex", cursor: "agent" };

type Probe = { state: "ok" | "missing" | "timeout" | "failed"; out: string };

/** Run a read-only CLI query (`--version`, `--help`): bounded in time and output, never an agent task. */
async function query(cmd: string, args: string[], opts: ProbeOptions): Promise<Probe> {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-lyceum-probe-"));
  const inv: Invocation = {
    cmd,
    args,
    stdin: "",
    cwd: os.tmpdir(),
    env: opts.env ?? process.env,
    parse: ({ stdout, stderr, code }) => ({ ok: code === 0, text: `${stdout}\n${stderr}`, error: code === 0 ? undefined : `exit ${code}` }),
  };
  try {
    const r = await runInvocation(inv, { timeoutSec: (opts.timeoutMs ?? 5000) / 1000, logDir, killGraceMs: 200, settleWaitMs: 200 });
    if (r.error?.includes("not found on PATH")) return { state: "missing", out: "" };
    if (r.timedOut) return { state: "timeout", out: "" };
    return { state: r.ok ? "ok" : "failed", out: r.text };
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
}

const has = (help: string, re: RegExp): Cap => (re.test(help) ? "yes" : "no");

/** What this machine's CLI for `runtime` can do, read from `--version` and `--help` only. Anything it does not say stays `unknown`. */
export async function probeRuntime(runtime: Runtime, opts: ProbeOptions = {}): Promise<RuntimeCapabilities> {
  const cmd = BINARY[runtime];
  const caps: RuntimeCapabilities = { runtime, binary: "found", json: "unknown", resume: "unknown", sandbox: "unknown", effort: "unknown", notes: [] };
  const v = await query(cmd, ["--version"], opts);
  if (v.state === "missing") return { ...caps, binary: "missing", notes: [`${cmd} not found on PATH`] };
  if (v.state === "ok") caps.version = v.out.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 100);
  else caps.notes.push(v.state === "timeout" ? `\`${cmd} --version\` timed out` : `\`${cmd} --version\` failed`);

  const helpArgs = runtime === "codex" ? ["exec", "--help"] : ["--help"];
  const h = await query(cmd, helpArgs, opts);
  if (h.state !== "ok") {
    caps.notes.push(h.state === "timeout" ? `\`${cmd} ${helpArgs.join(" ")}\` timed out` : `\`${cmd} ${helpArgs.join(" ")}\` failed`);
    return caps;
  }
  if (runtime === "claude-code") {
    caps.json = has(h.out, /--output-format\b/);
    caps.resume = has(h.out, /--resume\b/);
    caps.sandbox = has(h.out, /--settings\b/) === "yes" ? "yes" : "unknown";
    caps.effort = has(h.out, /--effort\b/);
  } else if (runtime === "cursor") {
    caps.json = has(h.out, /--output-format\b/);
    caps.resume = has(h.out, /--resume\b/);
    caps.sandbox = has(h.out, /--sandbox\b/);
    caps.effort = "no"; // the Cursor CLI has no effort flag
  } else {
    caps.json = has(h.out, /--json\b/);
    caps.sandbox = has(h.out, /--sandbox\b|\s-s,/);
    caps.effort = has(h.out, /--config\b|\s-c,/) === "yes" ? "yes" : "unknown"; // effort is passed as `-c model_reasoning_effort=...`
    const r = await query(cmd, ["exec", "resume", "--help"], opts);
    if (r.state === "ok") caps.resume = "yes";
    else if (r.state === "failed") caps.resume = "no";
    else caps.notes.push(`\`${cmd} exec resume --help\` timed out`);
  }
  return caps;
}

export interface DoctorCheck {
  level: "ok" | "info" | "warn" | "error";
  subject: string;
  message: string;
}

export interface DoctorReport {
  project: string;
  ok: boolean;
  checks: DoctorCheck[];
  runtimes: RuntimeCapabilities[];
}

/** What the team needs from each runtime versus what its CLI offers: explicit "no" is an error, "unknown" a warning. */
function judgeRuntimes(project: ResolvedProject, caps: RuntimeCapabilities[]): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  for (const c of caps) {
    const cmd = BINARY[c.runtime];
    const users = Object.values(project.agents).filter((a) => a.runtime === c.runtime);
    if (c.binary === "missing") {
      if (!users.length) {
        // Only a fallback chain uses it: a backup that is not installed must not stop a run that works until the primary fails.
        const backups = Object.values(project.agents).filter((a) => a.fallback.some((f) => f.runtime === c.runtime));
        checks.push({ level: "warn", subject: c.runtime, message: `${cmd} not found on PATH (it is a fallback for ${backups.map((a) => a.name).join(", ")}).` });
      } else checks.push({ level: "error", subject: c.runtime, message: `${cmd} not found on PATH (needed by ${users.map((a) => a.name).join(", ")}).` });
      continue;
    }
    checks.push({ level: "ok", subject: c.runtime, message: `${cmd} ${c.version ?? "(version unknown)"}` });
    for (const n of c.notes) checks.push({ level: "warn", subject: c.runtime, message: n });
    const need = (cap: Cap, what: string, agents: string[]) => {
      if (!agents.length) return;
      if (cap === "no") checks.push({ level: "error", subject: c.runtime, message: `${agents.map((n) => `Agent "${n}"`).join(", ")}: the ${cmd} CLI does not support ${what}.` });
      else if (cap === "unknown") checks.push({ level: "warn", subject: c.runtime, message: `Whether the ${cmd} CLI supports ${what} is unknown (needed by ${agents.join(", ")}); agent-lyceum will try anyway.` });
    };
    need(c.json, "machine-readable (JSON) output, which every agent needs", users.map((a) => a.name));
    need(c.resume, "resuming sessions (resume: true)", users.filter((a) => a.resume).map((a) => `${a.name}`));
    need(c.effort, "a reasoning-effort setting (effort)", users.filter((a) => a.effort).map((a) => a.name));
  }
  return checks;
}

/** Runtimes of the agents themselves; with `withFallback`, also those that only a fallback chain uses. */
export const runtimesUsed = (project: ResolvedProject, withFallback: boolean): Runtime[] => [
  ...new Set(Object.values(project.agents).flatMap((a) => [a.runtime, ...(withFallback ? a.fallback.map((f) => f.runtime) : [])]).filter((r): r is Runtime => !!r)),
];

export async function probeProjectRuntimes(project: ResolvedProject, opts: ProbeOptions = {}, withFallback = false): Promise<RuntimeCapabilities[]> {
  return Promise.all(runtimesUsed(project, withFallback).map((r) => probeRuntime(r, opts)));
}

/** Before a run starts: what is explicitly unsupported (refuse) and what is merely unknown (warn). */
export async function preflightRuntimes(project: ResolvedProject, opts: ProbeOptions = {}): Promise<{ errors: string[]; warnings: string[] }> {
  const checks = judgeRuntimes(project, await probeProjectRuntimes(project, opts));
  return {
    errors: checks.filter((c) => c.level === "error").map((c) => c.message),
    warnings: checks.filter((c) => c.level === "warn").map((c) => c.message),
  };
}

/** The version of this binary (package.json), or undefined when it cannot be read. */
function ownVersion(): string | undefined {
  try {
    const v = (JSON.parse(fs.readFileSync(path.join(packageRootFrom(import.meta.url), "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** True when the raw project.yaml carries a `solo.pipeline` key (older binaries reject it as an unrecognized key). Never throws. */
function hasPipelineKey(project: ResolvedProject): boolean {
  try {
    const raw = YAML.parse(fs.readFileSync(path.join(project.home, "projects", project.name, "project.yaml"), "utf8")) as { solo?: { pipeline?: unknown } } | null;
    return raw?.solo?.pipeline !== undefined;
  } catch {
    return false;
  }
}

// Only doctor consults tidy history here. Archived entries must stay out of live records and prompts.
function archivedRecordLookup(project: ResolvedProject) {
  const root = recordsDir(project);
  const archive = path.join(root, ARCHIVE_DIR);
  let stamps: string[] | undefined;
  return (kind: RecordKind, id: string) => {
    if (!/^[a-z0-9-]+$/.test(id) || !isRealDir(root) || !isRealDir(archive)) return false;
    stamps ??= listArchives(root).reverse();
    return stamps.some(stamp => {
      const dir = path.join(archive, stamp);
      if (!isRealDir(dir) || !isRealDir(path.join(dir, kind))) return false;
      const file = path.join(dir, kind, id + ".md");
      const read = readRegularFileCappedNoFollow(file, 256 * 1024, { singleLink: true });
      return read.ok && !read.truncated && !parseEntry(kind, file, read.buf).invalid;
    });
  };
}

/** Everything `agent-lyceum doctor` reports. Reads configuration and asks the CLIs for `--version`/`--help`; never runs an agent. */
export async function diagnoseProject(project: ResolvedProject, opts: ProbeOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const access = runtimeAccess(project.home);
  const isolated = loadGlobal(project.home).runtime_access === "require-read-isolation";
  if (isolated) {
    try {
      checkRunAccess(project, defaultSoloAgent(project));
      checks.push({ level: "ok", subject: "runtime_access", message: "macOS isolated Solo and reviewer CLI probes passed. Relay connectivity is not tested." });
    } catch (error) {
      checks.push({ level: "error", subject: "runtime_access", message: "Default launch unsupported: " + (error as Error).message });
    }
  } else {
    checks.push({ level: access.allowed ? "warn" : "error", subject: "runtime_access", message: access.message });
  }
  const v = validateProject(project);
  for (const i of v.issues) checks.push({ level: i.level === "error" ? "error" : "warn", subject: "config", message: i.message });
  if (!v.issues.length) checks.push({ level: "ok", subject: "config", message: "Configuration is valid." });

  const ownV = ownVersion();
  if (ownV && hasPipelineKey(project)) checks.push({ level: "info", subject: "config", message: `solo.pipeline needs agent-lyceum >= ${ownV}; older binaries reject the key` });

  const blocker = fs.existsSync(project.dir) ? isolationBlocker(project.dir) : undefined;
  if (fs.existsSync(project.dir)) {
    if (blocker) {
      checks.push({ level: "info", subject: "git", message: `Runs work directly in ${project.dir}, one agent at a time (${blocker}).` });
    } else {
      const dirty = dirtyPaths(project.dir);
      checks.push(
        dirty.length
          ? { level: "info", subject: "git", message: `${dirty.length} uncommitted change(s) in ${project.dir}: runs start from HEAD and do not see them.` }
          : { level: "ok", subject: "git", message: "git repo with a commit: runs and agents work in their own worktrees." },
      );
    }
  }

  if (fs.existsSync(project.dir)) checks.push(...diagnoseInstances(project, blocker));

  if (fs.existsSync(project.dir) && !blocker) {
    const missing: string[] = [];
    if (!findOnPath("gh", opts.env?.PATH ?? process.env.PATH)) missing.push("`gh` is not on PATH");
    let remotes = "";
    try {
      remotes = git(project.dir, ["remote"]);
    } catch {
      /* no remotes readable */
    }
    if (!remotes.split(/\s+/).includes("origin")) missing.push("the repo has no `origin` remote");
    checks.push(
      missing.length
        ? { level: "info", subject: "pr", message: `A run cannot open a pull request (a lead asks for one with \`open_pr: true\`): ${missing.join("; ")}.` }
        : { level: "ok", subject: "pr", message: "`gh` and `origin` found: a run can open a pull request when the lead asks for one." },
    );
  }

  if (project.verify?.bind_task && project.verify.commands.length === 0) {
    checks.push({ level: "error", subject: "verify", message: "verify.bind_task is true but verify.commands is empty, so a completed done cannot be bound to anything." });
  } else if (project.verify && project.verify.commands.length > 0) {
    const cmds = project.verify.commands.map((c) => `${c.name}: ${c.run} (timeout ${c.timeout_sec}s)`).join("; ");
    checks.push({
      level: "warn",
      subject: "verify",
      message: `Before it accepts a lead's \`completed\` done, the dispatcher runs ${project.verify.commands.length} verify command(s), up to ${project.verify.max_rejections} rejection(s): ${cmds}. They run OUTSIDE the agents' sandbox with your permissions and execute code the agents wrote, in the lead's worktree, or directly in ${project.dir} when runs do not use worktrees. Only you can change them (project.yaml).`,
    });
  } else if (!project.verify) {
    const suggestion = suggestVerify(project.dir);
    if (suggestion) checks.push({ level: "info", subject: "verify", message: suggestion });
  }

  for (const lock of listRunLocks(project.paths.root)) {
    const alive = lockHolderAlive(lock);
    checks.push({
      level: "warn",
      subject: "lock",
      message: alive
        ? `${lock.call ? "A call is active" : "A run is active"}: ${lock.run_id} (pid ${lock.pid}).`
        : `A stale run lock is left by ${lock.run_id} (pid ${lock.pid} is gone); \`agent-lyceum clear --lock ${lock.run_id} --force\` clears it.`,
    });
  }

  for (const id of listUnreadableRunLocks(project.paths.root)) {
    checks.push({ level: "warn", subject: "lock", message: `The lock file of run ${id} cannot be read; if no run is active, \`agent-lyceum clear --lock ${id} --force\` clears it.` });
  }

  for (const a of tidyAdvice(project)) checks.push({ level: "info", subject: "memory", message: `${a.agent}: ${a.reason}. Consider: agent-lyceum tidy -p ${project.name} --agent ${a.agent} (doctor only suggests; it never tidies).` });

  for (const line of cleanupAdviceLines(project)) checks.push({ level: "info", subject: "cleanup", message: `${line}. Consider: agent-lyceum clear --merged --dry-run -p ${project.name} (doctor only suggests; it never deletes).` });

  const isArchived = archivedRecordLookup(project);
  for (const kind of RECORD_KINDS) {
    const recs = listRecords(project, kind);
    const ids = new Set(recs.map((r) => r.id));
    for (const r of recs) {
      if (r.invalid) checks.push({ level: "warn", subject: "records", message: `${r.file}: ${r.invalid}` });
      for (const s of r.supersedes) {
        if (ids.has(s)) continue;
        if (isArchived(kind, s)) checks.push({ level: "info", subject: "records", message: `${r.file}: supersedes archived ${kind} entry "${s}".` });
        else checks.push({ level: "warn", subject: "records", message: `${r.file}: supersedes "${s}", but no ${kind} entry has that id.` });
      }
    }
  }
  for (const f of lessonGuardFindings(listRecords(project, "lessons"), project.verify?.commands.length ?? 0)) {
    checks.push({ level: f.level, subject: "records", message: f.message });
  }

  // Spec 30: proposals waiting for the lead, and decisions or files that are not in the right format.
  const waiting = pendingProposals(project);
  if (waiting.length) checks.push({ level: "info", subject: "proposals", message: `${waiting.length} proposal(s) wait for the lead (oldest ${oldestPending(waiting) ?? "unknown"}): \`agent-lyceum proposals review -p ${project.name}\`.` });
  const reviewers = reviewerNames(project);
  for (const pr of listProposals(project)) {
    if (pr.problems.length && (pr.status === undefined || pr.status === "proposed")) checks.push({ level: "warn", subject: "proposals", message: `${pr.file}: ${pr.problems.join("; ")}.` });
    const owner = proposalOwner(pr.id, reviewers);
    if ((pr.status !== undefined && pr.status !== "proposed") || !owner) continue;
    if (!isRunId(pr.run)) checks.push({ level: "warn", subject: "proposals", message: `${pr.file}: run must be a run id.` });
    if (!pr.finding) checks.push({ level: "warn", subject: "proposals", message: `${pr.file}: finding is required.` });
    else if (pr.finding.mail && !/[\\/]/.test(pr.finding.mail) && !pr.finding.mail.includes("..")) {
      const mail = checkFindingMail(project, pr.run, pr.finding.mail, owner);
      if (mail === "missing") checks.push({ level: "warn", subject: "proposals", message: `${pr.file}: finding.mail was not found.` });
      else if (mail === "not-a-verdict-reply") checks.push({ level: "warn", subject: "proposals", message: `${pr.file}: finding.mail is not a reply with verdict.` });
    }
  }
  for (const d of checkDecisions(listProposals(project), project)) checks.push({ level: "warn", subject: "proposals", message: `${d.file}: ${d.problem}.` });

  for (const f of teamRunFindings(project)) checks.push({ level: f.level, subject: "team", message: f.message });

  const runtimes = isolated ? [] : await probeProjectRuntimes(project, opts, true);
  checks.push(...judgeRuntimes(project, runtimes));
  checks.push({ level: "info", subject: "login", message: "Login status is unknown: agent-lyceum does not read credentials, and the CLIs offer no read-only login check it can rely on." });
  if (runtimesUsed(project, true).includes("cursor")) {
    const env = opts.env ?? process.env;
    const hasKey = !!(env.CURSOR_API_KEY ?? "").trim();
    const hasAuth = hasCursorAuth(cursorConfigDir(env));
    if (!hasKey && !hasAuth) {
      checks.push({
        level: "warn",
        subject: "cursor",
        message: "Cursor agents need `agent login` or CURSOR_API_KEY; neither CURSOR_API_KEY nor auth.json in the Cursor config dir was found.",
      });
    }
  }
  return { project: project.name, ok: !checks.some((c) => c.level === "error"), checks, runtimes };
}

export function formatDoctor(r: DoctorReport): string {
  const mark = { ok: "ok   ", info: "info ", warn: "warn ", error: "ERROR" } as const;
  const lines = [`Project: ${r.project}`, ""];
  for (const c of r.checks) lines.push(`${mark[c.level]}  ${c.message}`);
  lines.push("", "Runtime capabilities (yes / no / unknown):");
  for (const c of r.runtimes) {
    lines.push(`  ${c.runtime}: ${c.binary === "missing" ? "not installed" : `${c.version ?? "version unknown"}; json ${c.json}, resume ${c.resume}, sandbox ${c.sandbox}, effort ${c.effort}`}`);
  }
  lines.push("", doctorFooter(r));
  return lines.join("\n");
}

/** One-line summary counted from the checks; `info` and `ok` never count. */
export function doctorFooter(r: DoctorReport): string {
  const errors = r.checks.filter((c) => c.level === "error").length;
  const warns = r.checks.filter((c) => c.level === "warn").length;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (errors > 0) {
    const parts = [plural(errors, "error"), ...(warns > 0 ? [plural(warns, "warning")] : [])];
    return `Problems found: ${parts.join(", ")} (marked ERROR${warns > 0 ? " / warn" : ""} above).`;
  }
  if (warns > 0) return `No errors; ${plural(warns, "warning")} to review (marked warn above).`;
  return "No problems found.";
}
