import fs from "node:fs";
import path from "node:path";

/** A SKILL.md is injected whole into the prompt; cap it so one skill cannot crowd out the task. */
export const MAX_SKILL_BYTES = 16 * 1024;

export interface SkillRoot {
  scope: "project" | "global";
  dir: string;
}
export interface ResolvedSkill {
  name: string;
  scope: SkillRoot["scope"];
  /** `<root>/<name>`: the skill's own folder, so SKILL.md can point at the scripts and references next to it. */
  dir: string;
  file: string;
  text: string;
  truncated: boolean;
}
export interface ResolvedSkills {
  found: ResolvedSkill[];
  /** Requested but not found (or not a usable name), in request order. */
  missing: string[];
}

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** True when `file` really lives under `root`: symlinks are resolved first, so a link cannot lead out of the skill folder. */
function insideRoot(root: string, file: string): boolean {
  try {
    const rel = path.relative(fs.realpathSync(root), fs.realpathSync(file));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Reads at most the cap (plus one byte, to know it was cut), never the whole file. Any failure is "not there". */
function readCapped(root: string, file: string): { text: string; truncated: boolean } | undefined {
  try {
    if (!insideRoot(root, file) || !fs.statSync(file).isFile()) return undefined;
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(MAX_SKILL_BYTES + 1);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n <= MAX_SKILL_BYTES) return { text: buf.subarray(0, n).toString("utf8"), truncated: false };
      // Cut at a character boundary so the text stays valid UTF-8 and still fits the cap.
      let end = MAX_SKILL_BYTES;
      while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
      return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * Find skills by name under `roots`, first root first (the project's own wins over the global one; a later root is only read when
 * the earlier ones had no usable copy). A name that is not a plain folder name, or has no readable SKILL.md inside its root, is
 * reported as missing rather than throwing: a run must not die because a skill moved or became unreadable.
 */
export function resolveSkills(names: readonly string[], roots: readonly SkillRoot[]): ResolvedSkills {
  const found: ResolvedSkill[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    let hit: ResolvedSkill | undefined;
    if (SKILL_NAME.test(name)) {
      for (const r of roots) {
        const file = path.join(r.dir, name, "SKILL.md");
        const read = readCapped(r.dir, file);
        if (read) {
          hit = { name, scope: r.scope, dir: path.join(r.dir, name), file, ...read };
          break;
        }
      }
    }
    if (hit) found.push(hit);
    else missing.push(name);
  }
  return { found, missing };
}
