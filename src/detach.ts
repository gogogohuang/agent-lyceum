/**
 * `run|resume --detach --json` (#433): start the same command in its own process and answer with one receipt that can be checked.
 *
 * The caller's process (the parent) picks a run id, starts this CLI again with the same arguments in a new session, and waits for proof.
 * The detached process reports through a small file (`Report`): which run it is about, then that it started (it holds the run lock and
 * the run's state is saved) or why it did not. `toReceipt` turns what the parent saw into the receipt; "accepted" never means completed.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./fs-util.js";
import { NAME_RE } from "./paths.js";
import { lockHolderAlive, pidStartFrom, withMutexFile, writerPs } from "./project-lock.js";
import { maskCredentials } from "./redaction.js";
import { newRunId } from "./run-store.js";

/** Under the project home: a log per detached start, the short-lived reports and the run names being started. */
export const DETACHED_DIR = "detached";
const CHILD_ENV = "AGENT_LYCEUM_DETACH_CHILD";
const TIMEOUT_ENV = "AGENT_LYCEUM_DETACH_TIMEOUT_MS";
const START_TIMEOUT_MS = 60_000;
/** How long the detached process may take to stop its agents after a signal, before the receipt says it is not known. */
const CANCEL_TIMEOUT_MS = 30_000;
const POLL_MS = 50;

export interface FailInfo {
  code: string;
  /** The run that is in the way, when there is one. */
  existingRun?: string;
}

/** The failure codes that mean another process holds what this start needs. */
const LOCK_CODES = ["lock_conflict", "run_active"];

export type Report =
  | { phase: "resolved" | "started"; run_id: string }
  | { phase: "failed"; run_id?: string; code: string; message: string; existing_run?: string };

export interface Launch {
  command: "run" | "resume";
  home: string;
  project: string;
  /** Chosen or resolved before spawning, including when resuming by name. */
  run_id: string | null;
  name: string | null;
  pid: number | null;
  log: string;
}

/** The run as `status --json` shows it. */
export interface VisibleRun {
  run_id: string;
  name: string | null;
  mode: "solo" | "team";
  agent: string;
  state: "running" | "waiting" | "interrupted" | "ended";
  outcome?: string;
  quota_due_at?: string;
}

export interface Observation {
  report?: Report;
  /** Set only when the run can be read the way `status --task-id` reads it. */
  run?: VisibleRun;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  spawnError?: string;
  logTail?: string;
  /** Confirmed absent after the new run's process exited, not merely unreadable. */
  stateMissing?: boolean;
  /** The caller was told to stop (SIGINT, SIGTERM, SIGHUP) and passed it on. */
  interrupted: boolean;
  /** The time to wait is over. */
  expired: boolean;
}

export type DetachReceipt =
  | ({ schema_version: 1; ok: true; status: "accepted"; home: string; project: string; pid: number | null; log: string } & VisibleRun)
  | {
      schema_version: 1;
      ok: false;
      status: "failed" | "lock_conflict" | "cancelled" | "unknown";
      home: string;
      project: string | null;
      run_id: string | null;
      name: string | null;
      error: { code: string; message: string; run_id?: string };
      next: string[];
      pid?: number | null;
      log?: string;
    };

const shown = (word: string): string => (/^[\w@%+=:,./~-]+$/.test(word) ? word : JSON.stringify(word));
const commandLine = (l: Pick<Launch, "home" | "project">, ...args: string[]): string => ["agent-lyceum", "--home", l.home, ...args, "-p", l.project].map(shown).join(" ");

/** A refusal before anything was started. */
export function refusal(at: { home: string; project: string | null }, error: { code: string; message: string }): DetachReceipt {
  return { schema_version: 1, ok: false, status: "failed", home: at.home, project: at.project, run_id: null, name: null, error, next: [] };
}

