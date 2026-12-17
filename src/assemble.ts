import fs from "node:fs";
import path from "node:path";
import { buildManifest, sha256Of, type BuiltManifest, type ManifestItemInput } from "./context-manifest.js";
import { parsePersonaMeta, scorePersonas, selectPersona, type PersonaInput } from "./persona.js";
import { resolveSkills, type ResolvedSkill, type SkillRoot } from "./skills.js";

export interface PersonaCandidate {
  name: string;
  /** `agents/<name>`: holds AGENT.md, an optional persona.yaml and memory/. */
  dir: string;
  /** Best retrieval hit in this persona's memory, already normalized to 0..1. */
  memory: number;
}
export interface AssembleInput {
  taskText: string;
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
  skills: (ResolvedSkill & { reason: "task" | "persona" })[];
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
export function personaInputs(candidates: readonly PersonaCandidate[]): PersonaInput[] {
  return candidates
    .filter((c) => !c.name.endsWith("-reviewer"))
    .map((c) => {
      const yaml = readIf(path.join(c.dir, "persona.yaml"));
      return { name: c.name, memory: c.memory, ...(yaml !== undefined ? { meta: parsePersonaMeta(yaml) } : {}) };
    });
}

/**
 * Decide what a solo instance is told besides the task. Deterministic: no model call, and the same inputs give the same manifest.
 * A `*-reviewer` is never chosen by score (the reviewer comes from config); an explicit `persona:` may name any candidate.
 */
export function assemble(i: AssembleInput): Assembled {
  const scores = scorePersonas(i.taskText, personaInputs(i.candidates));
  const wanted = i.override === "none" ? undefined : (i.override ?? selectPersona(scores));
  const chosen = wanted ? i.candidates.find((c) => c.name === wanted) : undefined;
  const agentMd = chosen ? path.join(chosen.dir, "AGENT.md") : undefined;
  const text = agentMd ? readIf(agentMd) : undefined;

  const items: ManifestItemInput[] = [];
  for (const f of i.instructionFiles) {
    const t = readIf(f);
    if (t !== undefined) items.push({ id: `instructions:${f}`, kind: "instructions", source: f, sha256: sha256Of(t), reason: "loaded by the runtime", text: t, viaRuntime: true });
  }
  if (chosen && agentMd && text !== undefined) {
    // The prompt places the trimmed text, so that is what is hashed and kept.
    const shownText = text.trim();
    items.push({ id: `persona:${chosen.name}`, kind: "persona", source: agentMd, sha256: sha256Of(shownText), reason: i.override ? "override" : "scope+keywords+memory", text: shownText });
  }
  for (const m of i.memories ?? []) {
    items.push({ id: m.id, kind: "memory", source: m.source, sha256: sha256Of(m.text), reason: "retrieval", scope: m.scope, score: m.score, text: m.text });
  }
  // A persona's own skills only come with a persona that is actually loaded.
  const personaYaml = chosen && text !== undefined ? readIf(path.join(chosen.dir, "persona.yaml")) : undefined;
  const personaSkills = personaYaml !== undefined ? parsePersonaMeta(personaYaml).skills : [];
  const taskSet = new Set(i.taskSkills ?? []);
  const skillNames = [...new Set([...(i.taskSkills ?? []), ...personaSkills])];
  const resolved = resolveSkills(skillNames, i.skillRoots ?? []);
  const skills = resolved.found.map((s) => ({ ...s, reason: taskSet.has(s.name) ? ("task" as const) : ("persona" as const) }));
  for (const s of skills) {
    const shownText = s.text.trim();
    items.push({ id: `skill:${s.name}`, kind: "skill", source: s.file, sha256: sha256Of(shownText), reason: s.reason, scope: s.scope, text: shownText });
  }
  const manifest = buildManifest({
    round: i.round,
    items,
    candidates: scores,
    ...(chosen && text !== undefined ? { selected: chosen.name } : {}),
    ...(i.override ? { override: i.override } : {}),
    missingSkills: resolved.missing,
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
