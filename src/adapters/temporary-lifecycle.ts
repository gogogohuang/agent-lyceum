import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ResolvedProject } from "../config.js";
import { assertRealChain, readRegularFileCappedNoFollow } from "../fs-util.js";
import { isInside } from "../paths.js";
import { scratchCwd } from "../policy.js";
import { toplevel, workspaceRoot } from "../worktree.js";
import type { WakeInput } from "./types.js";

type Prefix = ".invocation-" | ".lyceum-tmp-";

function identity(file: string, directory: boolean) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!(directory ? s.isDirectory() : s.isFile() && s.nlink === 1n) || fs.realpathSync(file) !== file)
    throw Error("Temporary invocation entry changed");
  return [s.dev, s.ino, s.birthtimeNs].join("-");
}

function gone(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

// Receipts live in Data, outside both the checkout and the runtime's temporary directory.
function scope(project: ResolvedProject, agent: string) {
  const { run, home, paths } = project;
  if (process.platform === "win32" || run?.layout !== "run" ||
      paths.root !== path.join(home, "projects", project.name) ||
      run.dir !== path.join(paths.root, "runs", run.id)) return;
  const key = createHash("sha256").update(JSON.stringify([run.dir, agent])).digest("hex");
  const root = path.join(paths.root, "invocation-receipts", key);
  assertRealChain(home, root);
  return root;
}

function matches(marker: string, bytes: string) {
  const read = readRegularFileCappedNoFollow(marker, 8192, { singleLink: true });
  return read.ok && !read.truncated && read.buf.equals(Buffer.from(bytes)) &&
    JSON.parse(bytes).receipt === identity(marker, false);
}

export function privateDirectory(input: WakeInput, parent: string, prefix: Prefix) {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  const id = identity(dir, true);
  let owned: { marker: string; bytes: string } | undefined;
  return {
    dir,
    started(group: number) {
      try {
        const root = scope(input.project, input.agent.name);
        if (!root || input.workDir !== path.join(input.project.run!.dir, "agents", input.agent.name)) return;
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        assertRealChain(input.project.home, root);
        const marker = path.join(fs.realpathSync(root), path.basename(dir) + ".owner");
        const fd = fs.openSync(marker, "wx", 0o600);
        try {
          const st = fs.fstatSync(fd, { bigint: true });
          const receipt = [st.dev, st.ino, st.birthtimeNs].join("-");
          const bytes = JSON.stringify({ dir, id, receipt, parent: process.pid, group });
          fs.writeFileSync(fd, bytes);
          owned = { marker, bytes };
        } finally { fs.closeSync(fd); }
      } catch { /* A missing or incomplete receipt never authorizes restart cleanup. */ }
    },
    close() {
      if (fs.existsSync(dir)) {
        if (identity(dir, true) !== id) throw Error("Temporary directory changed during invocation");
        fs.rmSync(dir, { recursive: true });
      }
      if (owned && matches(owned.marker, owned.bytes)) fs.unlinkSync(owned.marker);
    },
  };
}

// Resolve the expected parent from the resumed Run, never from a path in the receipt.
export function reapInvocationDirectories(project: ResolvedProject) {
  const run = project.run;
  if (run?.layout !== "run") return;
  for (const agent of Object.keys(project.agents)) {
    try {
      const root = scope(project, agent);
      if (!root || !fs.existsSync(root)) continue;
      const base = fs.realpathSync(root);
      const work = path.join(run.dir, "agents", agent);
      for (const file of fs.readdirSync(base)) {
        if (!/^\.(invocation|lyceum-tmp)-[a-zA-Z0-9]{6}\.owner$/.test(file)) continue;
        try {
          const marker = path.join(base, file);
          const read = readRegularFileCappedNoFollow(marker, 8192, { singleLink: true });
          if (!read.ok || read.truncated) continue;
          const { dir, id, receipt, parent, group } = JSON.parse(read.buf.toString());
          const bytes = JSON.stringify({ dir, id, receipt, parent, group });
          if (!matches(marker, bytes) || ![parent, group].every(p => Number.isSafeInteger(p) && p > 1) ||
              !gone(parent) || !gone(-group)) continue;
          let expected = work;
          if (file.startsWith(".lyceum-tmp-")) {
            if (path.dirname(dir) === path.join(fs.realpathSync(work), "cwd")) expected = scratchCwd(work);
            else {
              const workspace = workspaceRoot(project, run.id, agent);
              const relative = path.relative(toplevel(project.dir), fs.realpathSync(project.dir));
              expected = path.join(workspace, relative);
              if (!isInside(workspace, expected)) continue;
            }
          }
          assertRealChain(project.home, expected);
          if (dir !== path.join(fs.realpathSync(expected), file.slice(0, -6)) || identity(dir, true) !== id) continue;
          fs.rmSync(dir, { recursive: true });
          if (matches(marker, bytes)) fs.unlinkSync(marker);
        } catch { /* Incomplete, changed or already reclaimed. Preserve ambiguous entries. */ }
      }
    } catch { /* No confirmed receipt directory for this agent. */ }
  }
}