/** What the caller can be told from what was seen so far; undefined = keep waiting. */
export function toReceipt(launch: Launch, seen: Observation): DetachReceipt | undefined {
  const { exit } = seen;
  const report = seen.report?.run_id && seen.report.run_id !== launch.run_id ? undefined : seen.report;
  const run = seen.run?.run_id === report?.run_id ? seen.run : undefined;
  const look = (id: string) => commandLine(launch, "status", "--task-id", id, "--json");
  const refuse = (status: "failed" | "lock_conflict" | "cancelled" | "unknown", runId: string | null, error: { code: string; message: string; run_id?: string }, next: string[]): DetachReceipt => ({
    schema_version: 1, ok: false, status, home: launch.home, project: launch.project, run_id: runId, name: run?.name ?? launch.name, error, next, pid: launch.pid, log: launch.log,
  });
  // A new run that never saved its state is not there to be looked up; a resumed one always is.
  const runId = run?.run_id ?? (launch.command === "resume" ? launch.run_id : null);

  if (seen.spawnError !== undefined) return refuse("failed", runId, { code: "spawn_failed", message: `The background process could not be started: ${seen.spawnError}` }, []);
  if (report?.phase === "failed") {
    const known = report.existing_run ?? runId;
    return refuse(LOCK_CODES.includes(report.code) ? "lock_conflict" : "failed", runId, { code: report.code, message: report.message, ...(report.existing_run ? { run_id: report.existing_run } : {}) }, known ? [look(known)] : []);
  }
  if (seen.interrupted && !exit && !seen.expired) return undefined; // told to stop: what became of it is known when it ends

  if (report?.phase === "started" && run) {
    if (run.state === "ended" && run.outcome === "cancelled") {
      return refuse("cancelled", run.run_id, { code: "cancelled", message: "The run was cancelled right after it started; it can be resumed." }, [commandLine(launch, "resume", run.run_id)]);
    }
    if (run.state === "interrupted") {
      if (exit) return refuse("failed", run.run_id, { code: "died_after_start", message: `The run started, but its process ended (${exitText(exit)}) before the run did.` }, [look(run.run_id), commandLine(launch, "resume", run.run_id)]);
    } else if (!seen.interrupted || exit) {
      return { schema_version: 1, ok: true, status: "accepted", home: launch.home, project: launch.project, ...run, pid: launch.pid, log: launch.log };
    }
  }
  if (exit) {
    // A resume already had state. Without this attempt's acknowledgement it may have consumed the follow-up.
    if (launch.command === "resume" || !seen.stateMissing || exit.code === 0 || report?.phase === "started") {
      return refuse("unknown", launch.run_id, {
        code: "launch_unknown",
        message: `The background process ended (${exitText(exit)}) without a verifiable start receipt. Check the run and log before retrying.`,
      }, launch.run_id ? [look(launch.run_id)] : []);
    }
    if (exit.code === 130 || ["SIGINT", "SIGTERM", "SIGHUP"].includes(exit.signal ?? "")) {
      return refuse("cancelled", runId, { code: "cancelled", message: "The start was cancelled before the run began." }, runId ? [look(runId)] : []);
    }
    const tail = seen.logTail?.trim();
    return refuse("failed", runId, { code: "start_failed", message: `The background process ended (${exitText(exit)}) before the run was started.${tail ? `\n${tail}` : ""}` }, runId ? [look(runId)] : []);
  }
  if (!seen.expired) return undefined;
  const id = runId ?? report?.run_id ?? launch.run_id;
  return refuse("unknown", id, {
    code: seen.interrupted ? "cancel_unconfirmed" : "launch_unknown",
    message: `${seen.interrupted ? "The background process was told to stop but has not ended" : "The background process has not shown in time that the run started"}; it may still go on. Check first and do not start it again while process ${launch.pid ?? "?"} is alive.`,
  }, [id ? look(id) : commandLine(launch, "status", "--task-list", "--json")]);
}

const exitText = (e: { code: number | null; signal: string | null }): string => (e.signal ? `signal ${e.signal}` : `exit code ${e.code}`);

function readReport(file: string): Report | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(file, "utf8"));
    if ((r?.phase === "resolved" || r?.phase === "started") && typeof r.run_id === "string") return r;
    if (r?.phase === "failed" && typeof r.code === "string" && typeof r.message === "string") return r;
  } catch {
    // not written yet
  }
  return undefined;
}

function readTail(file: string, bytes = 2000): string {
  try {
    const buf = fs.readFileSync(file);
    return maskCredentials(buf.subarray(Math.max(0, buf.length - bytes)).toString("utf8"));
  } catch {
    return "";
  }
}

export interface DetachOptions {
  command: "run" | "resume";
  home: string;
  project: string;
  /** The project's home, where the log and the report go. */
  root: string;
  name?: string;
  resumeId?: string;
  /** This CLI's entry file, started again with the arguments of this process. */
  cliFile: string;
  /** Read a run the way `status` does; undefined while it cannot be read. */
  readRun: (runId: string) => VisibleRun | undefined;
  stateMissing: (runId: string) => boolean;
}

