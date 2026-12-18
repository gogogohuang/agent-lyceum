import fs from "node:fs";
import path from "node:path";

/** A SKILL.md is injected whole into the prompt; cap it so one skill cannot crowd out the task. */
export const MAX_SKILL_BYTES = 16 * 1024;

export interface SkillRoot {
  /** Discovery only. Explicit task and persona names still resolve normally. */
  discover?: (name: string) => boolean;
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

/** True when `target` really lives under `root`: symlinks are resolved first, so a link cannot lead out of the skill folder. */
function insideRoot(root: string, target: string): boolean {
  try {
    const rel = path.relative(fs.realpathSync(root), fs.realpathSync(target));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Cuts `text` so its UTF-8 form fits `max` bytes (bad bytes decode to a 3-byte replacement character, so the bytes read are not the bytes kept). */
function fitBytes(text: string, max: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(text, "utf8") <= max) return { text, cut: false };
  let out = text;
  while (Buffer.byteLength(out, "utf8") > max) out = out.slice(0, Math.floor(out.length * 0.9));
  return { text: out, cut: true };
}

/** Reads at most the cap (plus one byte, to know it was cut), never the whole file. Any failure is "not there". */
function readCapped(root: string, file: string): { text: string; truncated: boolean } | undefined {
  try {
    // Both the folder and the file: a folder that links out must not be rescued by a SKILL.md that links back in.
    if (!insideRoot(root, path.dirname(file)) || !insideRoot(root, file) || !fs.statSync(file).isFile()) return undefined;
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(MAX_SKILL_BYTES + 1);
      let n = 0;
      // A read may return less than asked: keep going until the buffer is full or the file ends.
      for (let got = 1; got > 0 && n < buf.length; n += got) got = fs.readSync(fd, buf, n, buf.length - n, n);
      const over = n > MAX_SKILL_BYTES;
      // Cut at a character boundary so the text stays valid UTF-8.
      let end = Math.min(n, MAX_SKILL_BYTES);
      if (over) while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
      const fit = fitBytes(buf.subarray(0, end).toString("utf8"), MAX_SKILL_BYTES);
      return { text: fit.text, truncated: over || fit.cut };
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
