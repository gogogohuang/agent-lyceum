import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Resolve a path from a config file: expand `~`, then resolve relative to `base`. */
export function absPath(p: string, base: string): string {
  return path.resolve(base, expandHome(p));
}

/** Expand `$VAR` / `${VAR}` from the environment. An unset variable is an error, never an empty string (that would turn `$ROOT/x` into `/x`). */
export function expandEnv(p: string, env: NodeJS.ProcessEnv = process.env): string {
  return p.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (_m, a: string | undefined, b: string | undefined) => {
    const name = (a ?? b) as string;
    const v = env[name];
    if (v === undefined || v === "") throw new Error(`Environment variable ${name} is not set (used in path "${p}").`);
    return v;
  });
}

/** Like absPath, for paths written in config files: `$VAR` / `${VAR}` and `~` are expanded, so one synced config works on machines with different layouts. */
export function configPath(p: string, base: string, env: NodeJS.ProcessEnv = process.env): string {
  return absPath(expandEnv(p, env), base);
}

export class PathUsageError extends Error {}

function resolveV1Root(raw: string): string {
  // Preserve link/.. through home expansion so we can compare both destinations.
  const expanded = raw.replace(/^~(?=$|\/)/, () => os.homedir());
  const resolved = path.resolve(expanded);
  const root = path.parse(expanded).root;
  const parts = expanded.slice(root.length).split(path.sep === "\\" ? /[\\/]/ : "/");
  if (!parts.includes("..")) return resolved;

  let current = path.resolve(root);
  for (const part of parts) {
    current = part === ".." ? path.dirname(canonicalPath(current)) : path.join(current, part);
  }
  if (canonicalPath(current) !== canonicalPath(resolved)) {
    throw new PathUsageError(`Ambiguous symlink/.. in Config or Data root: ${raw}`);
  }
  return resolved;
}

export function configRoot(): string {
  return resolveV1Root(process.env.AGENT_LYCEUM_CONFIG_HOME || path.join(os.homedir(), ".config", "agent-lyceum"));
}

export function resolveHome(opt?: string): string {
  if (opt !== undefined && opt.trim() === "") throw new Error("--home must not be blank.");
  const data = path.join(os.homedir(), ".local", "share", "agent-lyceum");
  const root = resolveV1Root(opt ?? (process.env.AGENT_LYCEUM_DATA_HOME || data));
  const config = configRoot();
  const overlaps = (a: string, b: string) => isInside(a, b) || isInside(b, a);
  const conflict = (a: string, b: string) => overlaps(a, b) || overlaps(canonicalPath(a), canonicalPath(b));
  if (conflict(root, config)) throw new Error("Config and Data must be separate directories.");
  for (const old of [path.join(os.homedir(), "agent-lyceum-config"), process.env.AGENT_LYCEUM_HOME]) {
    if (!old) continue;
    const legacy = path.resolve(expandHome(old));
    if (conflict(legacy, root) || conflict(legacy, config)) throw new Error("Keep v1 directories separate from the legacy Home.");
  }
  return root;
}

export function assertName(kind: string, name: string): void {
  if (!NAME_RE.test(name)) {
    throw new Error(`Invalid ${kind} name "${name}": use letters, digits, "-" or "_" (must not start with "-" or "_").`);
  }
}

export function projectWorktrees(project: {home: string; name: string; paths: {root: string}}): string {
  return path.join(project.home, "worktrees", project.name);
}

export interface HomePaths {
  home: string;
  globalConfig: string;
  globalAgentsDir: string;
  /** Skills every project may use: `<home>/skills/<name>/SKILL.md`. */
  globalSkillsDir: string;
  projectsDir: string;
}

export function homePaths(home: string): HomePaths {
  const settings = configRoot();
  return {
    home,
    globalConfig: path.join(settings, "preferences.yaml"),
    globalAgentsDir: path.join(settings, "agents"),
    globalSkillsDir: path.join(settings, "skills"),
    projectsDir: path.join(home, "projects"),
  };
}

export interface ProjectPaths {
  root: string;
  config: string;
  agentsDir: string;
  /** This project's skills: `<project>/skills/<name>/SKILL.md`; they win over a global skill of the same name. */
  skillsDir: string;
  shared: string;
  inboxRoot: string;
  outboxRoot: string;
  runs: string;
  /** Per-task memory: <taskMemory>/<run-id>/<agent>. Never shared between runs. */
  taskMemory: string;
}

export function projectPaths(home: string, project: string): ProjectPaths {
  const root = path.join(home, "projects", project);
  const shared = path.join(root, "shared");
  const settings = path.join(configRoot(), "projects", project);
  return {
    root,
    config: path.join(settings, "project.yaml"),
    agentsDir: path.join(settings, "agents"),
    skillsDir: path.join(settings, "skills"),
    shared,
    inboxRoot: path.join(shared, "inbox"),
    outboxRoot: path.join(shared, "outbox"),
    runs: path.join(root, "runs"),
    taskMemory: path.join(root, "task-memory"),
  };
}

/** True when a relative path leaves its base: it is `..`, starts with a `..` segment, or is absolute. A name like `..x` is not an escape. */
export function escapesParent(rel: string, sep: string = path.sep): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || path.isAbsolute(rel);
}

/** True when `child` is `parent` or inside it. */
export function isInside(parent: string, child: string): boolean {
  return !escapesParent(path.relative(parent, child));
}

/**
 * `p` with symlinks resolved as far as it exists: the real path of its deepest existing ancestor plus the rest. A path that does not exist
 * yet (a directory about to be made) still compares equal to the same place reached through a symlink.
 */
export function canonicalPath(p: string): string {
  const abs = path.resolve(p);
  const rest: string[] = [];
  let head = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...rest);
    } catch (error) {
      // A dangling link is an existing entry, not a missing path component.
      if (fs.lstatSync(head, { throwIfNoEntry: false })?.isSymbolicLink()) throw error;
      const up = path.dirname(head);
      if (up === head) return abs;
      rest.unshift(path.basename(head));
      head = up;
    }
  }
}
