import fs from "node:fs";
import path from "node:path";
import { assertName, homePaths, projectPaths } from "./paths.js";
export function initHome(home: string) {
  const projects = homePaths(home).projectsDir;
  fs.mkdirSync(projects, { recursive: true, mode: 0o700 });
  return { home, created: [projects], skipped: [] };
}

export function addProject(home: string, name: string, dir: string, developer: "codex" | "claude-code" = "codex") {
  assertName("project", name);
  const pp = projectPaths(home, name);
  const repo = fs.realpathSync(dir);
  if (!fs.statSync(repo).isDirectory()) throw new Error("Invalid project directory");
  const config = path.join(pp.root, "registration.json");
  fs.mkdirSync(pp.runs, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(pp.shared, "common"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(config, JSON.stringify({ version: 1, dir: repo, developer, reviewer: null, commands: [] }), { flag: "wx", mode: 0o600 });
  return { root: pp.root, config };
}

export function removeProject(home: string, name: string, purge: boolean): string {
  const pp = projectPaths(home, name);
  const index = path.join(pp.root, "registration.json");
  if (!fs.existsSync(index)) throw new Error(`Project "${name}" is not registered.`);
  if (purge) {
    fs.rmSync(pp.root, { recursive: true, force: true });
    return `Removed ${pp.root} (registration and all context).`;
  }
  const dest = `${index}.removed-${Date.now()}`;
  fs.renameSync(index, dest);
  return `Unregistered "${name}". Context kept in ${pp.root} (config renamed to ${path.basename(dest)}). Use --purge to delete it.`;
}
