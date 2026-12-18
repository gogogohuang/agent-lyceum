import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ResolvedProject } from "./config.js";
import type { ContextItem } from "./context-select.js";
import { sha256Of, type BuiltManifest } from "./context-manifest.js";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import { MEMRET_PRIORITY_CEILING } from "./memory-retrieval-context.js";
import { resolveSkills, type SkillRoot } from "./skills.js";
import { homePaths, NAME_RE } from "./paths.js";

const name = z.string().regex(NAME_RE);
const Catalog = z.array(z.object({
  namespace: name.optional(),
  kind: z.enum(["skill", "domain"]),
  name,
  projects: z.array(name).min(1),
  reviewers: z.array(name).default([]),
  keywords: z.array(z.string().trim().min(2).max(100)).min(1).max(64),
}).strict().refine(r => (r.kind === "domain") === (r.namespace !== undefined))).max(128);

type KnowledgeItem = ContextItem & { file: string; kind: "skill" | "memory"; scope: string };

function read(dir: string, leaf: string) {
  if (!isRealDir(dir)) return;
  const file = path.join(dir, leaf);
  const r = readRegularFileCappedNoFollow(file, 4096);
  if (r.ok && !r.truncated && r.buf.toString("utf8").trim()) return { file, text: r.buf.toString("utf8").trim() };
}

function catalogRules(project: ResolvedProject, warnings: string[]) {
  const root = path.join(project.home, "domains");
  try {
    // Only a missing root opts out. An unsafe root must not reopen discovery.
    const stat = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isDirectory()) throw Error();
    const file = readRegularFileCappedNoFollow(path.join(root, "catalog.json"), 65536);
    if (!file.ok || file.truncated) throw Error();
    return Catalog.parse(JSON.parse(file.buf.toString("utf8")));
  } catch {
    warnings.push("knowledge catalog unavailable");
    return [];
  }
}

function roots(project: ResolvedProject): SkillRoot[] {
  return [
    { scope: "project", dir: project.paths.skillsDir },
    { scope: "global", dir: homePaths(project.home).globalSkillsDir },
  ];
}

// Apply the same scope before native role inference and before the classifier sees summaries.
export function skillRoots(project: ResolvedProject): SkillRoot[] {
  const warnings: string[] = [];
  const rules = catalogRules(project, warnings).filter(r => r.kind === "skill");
  if (!warnings.length && !rules.length) return roots(project);
  const known = new Set(rules.map(r => r.name));
  const allowed = new Set(rules.filter(r => r.projects.includes(project.name)).map(r => r.name));
  const discover = (name: string) => !warnings.length && (!known.has(name) || allowed.has(name));
  return roots(project).map(root => ({ ...root, discover }));
}

// Catalog matches supplement native role selection without scanning another role's memory.
export function knowledgeFor(project: ResolvedProject, query: string, loaded: string[] = [], reviewer?: string, domainsOnly = false) {
  const items: KnowledgeItem[] = [];
  const warnings: string[] = [];
  const rules = catalogRules(project, warnings);
  const root = path.join(project.home, "domains");
  const text = query.toLowerCase();
  const seen = new Set(loaded.map(s => "skill:" + s));
  for (const rule of rules) {
    if (domainsOnly && rule.kind === "skill") continue;
    const id = rule.kind === "domain" ? `domain:${rule.namespace}:${rule.name}` : "skill:" + rule.name;
    if (seen.has(id) || !rule.projects.includes(project.name) || (reviewer !== undefined && !rule.reviewers.includes(reviewer))) continue;
    if (!rule.keywords.some(k => text.includes(k.toLowerCase()))) continue;
    seen.add(id);
    let note: ReturnType<typeof read>;
    let scope = "domain";
    if (rule.kind === "domain") {
      note = read(path.join(root, rule.namespace!), rule.name + ".md");
    } else {
      const [skill] = resolveSkills([rule.name], roots(project).filter(r => isRealDir(r.dir))).found;
      if (skill && !skill.truncated) {
        // Retain the stricter no-follow and byte limits for optional catalog content.
        scope = skill.scope;
        note = read(skill.dir, "SKILL.md");
      }
    }
    if (!note) {
      warnings.push(id + " unavailable");
      continue;
    }
    const body = note.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const content = rule.kind === "domain"
      ? '\n<domain_memory name="' + rule.name + '" note="Reference only. Verify against the current project.">\n' + body + '\n</domain_memory>'
      : '\n<skill name="' + rule.name + '" note="Suggested checklist within assigned scope">\n' + body + '\n</skill>';
    items.push({ id, file: note.file, kind: rule.kind === "domain" ? "memory" : "skill", scope,
      source: rule.kind === "domain" ? "memory" : "persona", content, required: false,
      priority: MEMRET_PRIORITY_CEILING - (items.length + 1) / 256 });
  }
  return { items, warnings };
}

export function recordKnowledge(manifest: BuiltManifest, knowledge: ReturnType<typeof knowledgeFor>) {
  manifest.warnings.push(...knowledge.warnings);
  for (const item of knowledge.items) {
    const sha256 = sha256Of(item.content);
    manifest.snapshots.set(sha256, item.content);
    manifest.items.push({ id: item.id, kind: item.kind, scope: item.scope, sha256, source: item.file,
      bytes: Buffer.byteLength(item.content), reason: "catalog", shown: true });
  }
}
