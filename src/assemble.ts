import type { Plan } from "./plan.js";
import { readPersona } from "./prompt.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { extractKeywords } from "./memory-retrieval.js";
import fs from "node:fs";
import path from "node:path";
import { buildManifest, sha256Of, type BuiltManifest, type ManifestItemInput } from "./context-manifest.js";
import { parsePersonaMeta, scorePersonas, selectPersona, type PersonaInput, type PersonaMeta } from "./persona.js";
import { resolveSkills, type ResolvedSkill, type SkillRoot } from "./skills.js";

export interface PersonaCandidate {
  name: string;
  /** `agents/<name>`: holds AGENT.md, an optional persona.yaml and memory/. */
  dir: string;
  /** Only project roles may be inferred from prose. */
  descriptionFile?: string;
  /** Best retrieval hit in this persona's memory, already normalized to 0..1. */
  memory: number;
}
export interface AssembleInput {
  taskText: string;
  plan?: Plan;
  /** `persona:` from the task file; `none` turns the automatic choice off. */
  override?: string;
  round: number;
  candidates: PersonaCandidate[];
  /** AGENTS.md / CLAUDE.md of the repo the agent works in: recorded when they exist. */
  instructionFiles: string[];
  /** The memory blocks that will be shown to the agent, exactly as placed in the prompt: `id` is what the context selector reports if it drops one. */
  memories?: { id: string; source: string; scope: string; score: number; text: string }[];
  /** `skills:` from the task file, and where skill folders live (project first). */
  taskSkills?: string[];
  skillRoots?: SkillRoot[];
}
export interface Assembled {
  manifest: BuiltManifest;
  /** Task skills first, then the chosen persona's; each name once. */
  skills: (ResolvedSkill & { reason: "task" | "persona" | "plan" })[];
  persona?: { name: string; agentMd: string; text: string; memoryDir: string };
}

const readIf = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

/** The candidates that may be chosen by score (never a `*-reviewer`), with the metadata from their persona.yaml. */
export function personaInputs(candidates: readonly PersonaCandidate[], warnings: string[] = []): PersonaInput[] {
  return candidates
    .filter((c) => !c.name.endsWith("-reviewer"))
    .map((c) => {
      const meta = readMeta(c, warnings);
      return { name: c.name, memory: c.memory, ...(meta ? { meta } : {}) };
    });
}

/** A persona.yaml that does not parse is skipped with a warning: one bad file must not switch off assembly for every task. */
function readMeta(c: Pick<PersonaCandidate, "name" | "dir">, warnings: string[]): PersonaMeta | undefined {
  const read = readRegularFileCappedNoFollow(path.join(c.dir, "persona.yaml"), 64 * 1024);
  if (!read.ok) return undefined;
  if (read.truncated) {
    warnings.push(`persona.yaml of ${c.name} exceeds 64 KiB`);
    return undefined;
  }
  const yaml = read.buf.toString("utf8");
  try {
    return parsePersonaMeta(yaml);
  } catch (e) {
    const w = `persona.yaml of ${c.name} ignored: ${(e as Error).message.split("\n")[0]}`;
    if (!warnings.includes(w)) warnings.push(w);
    return undefined;
  }
}

// Require corroborating terms. Generic maintenance words alone are weak evidence.
function terms(text: string): string[] {
  return extractKeywords(text).filter((word) => !/^(fix|update|run|修復|修正|執行|修改)$/.test(word));
}

function matchDescription(query: string[], descriptions: { name: string; text: string }[]): string | undefined {
  const scores = descriptions.map(({ name, text }) => {
    const words = new Set(terms(text));
    const hits = query.filter((word) => words.has(word));
    const strong = hits.length >= 2 && hits.some((word) => !/^(tests?|testing|測試|code|程式)$/.test(word));
    return { name, total: strong ? hits.length / query.length : 0, scope: 0, keywords: 0, memory: 0 };
  });
  return selectPersona(scores.sort((a, b) => b.total - a.total));
}

function inferPersona(task: string, candidates: PersonaCandidate[]): string | undefined {
  const descriptions = [];
  for (const c of candidates) {
    if (!c.descriptionFile || fs.existsSync(path.join(c.dir, "persona.yaml"))) continue;
    const read = readRegularFileCappedNoFollow(c.descriptionFile, 4096);
    if (read.ok) descriptions.push({ name: c.name, text: read.buf.toString("utf8") });
  }
  return matchDescription(terms(task), descriptions);
}

export function roleSkills(role: { name: string; dir: string; text: string }, task: string, roots: SkillRoot[], explicit: boolean, warnings: string[] = []): string[] {
  const meta = readMeta(role, warnings);
  if (meta || explicit || fs.existsSync(path.join(role.dir, "persona.yaml"))) return meta?.skills ?? [];
  const project = roots.find((root) => root.scope === "project");
  if (!project) return [];
  const words = new Set(terms(role.text.slice(0, 4096)));
  const query = terms(task).filter((word) => words.has(word));
  if (query.length < 2) return [];
  let names: string[];
  try {
    names = fs.readdirSync(project.dir);
  } catch {
    return [];
  }
  if (names.length > 128) return [];
  const summaries = resolveSkills(names, [project]).found.map(({ name, text }) => ({
    name, text: text.trim().split(/\n\s*\n/, 1)[0]!.slice(0, 512),
  }));
  const match = matchDescription(query, summaries);
  return match ? [match] : [];
}

