import {intentFit} from "./skill-intent.js";
import fs from "node:fs";
import path from "node:path";
import { resolveMemoryRetrievalSettings, type ResolvedProject } from "./config.js";
import type { ContextItem } from "./context-select.js";
import { sha256Of, type BuiltManifest, type Exclusion } from "./context-manifest.js";
import { assertRealChain } from "./fs-util.js";
import { belowTopK, noteVersion, skillVersion, wholeVersion, type CallSource } from "./context-calls.js";
import { readFileCapped } from "./fs-util.js";
import { MEMORY_RETRIEVAL_DEFAULTS, retrieveMemoryFromRoots, splitTopK, withNearMisses, type MemoryRoot } from "./memory-retrieval.js";
import { entryBlock, memoryRetrievalPriority } from "./memory-retrieval-context.js";
import { resolveSkills, discoverSkills, gateSkills, NO_DIFF_NOTE, type SkillGate, type SkillRoot } from "./skills.js";
import { configRoot, homePaths, isInside, NAME_RE } from "./paths.js";

type KnowledgeItem = ContextItem & { file: string; kind: "skill" | "memory"; scope: string; summary: string; version: string | null };
type Excluded = KnowledgeItem & { exclusion: Exclusion };

function safe(project: ResolvedProject, dir: string) {
  try {
    assertRealChain(project.home, dir, "Knowledge");
    return true;
  } catch {
    return false;
  }
}

export function skillRoots(project: ResolvedProject, reviewer?: string): SkillRoot[] {
  const warnings: string[] = [];
  const roots: SkillRoot[] = [];
  const add = (origin: SkillRoot["origin"], anchor: string, dir: string) => {
    try {
      if (!fs.lstatSync(anchor, { throwIfNoEntry: false })) return;
      assertRealChain(anchor, dir, "Skill");
      roots.push({ scope: origin === "project" ? "project" : "global", origin, anchor, dir, project: project.name, reviewer, warnings });
    } catch {
      warnings.push("Unsafe skill root: " + origin);
    }
  };
  const config = configRoot();
  add("project", config, project.paths.skillsDir);
  add("config", config, homePaths(project.home).globalSkillsDir);
  return roots;
}

/** Why the skills listed from `roots` may lack some; ask after they were discovered. */
export function skillGaps(roots: readonly SkillRoot[]): string[] {
  const reasons = new Set([...(roots.some(r => r.unsafe) ? ["Unsafe skill root"] : []), ...roots.flatMap(r => r.warnings ?? [])]);
  return reasons.size ? [`skill discovery was not complete: ${[...reasons].join(", ")}`] : [];
}

function domainItems(project: ResolvedProject, query: string, warnings: string[], below: CallSource[], excluded: Excluded[], reviewer?: string, exclude: SkillGate["exclude"] = []): KnowledgeItem[] {
  const base = path.join(project.home, "domains");
  const roots: MemoryRoot[] = [];
  for (const { name, reviewers } of project.domains ?? []) {
    if (reviewer !== undefined && !reviewers.includes(reviewer)) continue;
    const dir = path.join(base, name);
    if (!NAME_RE.test(name) || !safe(project, dir)) warnings.push("Unsafe domain directory");
    else roots.push({ scope: "shared-global", dir, domain: name });
  }
  if (!roots.length) return [];
  // The plan's word stands whether or not this wake's search finds the note again.
  for (const { id, source, reason } of exclude) {
    if (!id.startsWith("domain:") || !roots.some(r => isInside(r.dir, source))) continue;
    const content = readFileCapped(source, 64 * 1024)?.text.trim() ?? "";
    excluded.push({ id, file: source, kind: "memory", scope: "domain", version: wholeVersion(source), source: "memory", content,
      summary: content.slice(0, 512), required: false, priority: 0, exclusion: { stage: "plan", reason } });
  }
  const open = (e: { path: string }) => !exclude.some(x => x.source === e.path);
  try {
    const settings = resolveMemoryRetrievalSettings(project) ?? MEMORY_RETRIEVAL_DEFAULTS;
    const { selected: result, below: rest } = splitTopK(retrieveMemoryFromRoots(query, roots, withNearMisses(settings)), settings.topK);
    const idOf = (rel: string) => "domain:" + rel.replace("/", ":").replace(/\.md$/i, "");
    below.push(...rest.filter(open).map(e => belowTopK(idOf(path.relative(base, e.path)), "domain", noteVersion(e), settings.topK)));
    if (result.scanTruncated) warnings.push("Domain scan truncated");
    for (const reason of Object.keys(result.skips)) warnings.push("Domain skip: " + reason);
    return result.entries.filter(open).map((entry, rank) => {
      const rel = path.relative(base, entry.path);
      return { id: idOf(rel), file: entry.path, kind: "memory",
        scope: "domain", version: noteVersion(entry), source: "memory", content: entryBlock({ ...entry, rel }),
        summary: entry.excerpt.slice(0, 512), required: false, priority: memoryRetrievalPriority(rank) };
    });
  } catch {
    warnings.push("Domain retrieval failed");
    return [];
  }
}

