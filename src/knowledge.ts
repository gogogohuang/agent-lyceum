import path from "node:path";
import { resolveMemoryRetrievalSettings, type ResolvedProject } from "./config.js";
import type { ContextItem } from "./context-select.js";
import { sha256Of, type BuiltManifest } from "./context-manifest.js";
import { assertRealChain } from "./decision-log.js";
import { MEMORY_RETRIEVAL_DEFAULTS, retrieveMemoryFromRoots, type MemoryRoot } from "./memory-retrieval.js";
import { entryBlock, memoryRetrievalPriority } from "./memory-retrieval-context.js";
import { discoverSkills, type SkillRoot } from "./skills.js";
import { homePaths, NAME_RE } from "./paths.js";

type KnowledgeItem = ContextItem & { file: string; kind: "skill" | "memory"; scope: string };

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
  return [
    { scope: "project" as const, dir: project.paths.skillsDir },
    { scope: "global" as const, dir: homePaths(project.home).globalSkillsDir },
  ].map(root => ({ ...root, project: project.name, reviewer, warnings, unsafe: !safe(project, root.dir) }));
}

function domainItems(project: ResolvedProject, query: string, warnings: string[], reviewer?: string): KnowledgeItem[] {
  const base = path.join(project.home, "domains");
  const roots: MemoryRoot[] = [];
  for (const { name, reviewers } of project.domains ?? []) {
    if (reviewer !== undefined && !reviewers.includes(reviewer)) continue;
    const dir = path.join(base, name);
    if (!NAME_RE.test(name) || !safe(project, dir)) warnings.push("Unsafe domain directory");
    else roots.push({ scope: "shared-global", dir, domain: name });
  }
  if (!roots.length) return [];
  try {
    const settings = resolveMemoryRetrievalSettings(project) ?? MEMORY_RETRIEVAL_DEFAULTS;
    const result = retrieveMemoryFromRoots(query, roots, settings);
    if (result.scanTruncated) warnings.push("Domain scan truncated");
    for (const reason of Object.keys(result.skips)) warnings.push("Domain skip: " + reason);
    return result.entries.map((entry, rank) => {
      const rel = path.relative(base, entry.path);
      return { id: "domain:" + rel.replace("/", ":").replace(/\.md$/i, ""), file: entry.path, kind: "memory",
        scope: "domain", source: "memory", content: entryBlock({ ...entry, rel }),
        required: false, priority: memoryRetrievalPriority(rank) };
    });
  } catch {
    warnings.push("Domain retrieval failed");
    return [];
  }
}

export function knowledgeFor(project: ResolvedProject, query: string, loaded: string[] = [], reviewer?: string,
  domainsOnly = false, roots = skillRoots(project, reviewer)) {
  const warnings: string[] = [];
  const items = domainItems(project, query, warnings, reviewer);
  if (!domainsOnly) {
    const text = query.toLowerCase();
    for (const skill of discoverSkills(roots)) {
      if (loaded.includes(skill.name) || !skill.keywords.some(k => text.includes(k.toLowerCase()))) continue;
      if (skill.truncated) {
        warnings.push("Oversize skill: " + skill.name);
        continue;
      }
      const body = skill.text.trim().replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      items.push({ id: "skill:" + skill.name, file: skill.file, kind: "skill", scope: skill.scope,
        source: "persona", required: false, priority: memoryRetrievalPriority(items.length),
        content: `\n<skill name="${skill.name}" note="Suggested checklist within assigned scope">\n${body}\n</skill>` });
    }
    if (roots.some(r => r.unsafe)) warnings.push("Unsafe skill root");
    warnings.push(...new Set(roots[0]?.warnings));
  }
  return { items, warnings };
}

export function recordKnowledge(manifest: BuiltManifest, knowledge: ReturnType<typeof knowledgeFor>) {
  manifest.warnings.push(...knowledge.warnings);
  for (const item of knowledge.items) {
    const sha256 = sha256Of(item.content);
    manifest.snapshots.set(sha256, item.content);
    manifest.items.push({ id: item.id, kind: item.kind, scope: item.scope, sha256, source: item.file,
      bytes: Buffer.byteLength(item.content), reason: item.kind === "memory" ? "retrieval" : "keywords", shown: true });
  }
}
