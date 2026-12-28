import { knowledgeFor, skillGaps, skillRoots } from "./knowledge.js";
import { belowTopK, excerptLoss, noteVersion, retrievalGaps, skillVersion, type CallSource } from "./context-calls.js";
import { sha256Of } from "./context-manifest.js";
import fs from "node:fs";
import path from "node:path";
import { resolveMemoryRetrievalSettings, type ResolvedProject } from "./config.js";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import { selectDelivery } from "../packages/lyceum-ctx-tool/src/core/context-delivery.js";
import { authorizedMemory, type MemoryRoot, splitTopK, withNearMisses } from "./memory-retrieval.js";
import { memoryRetrievalIds } from "./memory-retrieval-context.js";
import { homePaths, NAME_RE } from "./paths.js";
import { PERSONA_WEIGHTS, parsePersonaMeta, type PersonaMeta, scorePersonas, selectPersona } from "./persona.js";
import type { RequirementPart } from "./review-input.js";
import { discoverSkills, MAX_SKILL_BYTES, type ResolvedSkill, resolveSkills } from "./skills.js";

interface Candidate {
  name: string;
  dir: string;
  source: string;
  scope: "project" | "global";
  meta: PersonaMeta;
  memory: number;
}

/** What the call record says of a source, by the id a wake would give it. */
type Known = Pick<CallSource, "id" | "kind" | "scope" | "version" | "loss">;

type Skip = { source: string; reason: string };

type Rejected = { name: string; scope: Candidate["scope"]; reason: string };

function reviewerCatalog(project: ResolvedProject, reviewer: string, skipped: Skip[], rejected: Rejected[], gaps: string[]) {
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
      gaps.push(`the ${root.scope} personas of ${reviewer} could not be listed`);
      continue;
    }
    for (const name of names) {
      if (!NAME_RE.test(name) || candidates.has(name)) continue;
      const dir = path.join(catalog, name);
      const source = `${root.scope}:persona:${name}`;
      if (!isRealDir(dir)) {
        skipped.push({ source, reason: "unsafe-directory" });
        rejected.push({ name, scope: root.scope, reason: "unsafe-directory" });
        continue;
      }
      const file = readRegularFileCappedNoFollow(path.join(dir, "persona.yaml"), MAX_SKILL_BYTES, { singleLink: true });
      let meta: PersonaMeta;
      try {
        if (!file.ok || file.truncated) throw Error("metadata unavailable");
        meta = parsePersonaMeta(file.buf.toString("utf8"));
      } catch {
        skipped.push({ source, reason: "invalid-metadata" });
        rejected.push({ name, scope: root.scope, reason: "invalid-metadata" });
        continue;
      }
      // An unusable role must not shadow another persona or create a scoring tie.
      try {
        const role = fs.lstatSync(path.join(dir, "AGENT.md"));
        if (!role.isFile() || role.nlink !== 1 || !role.size) throw Error();
      } catch {
        skipped.push({ source, reason: "unreadable" });
        rejected.push({ name, scope: root.scope, reason: "unreadable" });
        continue;
      }
      candidates.set(name, { name, source, scope: root.scope, dir, meta, memory: 0 });
    }
  }
  return candidates;
}

const OVER_BUDGET = { stage: "budget", reason: "over the budget for optional review context" } as const;