/**
 * Decide what a solo instance is told besides the task. Deterministic: no model call, and the same inputs give the same manifest.
 * A `*-reviewer` is never chosen by score (the reviewer comes from config); an explicit `persona:` may name any candidate.
 */
export function assemble(i: AssembleInput): Assembled {
  const warnings: string[] = [];
  const scores = scorePersonas(i.taskText, personaInputs(i.candidates, warnings));
  const automatic = scores.some((s) => s.total > 0) ? selectPersona(scores)
    : !i.override && !i.plan ? inferPersona(i.taskText, i.candidates) : undefined;
  const wanted = i.override === "none" ? undefined : (i.override ?? (i.plan ? i.plan.choice.persona : automatic));
  const chosen = wanted ? i.candidates.find((c) => c.name === wanted) : undefined;
  const agentMd = chosen ? (chosen.descriptionFile ?? path.join(chosen.dir, "AGENT.md")) : undefined;
  const text = agentMd ? readPersona({ agentMd }) || undefined : undefined;

  const items: ManifestItemInput[] = [];
  for (const f of i.instructionFiles) {
    const t = readIf(f);
    if (t !== undefined) items.push({ id: `instructions:${f}`, kind: "instructions", source: f, sha256: sha256Of(t), reason: "loaded by the runtime", text: t, viaRuntime: true });
  }
  if (chosen && agentMd && text !== undefined) {
    // The prompt places the trimmed text, so that is what is hashed and kept.
    const shownText = text.trim();
    items.push({ id: `persona:${chosen.name}`, kind: "persona", source: agentMd, sha256: sha256Of(shownText), reason: i.override ? "override" : i.plan?.source === "common-agent" ? "plan" : chosen.descriptionFile ? "AGENT.md description" : "scope+keywords+memory", text: shownText });
  }
  for (const m of i.memories ?? []) {
    items.push({ id: m.id, kind: "memory", source: m.source, sha256: sha256Of(m.text), reason: "retrieval", scope: m.scope, score: m.score, text: m.text });
  }
  // A persona's own skills only come with a persona that is actually loaded.
  const personaSkills = chosen && text !== undefined ? roleSkills({ ...chosen, text }, i.taskText, i.skillRoots ?? [], Boolean(i.taskSkills?.length || i.plan?.source === "common-agent"), warnings) : [];
  const taskSet = new Set(i.taskSkills ?? []);
  // Deterministic skills already come from directives and the current persona.
  const planned = i.plan?.source === "common-agent" ? i.plan.choice.skills : [];
  const skillNames = [...new Set([...(i.taskSkills ?? []), ...planned, ...personaSkills])];
  const resolved = resolveSkills(skillNames, i.skillRoots ?? []);
  const skills = resolved.found.map((s) => ({ ...s, reason: taskSet.has(s.name) ? ("task" as const) : planned.includes(s.name) ? ("plan" as const) : ("persona" as const) }));
  for (const s of skills) {
    // The prompt adds this notice to a cut skill, so it belongs to the text that is hashed and kept.
    const shownText = `${s.text.trim()}${s.truncated ? "\n[skill truncated: read the file for the rest]" : ""}`;
    items.push({ id: `skill:${s.name}`, kind: "skill", source: s.file, sha256: sha256Of(shownText), reason: s.reason, scope: s.scope, text: shownText });
  }
  if (i.plan) {
    for (const item of items) {
      item.plan_id = i.plan.plan_id;
      const fromPersona = item.kind === "persona" || (item.kind === "skill" && item.reason === "persona");
      item.origin = (fromPersona && i.override) || item.reason === "task" ? "directive" : "plan";
    }
  }
  const manifest = buildManifest({
    round: i.round,
    items,
    candidates: scores,
    ...(chosen && text !== undefined ? { selected: chosen.name } : {}),
    ...(i.override ? { override: i.override } : {}),
    missingSkills: resolved.missing,
    warnings,
  });
  return { manifest, skills, ...(chosen && agentMd && text !== undefined ? { persona: { name: chosen.name, agentMd, text, memoryDir: path.join(chosen.dir, "memory") } } : {}) };
}

/** Persona directories under `roots` (first root wins on a repeated name): every `<root>/<name>/AGENT.md`. */
export function personaDirs(roots: readonly string[]): { name: string; dir: string }[] {
  const seen = new Map<string, string>();
  for (const root of roots) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const dir = path.join(root, name);
      if (!seen.has(name) && fs.existsSync(path.join(dir, "AGENT.md"))) seen.set(name, dir);
    }
  }
  return [...seen].map(([name, dir]) => ({ name, dir }));
}
