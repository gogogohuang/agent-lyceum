import { knowledgeFor, skillRoots } from "./knowledge.js";
import fs from "node:fs";
import path from "node:path";
import { resolveMemoryRetrievalSettings, type ResolvedProject } from "./config.js";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import { selectDelivery } from "../packages/lyceum-ctx-tool/src/core/context-delivery.js";
import { authorizedMemory } from "./memory-retrieval.js";
import { homePaths, NAME_RE } from "./paths.js";
import { PERSONA_WEIGHTS, parsePersonaMeta, type PersonaMeta, scorePersonas, selectPersona } from "./persona.js";
import type { RequirementPart } from "./review-input.js";
import { MAX_SKILL_BYTES, resolveSkills } from "./skills.js";

interface Candidate {
  name: string;
  dir: string;
  source: string;
  scope: "project" | "global";
  meta: PersonaMeta;
  memory: number;
}

type Skip = { source: string; reason: string };

function reviewerCatalog(project: ResolvedProject, reviewer: string, skipped: Skip[]) {
  const home = homePaths(project.home);
  const roots = [
    { scope: "project", dir: project.paths.agentsDir },
    { scope: "global", dir: home.globalAgentsDir },
  ] as const;
  const candidates = new Map<string, Candidate>();
  for (const root of roots) {
    const owner = path.join(root.dir, reviewer);
    const catalog = path.join(owner, "personas");
    if (![root.dir, owner, catalog].every(isRealDir)) continue;
    let names: string[];
    try {
      names = fs.readdirSync(catalog).sort();
    } catch {
      skipped.push({ source: root.scope, reason: "unreadable-catalog" });
      continue;
    }
    for (const name of names) {
      if (!NAME_RE.test(name) || candidates.has(name)) continue;
      const dir = path.join(catalog, name);
      const source = `${root.scope}:persona:${name}`;
      if (!isRealDir(dir)) {
        skipped.push({ source, reason: "unsafe-directory" });
        continue;
      }
      const file = readRegularFileCappedNoFollow(path.join(dir, "persona.yaml"), MAX_SKILL_BYTES);
      try {
        if (!file.ok || file.truncated) throw Error("metadata unavailable");
        const meta = parsePersonaMeta(file.buf.toString("utf8"));
        candidates.set(name, { name, source, scope: root.scope, dir, meta, memory: 0 });
      } catch {
        skipped.push({ source, reason: "invalid-metadata" });
      }
    }
  }
  return candidates;
}

/** Only the reviewer's own catalog can opt in. Never resolve an implementation plan or task directives. */
export function reviewContext(project: ResolvedProject, reviewer: string, parts: RequirementPart[], paths: string[], framingBytes = (_text: string) => 0) {
  const skipped: Skip[] = [];
  const candidates = reviewerCatalog(project, reviewer, skipped);
  const blocks: { source: string; reason: string; content: string }[] = [];
  const budget = project.dispatcher.max_optional_bytes ?? MAX_SKILL_BYTES;
  const add = (source: string, reason: string, body: string) => {
    if (!body.trim()) {
      skipped.push({ source, reason: "empty" });
      return false;
    }
    blocks.push({ source, reason, content: JSON.stringify({ source, text: body }) + "\n" });
    return true;
  };
  // Keep the original prompt verbatim, but exclude implementation routing hints from ranking.
  const task = parts
    .filter(p => !p.label.startsWith("repo:"))
    .map(p => p.bytes.toString("utf8").replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, block => block.replace(/^(persona|skills|playbook):.*$/gm, "")))
    .join("\n");
  const query = [...paths, task].join("\n");
  const scores = scorePersonas(query, [...candidates.values()], paths);
  // No private memory is scanned for ranking. A complete keyword match alone is sufficient.
  const selected = selectPersona(scores, { threshold: PERSONA_WEIGHTS.keywords });
  const choice = selected && candidates.get(selected);
  for (const candidate of candidates.values()) {
    if (candidate !== choice) skipped.push({ source: candidate.source, reason: choice ? "lower-score" : "no-clear-match" });
  }
  const result = (reason: string, persona: string | null = null) => {
    const loaded = blocks.filter(i => i.source.includes(":skill:")).map(i => i.source.split(":skill:")[1]!);
    const dependentCount = blocks.length;
    const knowledge = knowledgeFor(project, query, loaded, reviewer);
    for (const warning of knowledge.warnings) skipped.push({ source: "knowledge", reason: warning });
    for (const item of knowledge.items) add(item.id, "reviewer-match", item.content);
    // Reserve the shared instruction and fences once. Persona-dependent blocks cannot stand alone.
    const frame = blocks.length ? framingBytes(blocks.map(b => b.content).join("")) : 0;
    const remaining = Math.max(0, budget - frame);
    if (persona && Buffer.byteLength(blocks[0]!.content) > remaining) {
      const dependent = blocks.splice(0, dependentCount);
      for (const block of dependent) skipped.push({ source: block.source, reason: "budget" });
      persona = null;
      reason = "persona-unavailable";
    }
    const delivery = selectDelivery(blocks.map(({ content }, index) => ({
      id: String(index), source: "memory", content, priority: -index, required: false,
    })), remaining);
    for (const item of delivery.excluded) skipped.push({ source: blocks[Number(item.id)]!.source, reason: item.reason });
    const included = delivery.included.map(({ id, content }) => {
      const { source, reason } = blocks[Number(id)]!;
      return { source, reason, bytes: Buffer.byteLength(content) };
    });
    return {
      text: delivery.included.map(item => item.content).join(""),
      manifest: { reviewer, persona, reason, scores, budget, framingBytes: included.length ? frame : 0, included, skipped },
    };
  };
  if (!choice) return result("no-match");
  const file = readRegularFileCappedNoFollow(path.join(choice.dir, "AGENT.md"), Math.min(budget, MAX_SKILL_BYTES));
  if (!file.ok || file.truncated) {
    skipped.push({ source: choice.source, reason: file.ok ? "budget" : "unreadable" });
    return result("persona-unavailable");
  }
  if (!add(choice.source, "scope-or-keywords", file.buf.toString("utf8"))) return result("persona-unavailable");

  const skills = resolveSkills(choice.meta.skills, skillRoots(project, reviewer));
  for (const name of skills.missing) skipped.push({ source: `skill:${name}`, reason: "missing" });
  for (const skill of skills.found) {
    const source = `${skill.scope}:skill:${skill.name}`;
    if (skill.truncated) skipped.push({ source, reason: "oversize" });
    else add(source, choice.source, skill.text);
  }
  const settings = resolveMemoryRetrievalSettings(project);
  const dir = path.join(choice.dir, "memory");
  const source = choice.source + ":memory";
  if (!settings || !isRealDir(dir)) skipped.push({ source, reason: settings ? "missing" : "disabled" });
  else {
    const retrieved = authorizedMemory(query, [{ scope: choice.scope, dir }], settings);
    for (const entry of retrieved.entries) add(source + ":" + entry.rel, `score=${entry.score}`, entry.excerpt);
    for (const reason of Object.keys(retrieved.skips)) skipped.push({ source, reason });
    if (!retrieved.entries.length) skipped.push({ source, reason: "no-match" });
  }
  return result("selected", choice.name);
}
