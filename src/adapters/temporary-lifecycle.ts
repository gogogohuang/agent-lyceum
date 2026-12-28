import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ResolvedProject } from "../config.js";
import { assertRealChain, readRegularFileCappedNoFollow } from "../fs-util.js";
import { pendingReviewScratch } from "./review-scratch.js";
import type { WakeInput } from "./types.js";

type Prefix = ".invocation-" | ".lyceum-tmp-";

function identity(file: string, directory: boolean) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!(directory ? s.isDirectory() : s.isFile() && s.nlink === 1n) || fs.realpathSync(file) !== file)
    throw Error("Temporary invocation entry changed");
  return [s.dev, s.ino, s.birthtimeNs].join("-");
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
  let exposed = false;
  let owned: { marker: string; bytes: string } | undefined;
  return {
    dir,
    started(group: number) {
      exposed = true;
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
    close(interrupted = false) {
      if (interrupted && exposed) return "pending";

      if (fs.existsSync(dir)) {
        if (identity(dir, true) !== id) throw Error("Temporary directory changed during invocation");
        fs.rmSync(dir, { recursive: true });
      }
      if (owned && matches(owned.marker, owned.bytes)) fs.unlinkSync(owned.marker);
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
    try {
      const root = scope(project, agent);
      if (!root || !fs.existsSync(root)) continue;
      for (const file of fs.readdirSync(root)) {
        if (/^\.(invocation|lyceum-tmp)-[a-zA-Z0-9]{6}\.owner$/.test(file)) pending++;
      }
    } catch { pending++; } // Unable to establish an empty scope.
  }
  return pending;
}
