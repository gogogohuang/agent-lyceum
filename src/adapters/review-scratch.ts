import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertRealChain, readRegularFileCappedNoFollow, readRegularFileNoFollow } from "../fs-util.js";
import { canonicalPath, isInside } from "../paths.js";
import type { WakeInput } from "./types.js";

// An explicit launcher grant for one exact Data project, role and immutable
// task. Never interpret prose, a prior Run or the agent's response as consent.
export const reviewScope = (root: string, agent: string, task: Buffer) =>
  createHash("sha256").update(JSON.stringify([root, agent])).update(task).digest("hex");

function gone(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

function identity(dir: string) {
  const st = fs.lstatSync(dir, { bigint: true });
  if (!st.isDirectory() || fs.realpathSync(dir) !== dir) throw Error("Invalid scratch directory");
  return [st.dev, st.ino, st.birthtimeNs].join("-");
}

// The ownership receipt is outside the child's writable directory. Never
// infer ownership from a filename, age, or a stale parent PID alone.
function reap(root: string) {
  for (const file of fs.readdirSync(root)) {
    if (!/^attempt-[a-zA-Z0-9]{6}\.owner$/.test(file)) continue;
    const marker = path.join(root, file);
    const dir = marker.slice(0, -6);
    try {
      const bytes = readRegularFileNoFollow(marker);
      if (!bytes || bytes.length > 512) continue;
      const rec = JSON.parse(bytes.toString());
      // Only reclaim receipts in the exact format we emit. Parsing alone loses duplicate keys.
      const { dir: name, id, parent, group } = rec;
      if (!bytes.equals(Buffer.from(JSON.stringify({ dir: name, id, parent, group })))) continue;
      if (rec.dir !== path.basename(dir) || rec.id !== identity(dir) ||
          ![rec.parent, rec.group].every(p => Number.isSafeInteger(p) && p > 1) ||
          !gone(rec.parent) || !gone(-rec.group)) continue;
      fs.rmSync(dir, { recursive: true });
      fs.unlinkSync(marker);
    } catch { /* Unknown, moved or already cleaned. Preserve ambiguous evidence. */ }
  }
}

export function reviewScratch(input: WakeInput) {
  const { project, agent, policy } = input;
  const run = project.run;
  const grant = process.env.LYCEUM_REVIEW_SCRATCH_SCOPE;
  if (!grant || !policy || project.solo || input.isolated || input.classifyOnly ||
      agent.name === project.lead || run?.layout !== "run" ||
      !["codex","claude-code"].includes(agent.runtime ?? "")) return;
  const root = project.paths.root;
  if (root !== path.join(project.home, "projects", project.name) ||
      run.dir !== path.join(root, "runs", run.id) ||
      input.workDir !== path.join(run.dir, "agents", agent.name)) throw Error("Invalid review scope");
  assertRealChain(project.home, run.dir);
  const task = readRegularFileNoFollow(path.join(run.dir, "task.md"));
  if (!task || !grant.split(",").includes(reviewScope(root, agent.name, task))) return;
  const key = createHash("sha256").update(JSON.stringify([reviewScope(root, agent.name, task),run.id,agent.name])).digest("hex");
  const parent = path.join(root, "review-scratch", key);
  assertRealChain(project.home, parent);
  const forbidden = [project.dir, project.paths.runs, ...Object.values(project.workspaces ?? {}).map(ws => ws.root),
    ...policy.deny, ...policy.readDirs];
  if (forbidden.some(d => isInside(canonicalPath(d), canonicalPath(parent)))) throw Error("Review scratch denied");
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertRealChain(project.home, parent);
  const base = fs.realpathSync(parent);
  reap(base);
  const dir = fs.mkdtempSync(path.join(base, "attempt-"));
  const id = identity(dir);
  const marker = dir + ".owner";
  let receipt: { bytes: Buffer; stat: fs.BigIntStats } | undefined;
  return {
    dir,
    started(group: number) {
      try {
        const bytes = Buffer.from(JSON.stringify({ dir: path.basename(dir), id, parent: process.pid, group }));
        const fd = fs.openSync(marker, "wx", 0o600);
        try {
          fs.writeFileSync(fd, bytes);
          // Capture the file we created, not a later lookup of its name.
          receipt = { bytes, stat: fs.fstatSync(fd, { bigint: true }) };
        } finally { fs.closeSync(fd); }
      } catch { /* Missing receipt prevents automatic reclamation after a crash. */ }
    },
    close() {
      if (identity(dir) !== id) throw Error("Review scratch was replaced");
      fs.rmSync(dir, { recursive: true });
      if (!receipt) return;
      const { bytes, stat } = receipt;
      const current = readRegularFileCappedNoFollow(marker, bytes.length, { singleLink: true });
      if (!current.ok || current.truncated || !current.buf.equals(bytes)) return;
      try {
        const now = fs.lstatSync(marker, { bigint: true });
        if (!now.isFile() || now.nlink !== 1n || now.dev !== stat.dev || now.ino !== stat.ino ||
            now.birthtimeNs !== stat.birthtimeNs || now.ctimeNs !== stat.ctimeNs || now.size !== stat.size) return;
      } catch { return; } // Uncertain ownership: leave the receipt alone.
      fs.unlinkSync(marker);
    },
  };
}
