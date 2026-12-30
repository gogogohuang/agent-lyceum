import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ResolvedProject } from "../config.js";
import { assertRealChain, readRegularFileCappedNoFollow } from "../fs-util.js";
import { pendingReviewScratch } from "./review-scratch.js";
import { isInside } from "../paths.js";
import { leader, runtimeStatus } from "../runtime-ownership.js";
import type { WakeInput } from "./types.js";

type Prefix = ".invocation-" | ".lyceum-tmp-";

function identity(file: string, directory: boolean) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!(directory ? s.isDirectory() : s.isFile() && s.nlink === 1n) || fs.realpathSync(file) !== file)
    throw Error("Temporary invocation entry changed");
  return [s.dev, s.ino, s.birthtimeNs].join("-");
}

// Receipts live in Data, outside both the checkout and the runtime's temporary directory.
type Store = "invocation-allocations" | "invocation-receipts";

function scope(project: ResolvedProject, agent: string, store: Store) {
  const { run, home, paths } = project;
  if (process.platform === "win32" || run?.layout !== "run" ||
      paths.root !== path.join(home, "projects", project.name) ||
      run.dir !== path.join(paths.root, "runs", run.id)) return;
  const key = createHash("sha256").update(JSON.stringify([run.dir, agent])).digest("hex");
  const root = path.join(paths.root, store, key);
  assertRealChain(home, root);
  // Resolve aliases above Data (e.g. macOS /tmp) only after validating the chain.
  return path.join(fs.realpathSync(home), path.relative(home, root));
}

function matches(marker: string, bytes: string) {
  const read = readRegularFileCappedNoFollow(marker, 8192, { singleLink: true });
  return read.ok && !read.truncated && read.buf.equals(Buffer.from(bytes)) &&
    JSON.parse(bytes).receipt === identity(marker, false);
}

function record(input: WakeInput, dir: string, id: string, group?: number, start?: string, allocation?: string) {
  const store = group === undefined ? "invocation-allocations" : "invocation-receipts";
  const root = scope(input.project, input.agent.name, store);
  if (!root || input.workDir !== path.join(input.project.run!.dir, "agents", input.agent.name)) return;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  assertRealChain(fs.realpathSync(input.project.home), root);
  const suffix = group === undefined ? ".pending" : ".owner";
  const marker = path.join(fs.realpathSync(root), path.basename(dir) + suffix);
  const fd = fs.openSync(marker, "wx", 0o600);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const receipt = [st.dev, st.ino, st.birthtimeNs].join("-");
    const body = { dir, id, receipt, parent: process.pid, group, start, allocation, scope: group === undefined ? undefined : path.basename(root) };
    const bytes = group === undefined ? JSON.stringify(body) : sealed(body);
    fs.writeFileSync(fd, bytes);
    return { marker, bytes };
  } finally { fs.closeSync(fd); }
}