/** Start the detached process and wait for the receipt. Never starts a second one. */
export async function launchDetached(o: DetachOptions): Promise<{ receipt: DetachReceipt; exitCode: 0 | 1 | 130 }> {
  const dir = path.join(o.root, DETACHED_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const id = newRunId();
  const reportFile = path.join(dir, `${o.command}-${id}.json`);
  const log = path.join(dir, `${o.command}-${id}.log`);
  const seen: Observation = { interrupted: false, expired: false };
  const configured = Number(process.env[TIMEOUT_ENV]);
  let deadline = Date.now() + (Number.isFinite(configured) && configured > 0 ? configured : START_TIMEOUT_MS);

  const fd = fs.openSync(log, "wx", 0o600);
  const child = spawn(process.execPath, [...process.execArgv, o.cliFile, ...process.argv.slice(2)], {
    detached: true, // its own session: neither the caller's exit nor its terminal reaches it
    stdio: ["ignore", fd, fd],
    env: { ...process.env, [CHILD_ENV]: JSON.stringify({ report: reportFile, run_id: o.resumeId ?? id }) },
  });
  fs.closeSync(fd);
  child.on("error", (e) => (seen.spawnError = e.message));
  child.on("exit", (code, signal) => (seen.exit = { code, signal }));
  child.unref();

  const onSignal = () => {
    if (!seen.interrupted) deadline = Date.now() + CANCEL_TIMEOUT_MS;
    seen.interrupted = true;
    if (!seen.exit) child.kill("SIGTERM"); // the first one stops the run cleanly, a second one ends the process at once
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, onSignal);

  const launch: Launch = { command: o.command, home: o.home, project: o.project, run_id: o.resumeId ?? id, name: o.name ?? null, pid: child.pid ?? null, log };
  for (;;) {
    // The order matters: what is read after the exit (or the deadline) was noticed is final.
    const now: Observation = { ...seen, expired: Date.now() >= deadline };
    now.report = readReport(reportFile);
    const reported = now.report?.run_id;
    if (reported && reported === launch.run_id && NAME_RE.test(reported) && (now.report?.phase === "started" || now.exit)) now.run = o.readRun(reported);
    if (now.exit && o.command === "run" && !now.report) {
      try {
        now.stateMissing = o.stateMissing(id);
      } catch {
        // Inaccessible state cannot rule out a start.
      }
      if (now.stateMissing) now.logTail = readTail(log);
    }
    const receipt = toReceipt(launch, now);
    if (receipt) {
      if (receipt.ok || receipt.status !== "unknown") fs.rmSync(reportFile, { force: true });
      return { receipt, exitCode: receipt.ok ? 0 : receipt.status === "cancelled" ? 130 : 1 };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** The detached process's side of the start. */
export interface DetachChild {
  /** The id assigned by the parent, including the pinned resume target. */
  readonly runId: string;
  /** Which run this is about; before anything is locked. */
  resolved(runId: string): void;
  /** The run lock is held and the run's state is saved. */
  started(runId: string): void;
  /** Not started, and why. Ignored once the run started: from there the run's own state tells. */
  failed(message: string, info?: FailInfo): void;
}

/** Set when this process was started by `launchDetached`. The variable is taken out of the environment, so nothing this process starts inherits it. */
export function takeDetachChild(env: NodeJS.ProcessEnv = process.env): DetachChild | undefined {
  const text = env[CHILD_ENV];
  if (text === undefined) return undefined;
  delete env[CHILD_ENV];
  const { report: file, run_id } = JSON.parse(text) as { report: string; run_id: string };
  let started = false;
  let known: string | undefined;
  const put = (r: Report) => {
    if (started) return;
    try {
      atomicWrite(file, JSON.stringify(r));
    } catch (e) {
      console.error(`Could not report the start in ${file}: ${(e as Error).message}`); // the caller answers "unknown"; the run goes on
    }
  };
  return {
    runId: run_id,
    resolved: (id) => {
      known = id;
      put({ phase: "resolved", run_id: id });
    },
    started: (id) => {
      put({ phase: "started", run_id: id });
      started = true;
    },
    failed: (message, info) => put({ phase: "failed", ...(known ? { run_id: known } : {}), code: info?.code ?? "start_failed", message, ...(info?.existingRun ? { existing_run: info.existingRun } : {}) }),
  };
}

/**
 * Keep a run name from the check until the run's state carries it, so a repeated start cannot slip in between.
 * `existing` gives the id of a run that already has the name. A holder that died frees it.
 */
export function reserveRunName(dir: string, name: string, runId: string, existing: () => string | undefined): { ok: true; release: () => void } | { ok: false; runId: string } {
  const file = path.join(dir, `name-${name}.json`);
  return withMutexFile(path.join(dir, ".names"), () => {
    // The reservation first: its holder lets go only after the state is saved, so a run that is missed here is found by `existing`.
    try {
      const held = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof held?.pid === "number" && lockHolderAlive(held)) return { ok: false, runId: String(held.run_id) };
    } catch {
      // nobody holds it
    }
    const run = existing();
    if (run !== undefined) return { ok: false, runId: run };
    const started = pidStartFrom(process.pid, { platform: process.platform, readFile: (p) => fs.readFileSync(p, "utf8"), ps: writerPs });
    atomicWrite(file, JSON.stringify({ run_id: runId, pid: process.pid, pid_started: started }));
    const release = () => {
      process.off("exit", release);
      fs.rmSync(file, { force: true });
    };
    process.on("exit", release);
    return { ok: true, release };
  }, "the project's run name lock");
}
