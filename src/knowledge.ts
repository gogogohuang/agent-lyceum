import path from "node:path";
import { z } from "zod";
import type { ResolvedProject } from "./config.js";
import type { ContextItem } from "./context-select.js";
import { sha256Of, type BuiltManifest } from "./context-manifest.js";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import { MEMRET_PRIORITY_CEILING } from "./memory-retrieval-context.js";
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

// Only the owner's catalog selects sources. Task text can match literal keywords, never a path or private memory root.
export function knowledgeFor(project: ResolvedProject, query: string, loaded: string[] = [], reviewer?: string, requested: string[] = []) {
  const items: KnowledgeItem[] = [];
  const warnings: string[] = [];
  const result = { items, warnings };
  const root = path.join(project.home, "domains");
  if (!isRealDir(root)) return result;
  const catalog = readRegularFileCappedNoFollow(path.join(root, "catalog.json"), 65536);
  let rules: z.infer<typeof Catalog>;
  try {
    if (!catalog.ok || catalog.truncated) throw Error();
    rules = Catalog.parse(JSON.parse(catalog.buf.toString("utf8")));
  } catch {
    warnings.push("knowledge catalog unavailable");
    return result;
  }
  const text = query.toLowerCase();
  const seen = new Set(loaded.map(s => "skill:" + s));
  for (const rule of rules) {
    const id = rule.kind === "domain" ? `domain:${rule.namespace}:${rule.name}` : "skill:" + rule.name;
    if (seen.has(id) || !rule.projects.includes(project.name) || (reviewer !== undefined && !rule.reviewers.includes(reviewer))) continue;
    const explicit = reviewer === undefined && rule.kind === "skill" && requested.includes(rule.name);
    if (!explicit && !rule.keywords.some(k => text.includes(k.toLowerCase()))) continue;
    seen.add(id);
    let note: ReturnType<typeof read>;
    let scope = "domain";
    if (rule.kind === "domain") {
      note = read(path.join(root, rule.namespace!), rule.name + ".md");
    } else {
      for (const [layer, dir] of [["project", project.paths.skillsDir], ["global", homePaths(project.home).globalSkillsDir]] as const) {
        if (!isRealDir(dir)) continue;
        note = read(path.join(dir, rule.name), "SKILL.md");
        if (note) { scope = layer; break; }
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
  return result;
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
