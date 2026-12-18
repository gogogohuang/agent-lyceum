import { parse } from "yaml";
import { z } from "zod";
import { NAME_RE } from "./paths.js";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import fs from "node:fs";
import path from "node:path";

/** A SKILL.md is injected whole into the prompt; cap it so one skill cannot crowd out the task. */
export const MAX_SKILL_BYTES = 16 * 1024;

export interface SkillRoot {
  project?: string;
  reviewer?: string;
  unsafe?: boolean;
  warnings?: string[];
  scope: "project" | "global";
  dir: string;
}
export interface ResolvedSkill {
  summary: string;
  keywords: string[];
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

const names = z.array(z.string().regex(NAME_RE)).max(128);
const header = z.object({
  name: z.string().optional(),
  description: z.string().trim().min(1).optional(),
  license: z.string().optional(),
  compatibility: z.string().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  "allowed-tools": z.string().optional(),
  lyceum: z.object({
    projects: names.min(1).optional(),
    reviewers: names.optional(),
    keywords: z.array(z.string().trim().min(2).max(100)).min(1).max(64).optional(),
  }).strict().optional(),
}).strict();

function metadata(text: string, root: SkillRoot) {
  const trimmed = text.trim();
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(trimmed);
  if (!block && /^---(?:\s|$)/.test(trimmed)) throw Error();
  const meta = header.parse(block ? parse(block[1]!, { maxAliasCount: 0 }) : {});
  const policy = meta.lyceum;
  if (policy?.projects && (!root.project || !policy.projects.includes(root.project))) return;
  if (root.reviewer !== undefined && !policy?.reviewers?.includes(root.reviewer)) return;
  const body = trimmed.slice(block?.[0].length ?? 0).trim();
  return { summary: (meta.description ?? body.split(/\n\s*\n/, 1)[0]!).slice(0, 512), keywords: policy?.keywords ?? [] };
}

/** Cuts `text` so its UTF-8 form fits `max` bytes (bad bytes decode to a 3-byte replacement character, so the bytes read are not the bytes kept). */
function fitBytes(text: string, max: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(text, "utf8") <= max) return { text, cut: false };
  let out = text;
  while (Buffer.byteLength(out, "utf8") > max) out = out.slice(0, Math.floor(out.length * 0.9));
  return { text: out, cut: true };
}

function readCapped(file: string) {
  const read = readRegularFileCappedNoFollow(file, MAX_SKILL_BYTES + 1, { singleLink: true });
  if (!read.ok) return;
  const over = read.buf.length > MAX_SKILL_BYTES;
  let end = Math.min(read.buf.length, MAX_SKILL_BYTES);
  if (over) while (end > 0 && (read.buf[end]! & 0xc0) === 0x80) end--;
  const fit = fitBytes(read.buf.subarray(0, end).toString("utf8"), MAX_SKILL_BYTES);
  return { text: fit.text, truncated: over || fit.cut };
}

/**
 * Find skills by name under `roots`, first root first (the project's own wins over the global one; a later root is only read when
 * the earlier ones had no entry for the name). A name that is not a plain folder name, or has no readable SKILL.md inside its root, is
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
    if (NAME_RE.test(name)) {
      for (const r of roots) {
        if (r.unsafe) break;
        const dir = path.join(r.dir, name);
        const file = path.join(dir, "SKILL.md");
        try {
          // Presence shadows lower layers even if the local copy is invalid or denied.
          if (!fs.lstatSync(dir, { throwIfNoEntry: false })) continue;
          if (!isRealDir(r.dir) || !isRealDir(dir)) throw Error();
          // Reject case aliases before reading. A present local alias still shadows lower roots.
          if (path.basename(fs.realpathSync.native(dir)) !== name) break;
          const read = readCapped(file);
          if (!read) throw Error();
          const meta = metadata(read.text, r);
          if (meta) hit = { name, scope: r.scope, dir, file, ...read, ...meta };
        } catch {
          r.warnings?.push("Invalid or unreadable " + r.scope + " SKILL.md");
        }
        break;
      }
    }
    if (hit) found.push(hit);
    else missing.push(name);
  }
  return { found, missing };
}

// Scoped to a wake: role inference, classifier and keyword matches share one bounded listing.
const listings = new WeakMap<SkillRoot[], ResolvedSkill[]>();

function listSkills(roots: SkillRoot[]) {
  const limit = 128;
  const names = new Set<string>();
  for (const root of roots) {
    if (root.unsafe) break;
    // Never rank an arbitrary prefix of an oversized directory. Keep earlier roots.
    const batch: string[] = [];
    try {
      const dir = fs.opendirSync(root.dir);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          batch.push(entry.name);
          if (names.size + batch.length > limit) break;
        }
      } finally {
        dir.closeSync();
      }
    } catch {
      continue;
    }
    if (names.size + batch.length > limit) {
      root.warnings?.push("Skill discovery exceeded 128 entries");
      break;
    }
    for (const name of batch.sort()) names.add(name);
  }
  return resolveSkills([...names], roots).found;
}

export function discoverSkills(roots: SkillRoot[], explicit: string[] = []) {
  const skills = listings.get(roots) ?? listSkills(roots);
  listings.set(roots, skills);
  const seen = new Set(skills.map(s => s.name));
  return skills.concat(resolveSkills(explicit.filter(n => !seen.has(n)), roots).found);
}
