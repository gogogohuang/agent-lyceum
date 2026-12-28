import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertRealChain, readRegularFileCappedNoFollow, readRegularFileNoFollow } from "../fs-util.js";
import { canonicalPath, isInside } from "../paths.js";
import { TASK_FILE_MAX } from "../task.js";
import type { WakeInput } from "./types.js";

// An explicit launcher grant for one exact Data project, role and immutable
// task. Never interpret prose, a prior Run or the agent's response as consent.
export const reviewScope = (root: string, agent: string, task: Buffer) =>
  createHash("sha256").update(JSON.stringify([root, agent])).update(task).digest("hex");

function identity(dir: string) {
  const st = fs.lstatSync(dir, { bigint: true });
  if (!st.isDirectory() || fs.realpathSync(dir) !== dir) throw Error("Invalid scratch directory");
  return [st.dev, st.ino, st.birthtimeNs].join("-");
}

function scratchParent(root: string, runId: string, agent: string, task: Buffer) {
  const key = createHash("sha256").update(JSON.stringify([reviewScope(root, agent, task), runId, agent])).digest("hex");
  return path.join(root, "review-scratch", key);
}

// An owner receipt records allocation, never release by every consumer.
// Count each attempt once, even if the launcher died before writing its receipt.
export function pendingReviewScratch(project: WakeInput["project"]): number {
  const { run, home, paths: { root } } = project;
  if (run?.layout !== "run" || root !== path.join(home, "projects", project.name) ||
      run.dir !== path.join(root, "runs", run.id)) return 0;
  let pending = 0;
  try {
    const base = path.join(root, "review-scratch");
    assertRealChain(home, base);
    if (!fs.existsSync(base)) return 0;
    assertRealChain(home, run.dir);
    const task = readRegularFileCappedNoFollow(path.join(run.dir, "task.md"), TASK_FILE_MAX);
    if (!task.ok || task.truncated) return 1;
    for (const agent of Object.keys(project.agents)) {
      const parent = scratchParent(root, run.id, agent, task.buf);
      assertRealChain(home, parent);
      if (!fs.existsSync(parent)) continue;
      const attempts = new Set<string>();
      for (const file of fs.readdirSync(parent)) {
        if (/^attempt-[a-zA-Z0-9]{6}(?:\.owner)?$/.test(file)) attempts.add(file.replace(/\.owner$/, ""));
      }
      pending += attempts.size;
    }
  } catch { pending++; } // Cannot establish that this scope is empty.
  return pending;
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
  const parent = scratchParent(root, run.id, agent.name, task);
  assertRealChain(project.home, parent);
  const forbidden = [project.dir, project.paths.runs, ...Object.values(project.workspaces ?? {}).map(ws => ws.root),
    ...policy.deny, ...policy.readDirs];
  if (forbidden.some(d => isInside(canonicalPath(d), canonicalPath(parent)))) throw Error("Review scratch denied");
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertRealChain(project.home, parent);
  const base = fs.realpathSync(parent);
  const dir = fs.mkdtempSync(path.join(base, "attempt-"));
  const id = identity(dir);
  const marker = dir + ".owner";
  let exposed = false;
  let receipt: { bytes: Buffer; stat: fs.BigIntStats } | undefined;
  return {
    dir,
    started(group: number) {
      exposed = true;
      try {
        const bytes = Buffer.from(JSON.stringify({ dir: path.basename(dir), id, parent: process.pid, group }));
        const fd = fs.openSync(marker, "wx", 0o600);
        try {
          fs.writeFileSync(fd, bytes);
          // Capture the file we created, not a later lookup of its name.
          receipt = { bytes, stat: fs.fstatSync(fd, { bigint: true }) };
        } finally { fs.closeSync(fd); }
      } catch { /* The directory itself remains visible to the pending check. */ }
    },
    close(interrupted = false) {
      if (interrupted && exposed) return "pending";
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
