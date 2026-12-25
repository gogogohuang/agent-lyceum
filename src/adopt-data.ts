import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { canonicalPath, isInside } from "./paths.js";
import { loadGlobal, listProjects, resolveProject } from "./config.js";

const receipt = ".lyceum-adoption.json";

// Enumerate the filesystem, never just the tracked paths. Refuse undisclosed external links.
function inventory(root: string, copy?: string, adopted = false) {
  const hash = createHash("sha256");
  let files = 0;
  let bytes = 0;
  function walk(rel: string) {
    const dir = path.join(root, rel);
    for (const name of fs.readdirSync(dir).sort()) {
      const key = path.join(rel, name);
      if (key === receipt && adopted) continue;
      if (key === receipt) throw Error("Source is already managed. Use the existing data Home.");
      const file = path.join(root, key);
      const st = fs.lstatSync(file);
      if (/^projects\/[^/]+\/(lock\.json$|locks\/|\.admit)/.test(key) || name === ".admit")
        throw Error("Project lock detected. Wait for a quiescent Home before adoption.");
      if (st.isDirectory()) {
        hash.update(JSON.stringify([key, "directory"]));
        if (copy) fs.mkdirSync(path.join(copy, key), { mode: 0o700 });
        walk(key);
        continue;
      }
      if (!st.isFile() || name === ".git") throw Error("External link, special file or linked worktree requires inspection. Keep using the original Home.");
      if (/^projects\/[^/]+\/runs\/[^/]+\/state\.json$/.test(key)) {
        const state = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!state?.end_reason || Object.keys(state.active ?? {}).length) throw Error("Unfinished Run. Keep using the original Home.");
      }
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const digest = createHash("sha256");
      try {
        const buf = Buffer.allocUnsafe(65536);
        while (true) {
          const count = fs.readSync(fd, buf, 0, buf.length, null);
          if (!count) break;
          digest.update(buf.subarray(0, count));
        }
      } finally { fs.closeSync(fd); }
      hash.update(JSON.stringify([key, st.size, st.mode & 0o100, digest.digest("hex")]));
      files++;
      bytes += st.size;
      if (copy) {
        const dest = path.join(copy, key);
        fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(dest, st.mode & 0o100 ? 0o700 : 0o600);
      }
    }
  }
  walk("");
  return { digest: hash.digest("hex"), files, bytes };
}

function registrations(root: string) {
  loadGlobal(root);
  const projects = listProjects(root);
  const folder = path.join(root, "projects");
  if (fs.existsSync(folder)) for (const dir of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    if (!projects.some(p => p.name === dir.name)) throw Error("Incomplete project registration.");
    const runs = path.join(folder, dir.name, "runs");
    if (fs.existsSync(runs)) for (const r of fs.readdirSync(runs, { withFileTypes: true })) {
      if (r.isDirectory() && !fs.existsSync(path.join(runs, r.name, "state.json"))) throw Error("Incomplete Run.");
    }
  }
  for (const p of projects) resolveProject(root, p.name);
  return projects;
}

/** A private, explicit snapshot. No live cutover or edit of the source. */
export function adoptData(from: string, to: string, approvedDigest?: string) {
  if (!path.isAbsolute(from) || !path.isAbsolute(to)) throw Error("Supply absolute source and destination.");
  const source = fs.realpathSync(from);
  const dest = canonicalPath(to);
  if (isInside(source, dest) || isInside(dest, source) || fs.lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink())
    throw Error("Choose independent data and configuration paths.");
  const before = inventory(source);
  const projects = registrations(source);
  const report = { ...before, projects: projects.map(p => p.name) };
  if (approvedDigest === undefined) return { ...report, status: "preview" };
  if (before.digest !== approvedDigest) throw Error("Source changed. Preview again.");
  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(parent, ".adoption-"));
  try {
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) {
      const marker = path.join(dest, receipt);
      if (fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile()) {
        const old = JSON.parse(fs.readFileSync(marker, "utf8"));
        if (old.source === source && old.digest === before.digest && inventory(dest, undefined, true).digest === before.digest && JSON.stringify(registrations(dest)) === JSON.stringify(projects))
          return { ...report, status: "already_adopted" };
      }
      throw Error("Destination conflict. Nothing was replaced.");
    }
    if (inventory(source, stage).digest !== before.digest || inventory(stage).digest !== before.digest ||
        JSON.stringify(registrations(stage)) !== JSON.stringify(projects) || inventory(source).digest !== before.digest)
      throw Error("Snapshot mismatch or changed registration. No cutover.");
    fs.writeFileSync(path.join(stage, receipt), JSON.stringify({ source, ...report }), { flag: "wx", mode: 0o600 });
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw Error("Concurrent adoption. Recheck destination.");
    fs.renameSync(stage, dest);
    return { ...report, status: "copied" };
  } finally {
    if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
  }
}
