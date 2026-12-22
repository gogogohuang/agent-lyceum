import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** How to start the CLI: `execPath [...args, "--home", home, ...argv]`. `args` carries the script and any loader flags (tsx in dev). */
export type CliLauncher = { execPath: string; args: readonly string[] };

export type ShortResult = { exit: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean };

const OUT_CAP = 1_000_000;
const TAIL_BYTES = 20_000;
const KILL_GRACE_MS = 2000;
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function runShort(cli: CliLauncher, home: string, argv: string[], opts: { cwd: string; timeoutMs: number }): Promise<ShortResult> {
  return new Promise((resolve) => {
    const child = spawn(cli.execPath, [...cli.args, "--home", home, ...argv], { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env, detached: process.platform !== "win32" });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    const take = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString("utf8");
      if (next.length <= OUT_CAP) return next;
      truncated = true;
      return next.slice(0, OUT_CAP);
    };
    child.stdout.on("data", (c: Buffer) => {
      stdout = take(stdout, c);
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr = take(stderr, c);
    });
    let killTimer: NodeJS.Timeout | undefined;
    // The child leads its own process group, so signalling -pid also reaches grandchildren that may hold the pipes.
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        // already gone
      }
    };
    let done = false;
    const finish = (exit: number | null, signal: string | null, extra = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ exit, signal, stdout, stderr: stderr + extra, timedOut, truncated });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        killGroup("SIGKILL");
        finish(null, "SIGKILL");
      }, KILL_GRACE_MS);
    }, opts.timeoutMs);
    child.on("exit", (code, signal) => {
      if (!timedOut) return; // normal case: wait for "close" so all output is read
      killGroup("SIGKILL");
      finish(code, signal);
    });
    child.on("error", (e) => finish(null, null, e.message));
    child.on("close", (code, signal) => finish(code, signal));
  });
}

export type JobRecord = { id: string; command: string; argv: string[]; cwd: string; started_at: string; pid: number };
export type JobView = JobRecord & { state: "running" | "ended" | "lost"; exit?: number | null; signal?: string | null; ended_at?: string };