// Interrupted children may keep writing. Isolate their files before spawn so
// Git never needs a path exception, even while the worktree is being hashed.
export function soloTemporaryDirectory(input: WakeInput) {
  const { project, agent } = input;
  const workspace = project.workspaces?.[agent.name];
  if (project.solo !== "run" || !workspace || input.policy || input.classifyOnly) return;
  const root = path.join(project.paths.root, "invocation-temp");
  assertRealChain(project.home, root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  assertRealChain(project.home, root);
  const parent = fs.realpathSync(root);
  if ((input.workspace && input.workspace.dir !== workspace.dir) ||
      [workspace.root, project.dir].some(dir => isInside(fs.realpathSync(dir), parent))) {
    throw Error("Cannot isolate Solo temporary directory from checkout");
  }
  return privateDirectory(input, parent, ".lyceum-tmp-");
}

export function privateDirectory(input: WakeInput, parent: string, prefix: Prefix) {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  const id = identity(dir, true);
  // Reserve a separate Data entry before handing the directory to a child.
  // A crash before started(), or loss of the owner receipt, leaves it pending.
  let allocation: ReturnType<typeof record>;
  try { allocation = record(input, dir, id); }
  catch (error) {
    if (identity(dir, true) === id) fs.rmdirSync(dir);
    throw error;
  }
  let inProcess = false;
  let stopped = false;
  let exposed = false;
  let owned: ReturnType<typeof record>;
  return {
    dir,
    started(group: number, observed?: ReturnType<typeof leader>) {
      // An in-process invoker can own scratch without launching a child.
      // A detached child can never have its own parent’s PID.
      inProcess = prefix === ".lyceum-tmp-" && group === process.pid && observed === undefined;
      observed ??= inProcess ? { group, start: `self:${performance.timeOrigin}` } : leader(group);
      exposed = true;
      try {
        const start = typeof observed === "object" && observed.group === group ? observed.start : undefined;
        owned = record(input, dir, id, group, start, allocation && digest(allocation.bytes));
      }
      catch { /* Keep the independent allocation pending. */ }
    },
    stopped(normal: boolean) {
      if (!allocation) return;
      if (!owned) throw Error("Missing runtime owner receipt");
      if (!matches(owned.marker, owned.bytes) || !matches(allocation.marker, allocation.bytes)) throw Error("Runtime receipt changed");
      const marker = owned.marker + (inProcess ? ".released" : ".stopped");
      assertRealChain(fs.realpathSync(input.project.home), path.dirname(marker));
      const fd = fs.openSync(marker, "wx", 0o600);
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        const receipt = [st.dev, st.ino, st.birthtimeNs].join("-");
        fs.writeFileSync(fd, sealed({ receipt, owner: digest(owned.bytes), normal }));
        stopped = true;
      } finally { fs.closeSync(fd); }
    },
    close(interrupted = false) {
      if (interrupted && exposed) {
        // Only the in-process scratch user can release its own lease here.
        // External children require the runner's group-exit callback.
        if (inProcess && owned && !stopped && matches(owned.marker, owned.bytes)) this.stopped(false);
        return "pending";
      }

      if (fs.existsSync(dir)) {
        if (identity(dir, true) !== id) throw Error("Temporary directory changed during invocation");
        fs.rmSync(dir, { recursive: true });
      }
      if (stopped) return;
      for (const entry of [owned, allocation]) {
        if (entry && matches(entry.marker, entry.bytes)) fs.unlinkSync(entry.marker);
      }
    },
  };
}

// A legacy owner receipt confirms allocation only. Even when both recorded
// processes have exited, it cannot establish release by every consumer.
// Count pending receipts without opening or removing any referenced path.
export function pendingInvocationCleanup(project: ResolvedProject): number {
  if (project.run?.layout !== "run") return 0;
  let pending = pendingReviewScratch(project);
  for (const agent of Object.keys(project.agents)) {
    const attempts = new Set<string>();
    let uncertain = false;
    for (const store of ["invocation-allocations", "invocation-receipts"] as const) {
      try {
        const root = scope(project, agent, store);
        if (!root || !fs.existsSync(root)) continue;
        const suffix = store === "invocation-allocations" ? ".pending" : ".owner";
        for (const file of fs.readdirSync(root)) {
          if (!file.endsWith(suffix)) continue;
          const name = file.slice(0, -suffix.length);
          if (attemptName.test(name)) attempts.add(name);
        }
      } catch { uncertain = true; }
    }
    for (const name of attempts) {
      try {
        if (inspect(project, agent, name, false).normal) attempts.delete(name);
      } catch { /* Unknown entries remain pending. */ }
    }
    pending += attempts.size || Number(uncertain);
  }
  return pending;
}

const attemptName = /^\.(invocation|lyceum-tmp)-[a-zA-Z0-9]{6}$/;
const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

function sealed(body: object) {
  return JSON.stringify({ ...body, checksum: digest(JSON.stringify(body)) });
}

function readMarker(file: string) {
  const read = readRegularFileCappedNoFollow(file, 8192, { singleLink: true });
  if (!read.ok || read.truncated) throw Error("missing, unsafe or oversized " + path.basename(file));
  const bytes = read.buf.toString("utf8");
  let data: Record<string, unknown>;
  try { data = JSON.parse(bytes); }
  catch { throw Error("malformed receipt " + path.basename(file)); }
  if (data?.receipt !== identity(file, false) || JSON.stringify(data) !== bytes)
    throw Error("invalid receipt " + path.basename(file));
  return { data, bytes };
}

