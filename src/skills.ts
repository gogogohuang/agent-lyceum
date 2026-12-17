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

function readCapped(file: string): { text: string; truncated: boolean } | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile()) return undefined;
  const buf = fs.readFileSync(file);
  if (buf.length <= MAX_SKILL_BYTES) return { text: buf.toString("utf8"), truncated: false };
  // Cut at a character boundary so the text stays valid UTF-8 and still fits the cap.
  let end = MAX_SKILL_BYTES;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

/**
 * Find skills by name under `roots`, first root first (the project's own wins over the global one). A name that is not a plain
 * folder name, or has no SKILL.md, is reported as missing rather than throwing: a run must not die because a skill moved.
 */
export function resolveSkills(names: readonly string[], roots: readonly SkillRoot[]): ResolvedSkills {
  const found: ResolvedSkill[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    const hit = SKILL_NAME.test(name)
      ? roots.map((r) => ({ r, file: path.join(r.dir, name, "SKILL.md") })).map((c) => ({ ...c, read: readCapped(c.file) })).find((c) => c.read)
      : undefined;
    if (!hit?.read) missing.push(name);
    else found.push({ name, scope: hit.r.scope, dir: path.join(hit.r.dir, name), file: hit.file, text: hit.read.text, truncated: hit.read.truncated });
  }
  return { found, missing };
}