/** Only the reviewer's own catalog can opt in. Never resolve an implementation plan or task directives. */
export function reviewContext(project: ResolvedProject, reviewer: string, parts: RequirementPart[], paths: string[], framingBytes = (_text: string) => 0) {
  const skipped: Skip[] = [];
  const rejected: Rejected[] = [];
  const gaps: string[] = [];
  const candidates = reviewerCatalog(project, reviewer, skipped, rejected, gaps);
  const roots = skillRoots(project, reviewer);
  const blocks: { source: string; reason: string; content: string; known: Known }[] = [];
  const left: CallSource[] = [];
  const leave = (known: Known, selected: boolean, loss: CallSource["loss"]) => left.push({ ...known, required: false, selected, loss });
  const skillOf = (s: ResolvedSkill): Known => ({ id: `skill:${s.name}`, kind: "skill", scope: s.scope, version: skillVersion(s) });
  const TOO_BIG = { stage: "limit", reason: `over ${MAX_SKILL_BYTES} bytes, so none of it is shown` } as const;
  // The reviewer's own role text already has the plain id.
  const personaId = (name: string) => `persona:${name}${name === reviewer ? "#2" : ""}`;
  const budget = project.dispatcher.max_optional_bytes ?? MAX_SKILL_BYTES;
  const add = (source: string, reason: string, body: string, known: Known) => {
    if (!body.trim()) {
      skipped.push({ source, reason: "empty" });
      leave(known, true, { stage: "resolve", reason: "it is empty" });
      return false;
    }
    blocks.push({ source, reason, known, content: JSON.stringify({ source, text: body }) + "\n" });
    return true;
  };
  // One persona of a name has the plain id: the usable one, else the first.
  const plain = new Set(candidates.keys());
  for (const { name, scope, reason } of rejected) {
    const taken = plain.has(name);
    plain.add(name);
    leave({ id: `${personaId(name)}${taken ? `#${scope}` : ""}`, kind: "persona", scope, version: null }, false, { stage: "resolve", reason });
  }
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
    if (candidate === choice) continue;
    const reason = choice ? "lower-score" : "no-clear-match";
    skipped.push({ source: candidate.source, reason });
    leave({ id: personaId(candidate.name), kind: "persona", scope: candidate.scope, version: null }, false, { stage: "selection", reason });
  }
  let personaMemory: MemoryRoot[] = [];
  const result = (reason: string, persona: string | null = null) => {
    const loaded = blocks.filter(i => i.source.includes(":skill:")).map(i => i.source.split(":skill:")[1]!);
    const dependentCount = blocks.length;
    const knowledge = knowledgeFor(project, query, loaded, reviewer, false, roots);
    for (const warning of knowledge.warnings) skipped.push({ source: "knowledge", reason: warning });
    gaps.push(...knowledge.gaps);
    left.push(...knowledge.below);
    for (const { id, kind, scope, version, content } of knowledge.items) {
      add(id, "reviewer-match", content, { id, kind, scope, version, ...excerptLoss(content.endsWith("\n[memory excerpt truncated]\n</memory_entry>")) });
    }
    const listed = new Set([...blocks.map((b) => b.known.id), ...left.map((s) => s.id)]);
    for (const skill of discoverSkills(roots)) {
      if (listed.has(`skill:${skill.name}`)) continue;
      if (knowledge.warnings.includes(`Oversize skill: ${skill.name}`)) leave(skillOf(skill), true, TOO_BIG);
      else leave(skillOf(skill), false, { stage: "selection", reason: "not named by the persona or a keyword" });
    }
    gaps.push(...skillGaps(roots));
    // Reserve the shared instruction and fences once. Persona-dependent blocks cannot stand alone.
    const frame = blocks.length ? framingBytes(blocks.map(b => b.content).join("")) : 0;
    const remaining = Math.max(0, budget - frame);
    if (persona && Buffer.byteLength(blocks[0]!.content) > remaining) {
      const dependent = blocks.splice(0, dependentCount);
      for (const block of dependent) {
        skipped.push({ source: block.source, reason: "budget" });
        leave(block.known, true, OVER_BUDGET);
      }
      persona = null;
      reason = "persona-unavailable";
    }
    const delivery = selectDelivery(blocks.map(({ content }, index) => ({
      id: String(index), source: "memory", content, priority: -index, required: false,
    })), remaining);
    for (const item of delivery.excluded) {
      const { source, known } = blocks[Number(item.id)]!;
      skipped.push({ source, reason: item.reason });
      leave(known, true, OVER_BUDGET);
    }
    const included = delivery.included.map(({ id, content }) => {
      const { source, reason } = blocks[Number(id)]!;
      return { source, reason, bytes: Buffer.byteLength(content) };
    });
    return {
      text: delivery.included.map(item => item.content).join(""),
      sources: [...delivery.included.map(({ id, content }): CallSource => ({ ...blocks[Number(id)]!.known, required: false, selected: true, text: content })), ...left],
      gaps,
      personaMemory,
      manifest: { reviewer, persona, reason, scores, budget, framingBytes: included.length ? frame : 0, included, skipped },
    };
  };
  if (!choice) return result("no-match");
  const file = readRegularFileCappedNoFollow(path.join(choice.dir, "AGENT.md"), Math.min(budget, MAX_SKILL_BYTES), { singleLink: true });
  if (!file.ok || file.truncated) {
    skipped.push({ source: choice.source, reason: file.ok ? "budget" : "unreadable" });
    leave({ id: personaId(choice.name), kind: "persona", scope: choice.scope, version: null }, true,
      file.ok ? OVER_BUDGET : { stage: "resolve", reason: "its AGENT.md could not be read" });
    return result("persona-unavailable");
  }
  const role = file.buf.toString("utf8");
  if (!add(choice.source, "scope-or-keywords", role, { id: personaId(choice.name), kind: "persona", scope: choice.scope, version: sha256Of(role.trim()) })) return result("persona-unavailable");

  const skills = resolveSkills(choice.meta.skills, roots);
  for (const name of skills.missing) {
    skipped.push({ source: `skill:${name}`, reason: "missing" });
    leave({ id: `skill:${name}`, kind: "skill", version: null }, false, { stage: "resolve", reason: "no readable skill of this name for this reviewer" });
  }
  for (const skill of skills.found) {
    const source = `${skill.scope}:skill:${skill.name}`;
    const known = skillOf(skill);
    if (skill.truncated) {
      skipped.push({ source, reason: "oversize" });
      leave(known, true, TOO_BIG);
    } else add(source, choice.source, skill.text, known);
  }
  const settings = resolveMemoryRetrievalSettings(project);
  const dir = path.join(choice.scope === "project" ? project.paths.root : project.home, "memory", ".personas", reviewer, choice.name, "memory");
  const source = choice.source + ":memory";
  if (!settings || !isRealDir(dir)) skipped.push({ source, reason: settings ? "missing" : "disabled" });
  else {
    personaMemory = [{ scope: choice.scope, dir }];
    const found = authorizedMemory(query, personaMemory, withNearMisses(settings));
    const { selected: retrieved, below } = splitTopK(found, settings.topK);
    gaps.push(...retrievalGaps(found));
    const ids = memoryRetrievalIds(found);
    left.push(...below.map((e, n) => belowTopK(ids[retrieved.entries.length + n]!, e.scope, noteVersion(e), settings.topK)));
    for (const [n, entry] of retrieved.entries.entries()) {
      add(source + ":" + entry.rel, `score=${entry.score}`, entry.excerpt,
        { id: ids[n]!, kind: "memory", scope: entry.scope, version: noteVersion(entry), ...excerptLoss(entry.excerptTruncated) });
    }
    for (const reason of Object.keys(retrieved.skips)) skipped.push({ source, reason });
    if (!retrieved.entries.length) skipped.push({ source, reason: "no-match" });
  }
  return result("selected", choice.name);
}