export function knowledgeFor(project: ResolvedProject, query: string, loaded: string[] = [], reviewer?: string,
  domainsOnly = false, roots = skillRoots(project, reviewer), gate: SkillGate = {}) {
  const warnings: string[] = [];
  const excluded: Excluded[] = [];
  const below: CallSource[] = [];
  const items = domainItems(project, query, warnings, below, excluded, reviewer, gate.exclude);
  const gaps = warnings.filter(w => /^Domain (?:retrieval failed|scan truncated|skip: (?:io|identity_changed|unsupported))$/.test(w));
  if (!domainsOnly) {
    const text = query.toLowerCase();
    for (const candidate of discoverSkills(roots)) {
      if (intentFit(query,candidate.name+" "+candidate.summary)==="defer" || loaded.includes(candidate.name) || !candidate.keywords.some(k => text.includes(k.toLowerCase()))) continue;
      const skill = resolveSkills([candidate.name], roots).found[0];
      if (!skill || skill.file !== candidate.file) continue;
      if (skill.truncated) {
        warnings.push("Oversize skill: " + skill.name);
        continue;
      }
      const body = skill.text.trim().replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const { loaded: [shown], excluded: [out] } = gateSkills([skill], [], gate);
      const note = shown?.noDiff ? "\n" + NO_DIFF_NOTE : "";
      const item: KnowledgeItem = { id: "skill:" + skill.name, file: skill.file, kind: "skill", scope: skill.scope, summary: skill.summary, version: skillVersion(skill),
        source: "persona", required: false, priority: memoryRetrievalPriority(items.length),
        content: `\n<skill name="${skill.name}" note="Suggested checklist within assigned scope">\n${body}${note}\n</skill>` };
      if (out) excluded.push({ ...item, exclusion: out.exclusion });
      else items.push(item);
    }
    if (roots.some(r => r.unsafe)) warnings.push("Unsafe skill root");
    warnings.push(...new Set(roots[0]?.warnings));
  }
  // `gaps`: warnings that mean a note may have been missed without a trace.
  return { items, excluded, below, warnings, gaps };
}

export function recordKnowledge(manifest: BuiltManifest, knowledge: ReturnType<typeof knowledgeFor>) {
  manifest.warnings.push(...knowledge.warnings);
  const items: (KnowledgeItem & { exclusion?: Exclusion })[] = [...knowledge.items, ...knowledge.excluded];
  for (const item of items) {
    const sha256 = sha256Of(item.content);
    manifest.snapshots.set(sha256, item.content);
    manifest.items.push({ id: item.id, kind: item.kind, scope: item.scope, sha256, source: item.file,
      bytes: Buffer.byteLength(item.content), reason: item.kind === "memory" ? "retrieval" : "keywords",
      shown: !item.exclusion, ...(item.exclusion ? { exclusion: item.exclusion } : {}) });
  }
}
