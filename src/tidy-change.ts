import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ResolvedProject } from "./config.js";
import { sha256Of } from "./context-manifest.js";
import { assertRealChain } from "./decision-log.js";
import { readRegularFileNoFollow } from "./fs-util.js";
import { canonicalPath, configRoot, isInside } from "./paths.js";
import { recordsKindDir } from "./policy.js";

export interface Target { agent?: string; skill?: string }
export interface Change { file: string; before: string | null; after: string | null }

function guard(p: ResolvedProject, dir: string) {
  const skill = path.dirname(dir) === p.paths.skillsDir;
  assertRealChain(skill ? configRoot() : p.home, dir, "tidy");
  if ((!skill && !isInside(p.paths.root, dir)) || isInside(canonicalPath(p.dir), canonicalPath(dir)) ||
      Object.values(p.agents).some((a) => a.memory.global && isInside(canonicalPath(a.memory.global), canonicalPath(dir)))) {
    throw new Error("Unsafe tidy directory: " + dir);
  }
}

export function targetFiles(p: ResolvedProject, { agent, skill }: Target) {
  if (skill && !agent && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(skill)) {
    const dir = path.join(p.paths.skillsDir, skill);
    guard(p, dir);
    return [path.join(dir, "SKILL.md")];
  }
  const dir = agent && p.agents[agent]?.memory.project;
  if (!dir || skill || dir === p.paths.root || [p.paths.skillsDir, p.paths.shared, p.paths.runs, historyDir(p)].some((root) => isInside(root, dir))) {
    throw new Error("Choose one configured project memory (--agent) or a plain --skill name");
  }
  guard(p, dir);
  return ["reviewed.md", "MEMORY.md"].map((n) => path.join(dir, n));
}

export function current(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  const bytes = stat.isFile() && stat.nlink === 1 && readRegularFileNoFollow(file);
  if (!bytes || !Buffer.from(bytes.toString()).equals(bytes)) throw new Error("Unsafe tidy file: " + file);
  return bytes.toString();
}

function put(p: ResolvedProject, c: Change) {
  const dir = path.dirname(c.file);
  guard(p, dir);
  if (current(c.file) !== c.before) throw new Error("Conflict: " + c.file);
  if (c.after === null) return fs.unlinkSync(c.file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, "." + randomUUID());
  fs.writeFileSync(tmp, c.after, { flag: "wx", mode: 0o600 });
  try {
    if (c.before === null) fs.linkSync(tmp, c.file);
    else fs.renameSync(tmp, c.file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const historyDir = (p: ResolvedProject) => path.join(p.paths.root, "tidy-history");
const reverse = (c: Change): Change => ({ file: c.file, before: c.after, after: c.before });
export const version = (s: string | null) => s === null ? null : sha256Of(s);

export function commitChanges(p: ResolvedProject, target: Target, changes: Change[], details: object, undoOf?: string) {
  const dir = historyDir(p);
  guard(p, dir);
  const allowed = targetFiles(p, target);
  if (!changes.length || changes.some((c) => !allowed.includes(c.file))) throw new Error("Invalid tidy targets");
  const snapshot = JSON.stringify({ project: p.name, at: new Date().toISOString(), target, details, changes, undoOf }, null, 2);
  const id = sha256Of(snapshot);
  const file = path.join(dir, id + ".json");
  put(p, { file, before: null, after: snapshot });
  const done: Change[] = [];
  try {
    for (const c of changes) {
      put(p, c);
      done.push(c);
      if (current(c.file) !== c.after) throw new Error("Read-back verification failed: " + c.file);
    }
    put(p, { file: file + ".result", before: null, after: "verified" });
    return { id, file, verification: "verified", undoOf };
  } catch (error) {
    const failures: string[] = [];
    for (const c of done.reverse()) {
      try { put(p, reverse(c)); } catch { failures.push(c.file); }
    }
    const reason = failures.length ? "rollback conflict: " + failures.join(", ") : "rolled back";
    put(p, { file: file + ".result", before: null, after: reason });
    throw new Error(`${error} (${reason}, ${id})`);
  }
}

export function undoReuse(p: ResolvedProject, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid tidy history ID");
  guard(p, historyDir(p));
  const raw = current(path.join(historyDir(p), id + ".json"));
  if (!raw || sha256Of(raw) !== id) throw new Error("Missing or changed tidy snapshot");
  const { project, target, changes } = JSON.parse(raw) as { project: string; target: Target; changes: Change[] };
  const allowed = targetFiles(p, target);
  if (project !== p.name || changes.some((c) => !allowed.includes(c.file))) throw new Error("Target changed");
  const restore = changes.filter((c) => current(c.file) !== c.before).map(reverse);
  if (restore.some((c) => current(c.file) !== c.before)) throw new Error("Conflict: target changed since tidy");
  return restore.length ? commitChanges(p, target, restore, {}, id) : { verification: "already restored" };
}

// Source records survive undo. Never replace an occupied record, even on retry.
export function retainDecision(p: ResolvedProject, id: string, text: string) {
  if (!/^decisions\/[a-z0-9-]+$/.test(id)) throw new Error("Invalid decision id");
  const file = path.join(recordsKindDir(p, "decisions"), path.basename(id) + ".md");
  put(p, { file, before: null, after: text });
  if (current(file) !== text) throw new Error("Record verification failed");
}
