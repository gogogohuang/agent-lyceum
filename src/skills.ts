import { parse } from "yaml";
import { z } from "zod";
import type { Exclusion } from "./context-manifest.js";
import type { PlanExclusion } from "./plan.js";
import { assertRealChain } from "./fs-util.js";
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
  portableNames?: string[];
  denied?: Set<string>;
  origin?: "project" | "config" | "host" | "builtin";
  anchor?: string;
  warnings?: string[];
  scope: "project" | "global";
  dir: string;
}
export interface ResolvedSkill {
  portable?: boolean;
  metadataOnly?: boolean;
  origin?: SkillRoot["origin"];
  summary: string;
  keywords: string[];
  name: string;
  scope: SkillRoot["scope"];
  /** `<root>/<name>`: the skill's own folder, so SKILL.md can point at the scripts and references next to it. */
  dir: string;
  file: string;
  text: string;
  truncated: boolean;
  /** `declared`: its header says `lyceum: {needs: [diff]}`. `inferred`: its name and summary only read like a review of changes. */
  needsDiff?: "declared" | "inferred";
  /** Set when it is loaded for a task that has no diff: the prompt says so. */
  noDiff?: true;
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
    portable: z.boolean().optional(),
    projects: names.min(1).optional(),
    reviewers: names.optional(),
    keywords: z.array(z.string().trim().min(2).max(100)).min(1).max(64).optional(),
    needs: z.array(z.enum(["diff"])).optional(),
  }).strict().optional(),
}).strict();

const looksLikeReview = (text: string) =>
  /\breview|審查/i.test(text) && /\b(?:diffs?|changes?|pull requests?|PRs?|commits?|patch(?:es)?|code|tests?)\b|變更|改動|差異|測試|程式碼/i.test(text);

/** Shown with a review skill loaded for a read-only task (#290). */
export const NO_DIFF_NOTE = "[no diff: this task is read-only and has no change to review; skip the steps that need one]";

export interface SkillGate {
  exclude?: readonly PlanExclusion[];
  /** The task is read-only and names no change to look at. */
  noDiff?: boolean;
}

/**
 * Apply a plan's exclusions and a read-only task's missing diff. A skill the task names is always loaded. A skill that declares it needs
 * a diff is left out without one; one that only reads like a review is a guess, so it is loaded with a note instead.
 */
export function gateSkills<T extends ResolvedSkill>(skills: readonly T[], explicit: readonly string[], gate: SkillGate) {
  const loaded: T[] = [];
  const excluded: { skill: T; exclusion: Exclusion }[] = [];
  for (const skill of skills) {
    const named = explicit.includes(skill.name);
    const planned = gate.exclude?.find((e) => e.source === skill.file);
    if (planned && !named) excluded.push({ skill, exclusion: { stage: "plan", reason: planned.reason } });
    else if (gate.noDiff && skill.needsDiff === "declared" && !named) {
      excluded.push({ skill, exclusion: { stage: "task", reason: "the task is read-only and has no diff to review" } });
    } else loaded.push(gate.noDiff && skill.needsDiff ? { ...skill, noDiff: true } : skill);
  }
  return { loaded, excluded };
}

function metadata(text: string, root: SkillRoot, file: string) {
  const trimmed = text.trim();
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(trimmed);
  if (!block && /^---(?:\s|$)/.test(trimmed)) throw Error();
  const meta = header.parse(block ? parse(block[1]!, { maxAliasCount: 0 }) : {});
  if (meta.name?.toLowerCase() === "lyceum") return;
  const policy = meta.lyceum;
  if (policy?.projects && (!root.project || !policy.projects.includes(root.project))) return;
  if (root.reviewer !== undefined && !policy?.reviewers?.includes(root.reviewer)) return;
  const body = trimmed.slice(block?.[0].length ?? 0).trim();
  const summary = (meta.description ?? body.split(/\n\s*\n/, 1)[0]!).slice(0, 512);
  const title = path.basename(path.dirname(file)).replaceAll("-", " ");
  const needsDiff = policy?.needs?.includes("diff") ? "declared" as const : looksLikeReview(`${title} ${summary}`) ? "inferred" as const : undefined;
  return { ...(policy?.portable && !meta["allowed-tools"] && !meta.compatibility ? {portable: true} : {}), summary, keywords: policy?.keywords ?? [], ...(needsDiff ? { needsDiff } : {}) };
}