/** Runs the real command and writes `exit.json` when it ends. Passed to `node -e`, so no extra file has to be found at runtime. */
const WRAPPER = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const dir = process.argv[1];
const spec = JSON.parse(fs.readFileSync(path.join(dir, "spec.json"), "utf8"));
const done = (exit, signal) => fs.writeFileSync(path.join(dir, "exit.json"), JSON.stringify({ exit, signal, ended_at: new Date().toISOString() }));
const child = spawn(spec.execPath, spec.args, { cwd: spec.cwd, stdio: "inherit" });
child.on("error", (e) => { fs.appendFileSync(path.join(dir, "out.log"), String(e.message) + "\\n"); done(127, null); });
child.on("exit", (code, signal) => done(code, signal));
`;

export function startJob(cli: CliLauncher, home: string, jobsDir: string, command: string, argv: string[], cwd: string): JobRecord {
  const id = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const dir = path.join(jobsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "spec.json"), JSON.stringify({ execPath: cli.execPath, args: [...cli.args, "--home", home, ...argv], cwd }));
  const log = fs.openSync(path.join(dir, "out.log"), "a");
  const child = spawn(process.execPath, ["-e", WRAPPER, dir], { cwd, detached: true, stdio: ["ignore", log, log], env: process.env });
  fs.closeSync(log);
  child.on("error", (e) => {
    try {
      fs.appendFileSync(path.join(dir, "out.log"), `${e.message}\n`);
      fs.writeFileSync(path.join(dir, "exit.json"), JSON.stringify({ exit: 127, signal: null, ended_at: new Date().toISOString() }));
    } catch {
      // job dir removed meanwhile
    }
  });
  child.unref();
  const record: JobRecord = { id, command, argv, cwd, started_at: new Date().toISOString(), pid: child.pid ?? 0 };
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(record));
  return record;
}

function alive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function view(dir: string): JobView | undefined {
  let record: JobRecord;
  try {
    record = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")) as JobRecord;
  } catch {
    return undefined;
  }
  if (typeof record?.id !== "string" || typeof record.started_at !== "string") return undefined;
  try {
    const ended = JSON.parse(fs.readFileSync(path.join(dir, "exit.json"), "utf8")) as { exit: number | null; signal: string | null; ended_at: string };
    return { ...record, state: "ended", exit: ended.exit, signal: ended.signal, ended_at: ended.ended_at };
  } catch {
    return { ...record, state: alive(record.pid) ? "running" : "lost" };
  }
}

export function listJobs(jobsDir: string, limit = 50): JobView[] {
  let names: string[];
  try {
    names = fs.readdirSync(jobsDir);
  } catch {
    return [];
  }
  const jobs = names.filter((n) => ID_RE.test(n)).flatMap((n) => view(path.join(jobsDir, n)) ?? []);
  return jobs.sort((a, b) => b.started_at.localeCompare(a.started_at)).slice(0, limit);
}

export type Utf8Gap = { at: number; source: number };

export function readJob(jobsDir: string, id: string): (JobView & { tail: string; truncated: boolean; lineStart: boolean; byteStart: number; gaps: Utf8Gap[] }) | undefined {
  if (!ID_RE.test(id)) return undefined;
  const dir = path.join(jobsDir, id);
  const found = view(dir);
  if (!found) return undefined;
  const tail = tailOf(path.join(dir, "out.log"));
  return { ...found, tail: tail.text, truncated: tail.truncated, lineStart: tail.lineStart, byteStart: tail.byteStart, gaps: tail.gaps };
}

function tailOf(file: string): { text: string; truncated: boolean; lineStart: boolean; byteStart: number; gaps: Utf8Gap[] } {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      let lineStart = true;
      if (start > 0) {
        const prev = Buffer.alloc(1);
        const n = fs.readSync(fd, prev, 0, 1, start - 1);
        lineStart = n === 1 && prev[0] === 0x0a;
      }
      const text = buf.toString("utf8");
      return { text, truncated: start > 0, lineStart, byteStart: start, gaps: utf8Gaps(buf) };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { text: "", truncated: false, lineStart: true, byteStart: 0, gaps: [] };
  }
}

/** File bytes each U+FFFD replaced, when that run is not U+FFFD's own 3-byte encoding. One pass over the raw bytes. */
function utf8Gaps(buf: Buffer): Utf8Gap[] {
  const gaps: Utf8Gap[] = [];
  let at = 0;
  let point = 0;
  let seen = 0;
  let needed = 0;
  let lower = 0x80;
  let upper = 0xbf;
  const emit = (code: number, source: number): void => {
    if (code === 0xfffd && source !== 3) gaps.push({ at, source });
    at += code > 0xffff ? 2 : 1;
  };
  const reset = (): void => {
    point = 0;
    seen = 0;
    needed = 0;
    lower = 0x80;
    upper = 0xbf;
  };
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i];
    if (byte === undefined) break;
    if (needed !== 0) {
      if (byte >= lower && byte <= upper) {
        lower = 0x80;
        upper = 0xbf;
        point = (point << 6) | (byte & 0x3f);
        seen += 1;
        if (seen === needed) {
          const code = point;
          const source = seen;
          reset();
          emit(code, source);
        }
        continue;
      }
      const source = seen;
      reset();
      emit(0xfffd, source);
      i -= 1;
      continue;
    }
    if (byte <= 0x7f) {
      emit(byte, 1);
      continue;
    }
    const lead = utf8Lead(byte);
    if (lead === undefined) {
      emit(0xfffd, 1);
      continue;
    }
    point = lead.point;
    seen = 1;
    needed = lead.needed;
    lower = lead.lower;
    upper = lead.upper;
  }
  if (needed !== 0) emit(0xfffd, seen);
  return gaps;
}

function utf8Lead(byte: number): { point: number; needed: number; lower: number; upper: number } | undefined {
  if (byte >= 0xc2 && byte <= 0xdf) return { point: byte & 0x1f, needed: 2, lower: 0x80, upper: 0xbf };
  if (byte === 0xe0) return { point: byte & 0x0f, needed: 3, lower: 0xa0, upper: 0xbf };
  if (byte >= 0xe1 && byte <= 0xec) return { point: byte & 0x0f, needed: 3, lower: 0x80, upper: 0xbf };
  if (byte === 0xed) return { point: byte & 0x0f, needed: 3, lower: 0x80, upper: 0x9f };
  if (byte >= 0xee && byte <= 0xef) return { point: byte & 0x0f, needed: 3, lower: 0x80, upper: 0xbf };
  if (byte === 0xf0) return { point: byte & 0x07, needed: 4, lower: 0x90, upper: 0xbf };
  if (byte >= 0xf1 && byte <= 0xf3) return { point: byte & 0x07, needed: 4, lower: 0x80, upper: 0xbf };
  if (byte === 0xf4) return { point: byte & 0x07, needed: 4, lower: 0x80, upper: 0x8f };
  return undefined;
}

/** Select before pagination so unrelated jobs cannot evict a project's latest tidy. */
export function projectTidyJobs(jobsDir: string): JobView[] {
  const latest = new Map<string, JobView>();
  for (const job of listJobs(jobsDir, Infinity)) {
    const args = job.argv;
    if (job.command !== "tidy" || !Array.isArray(args) || args[0] !== "tidy" || args[1] !== "-p" || !args[2]) continue;
    if (args.includes("--dry-run") || args.includes("--undo") || (args.includes("--layer") && args[args.indexOf("--layer") + 1] === "global")) continue;
    const prior = latest.get(args[2]);
    if (!prior || (prior.state !== "running" && job.state === "running")) latest.set(args[2], job);
  }
  return [...latest.values()];
}