function inspect(project: ResolvedProject, agent: string, name: string, probe = true) {
  const allocations = scope(project, agent, "invocation-allocations")!;
  const receipts = scope(project, agent, "invocation-receipts")!;
  const pending = readMarker(path.join(allocations, name + ".pending"));
  const file = path.join(receipts, name + ".owner");
  const owner = readMarker(file);
  const { dir, id, receipt, parent, group, start, allocation } = owner.data;
  if (typeof dir !== "string" || !path.isAbsolute(dir) || path.basename(dir) !== name ||
      typeof id !== "string" || !id || typeof parent !== "number" || !Number.isSafeInteger(parent) || parent <= 0 ||
      typeof group !== "number" || !Number.isSafeInteger(group) || group <= 1 || group > 2147483647 ||
      pending.bytes !== JSON.stringify({ dir, id, receipt: pending.data.receipt, parent }) ||
      allocation !== digest(pending.bytes) ||
      owner.bytes !== sealed({ dir, id, receipt, parent, group, start, allocation, scope: path.basename(receipts) }))
    throw Error("legacy, damaged or mismatched owner receipt");
  if (typeof start !== "string" || !start) throw Error("missing runtime start time");
  const self = start.startsWith("self:");
  if (self && (parent !== group || !name.startsWith(".lyceum-tmp-"))) throw Error("invalid scratch owner");
  const stop = file + (self ? ".released" : ".stopped");
  if (fs.lstatSync(file + (self ? ".stopped" : ".released"), { throwIfNoEntry: false }))
    throw Error("mismatched release receipt");
  if (fs.lstatSync(stop, { throwIfNoEntry: false })) {
    const record = readMarker(stop);
    const normal = record.data.normal;
    if (typeof normal !== "boolean" ||
        record.bytes !== sealed({ receipt: record.data.receipt, owner: digest(owner.bytes), normal }))
      throw Error("invalid stop receipt");
    return { normal, group, status: "stopped" };
  }
  if (self) throw Error("in-process scratch has not been released");
  return { normal: false, group, status: probe ? runtimeStatus(group, start) : "unknown" };
}

export function assertRuntimeStopped(project: ResolvedProject) {
  if (project.run?.layout !== "run" || process.platform === "win32") return;
  for (const agent of Object.keys(project.agents)) {
    try {
      const names = new Set<string>();
      for (const store of ["invocation-allocations", "invocation-receipts"] as const) {
        const root = scope(project, agent, store);
        if (!root) throw Error("invalid runtime receipt scope");
        if (!fs.lstatSync(root, { throwIfNoEntry: false })) continue;
        for (const file of fs.readdirSync(root)) {
          const name = file.replace(store === "invocation-allocations" ? /\.pending$/ : /\.owner(?:\.(?:stopped|released))?$/, "");
          if (name === file || !attemptName.test(name)) throw Error("unexpected receipt entry");
          names.add(name);
        }
      }
      // If both stores were lost, a control directory still witnesses an invocation.
      const controls = path.join(project.run.dir, "agents", agent);
      assertRealChain(project.home, controls, "runtime control directory");
      if (fs.lstatSync(controls, { throwIfNoEntry: false })) {
        for (const file of fs.readdirSync(controls)) {
          if (file.startsWith(".invocation-") && attemptName.test(file)) names.add(file);
        }
      }
      for (const name of names) {
        const { group, status } = inspect(project, agent, name);
        if (status === "running") throw Error(`Runtime PID ${group} or its group is running. Wait for the group to exit, then retry resume.`);
        if (status !== "stopped") throw Error(`PID ${group} identity changed or group unavailable`);
      }
    } catch (error) {
      throw Error(`Cannot confirm runtime stopped for ${agent}. Workspace retained. ${(error as Error).message}`);
    }
  }
}