/** Cuts `text` so its UTF-8 form fits `max` bytes (bad bytes decode to a 3-byte replacement character, so the bytes read are not the bytes kept). */
function fitBytes(text: string, max: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(text, "utf8") <= max) return { text, cut: false };
  let out = text;
  while (Buffer.byteLength(out, "utf8") > max) out = out.slice(0, Math.floor(out.length * 0.9));
  return { text: out, cut: true };
}

// Read exactly through the closing front matter line. A headerless document
// contributes its title only. Never load the rest of an unselected document.
function readHeader(file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw Error();
    const buf = Buffer.alloc(4096);
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      if (!fs.readSync(fd, buf, i, 1, i)) return { text: buf.toString("utf8", 0, i), truncated: false };
      if (buf[i] !== 10) continue;
      const delimiter = buf.toString("utf8", start, i).trim() === "---";
      if ((start === 0) !== delimiter) return { text: buf.toString("utf8", 0, i + 1), truncated: false };
      start = i + 1;
    }
    throw Error("Skill header too large");
  } finally { fs.closeSync(fd); }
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
export function resolveSkills(names: readonly string[], roots: readonly SkillRoot[], metadataOnly = false): ResolvedSkills {
  const found: ResolvedSkill[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    let hit: ResolvedSkill | undefined;
    if (NAME_RE.test(name) && name.toLowerCase() !== "lyceum") {
      for (const r of roots) {
        if (r.unsafe) continue;
        const dir = path.join(r.dir, name);
        const file = path.join(dir, "SKILL.md");
        try {
          if (r.anchor) assertRealChain(r.anchor, r.dir, "Skill");
          if (!fs.lstatSync(dir, { throwIfNoEntry: false })) continue;
          if (!isRealDir(r.dir)) throw Error();
        } catch {
          // The root itself is unusable, so it holds no local copy that could shadow the other roots.
          r.warnings?.push("Cannot access " + (r.origin ?? r.scope) + " skill root");
          continue;
        }
        try {
          // Presence shadows lower layers even if the local copy is invalid or denied.
          if (!isRealDir(dir)) throw Error();
          // Reject case aliases before reading. A present local alias still shadows lower roots.
          if (path.basename(fs.realpathSync.native(dir)) !== name) break;
          const read = metadataOnly ? readHeader(file) : readCapped(file);
          if (!read) throw Error();
          const meta = metadata(read.text, r, file);
          if (meta) hit = { name, scope: r.scope, dir, file, ...read, ...meta,
            ...(r.origin ? { origin: r.origin } : {}), ...(metadataOnly ? { metadataOnly: true, text: "" } : {}) };
          else {
            r.denied?.add(fs.realpathSync.native(dir));
            r.warnings?.push("Skill excluded by access policy or entry name");
          }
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
    if (root.unsafe) continue;
    // Never rank an arbitrary prefix of an oversized directory. Keep earlier roots.
    const batch: string[] = [];
    try {
      if (root.anchor) assertRealChain(root.anchor, root.dir, "Skill");
      const dir = fs.opendirSync(root.dir);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          batch.push(entry.name);
          if (names.size + batch.length > limit) break;
        }
      } finally {
        dir.closeSync();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") root.warnings?.push("Cannot list " + (root.origin ?? root.scope) + " skills");
      continue;
    }
    if (names.size + batch.length > limit) {
      root.warnings?.push("Skill discovery exceeded 128 entries");
      continue;
    }
    for (const name of batch.sort()) names.add(name);
  }
  return resolveSkills([...names], roots, true).found;
}

export function discoverSkills(roots: SkillRoot[], explicit: string[] = []) {
  const skills = listings.get(roots) ?? listSkills(roots);
  listings.set(roots, skills);
  const seen = new Set(skills.map(s => s.name));
  return skills.concat(resolveSkills(explicit.filter(n => !seen.has(n)), roots, true).found);
}
