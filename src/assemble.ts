import type { Plan } from "./plan.js";
import { REQUIRED_SECTIONS } from "./format.js";
import { readPersona } from "./prompt.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { extractKeywords } from "./memory-retrieval.js";
import fs from "node:fs";
import path from "node:path";
import { buildManifest, sha256Of, type BuiltManifest, type Exclusion, type ManifestItemInput } from "./context-manifest.js";
import { PERSONA_SELECTION, parsePersonaMeta, scorePersonas, selectPersona, type PersonaInput, type PersonaMeta, type PersonaScore } from "./persona.js";
import { discoverSkills, gateSkills, resolveSkills, type ResolvedSkill, type SkillRoot } from "./skills.js";

export interface PersonaCandidate {
  name: string;
  /** `agents/<name>`: holds AGENT.md, an optional persona.yaml and memory/. */
  dir: string;
  /** Only project roles may be inferred from prose. */
  descriptionFile?: string;
  executor?: boolean;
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
  memories?: { id: string; source: string; scope: string; /** Absent: excluded by the plan, and not found by this wake's search. */ score?: number; text: string; exclusion?: Exclusion }[];
  /** The task is read-only and names no change to look at. */
  noDiff?: boolean;
  /** `skills:` from the task file, and where skill folders live (project first). */
  taskSkills?: string[];
  skillRoots?: SkillRoot[];
}
export interface Assembled {
  manifest: BuiltManifest;
  /** Found but left out, so a keyword match must not bring them back. */
  excludedSkills: string[];
  /** Task skills first, then the chosen persona's; each name once. */
  skills: (ResolvedSkill & { reason: "task" | "persona" | "plan" })[];
  persona?: { inferred: boolean; name: string; agentMd: string; text: string; memoryDir: string };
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
  return collectInputs(candidates, warnings, new Set());
}

function collectInputs(candidates: readonly PersonaCandidate[], warnings: string[], rejected: Set<string>): PersonaInput[] {
  return candidates
    .filter((c) => !c.name.endsWith("-reviewer"))
    .map((c) => {
      const meta = readMeta(c, warnings);
      if (meta === null) rejected.add(c.name);
      return { name: c.name, memory: c.memory, ...(meta ? { meta } : {}) };
    });
}

// Only an absent entry (undefined) allows prose fallback. A rejected entry returns null.
function readMeta(c: Pick<PersonaCandidate, "name" | "dir">, warnings: string[]): PersonaMeta | null | undefined {
  const reject = (reason: string) => {
    const warning = `persona.yaml of ${c.name.slice(0, 64)} ignored: ${reason}`;
    if (!warnings.includes(warning)) warnings.push(warning);
    return null;
  };
  let file = path.join(c.dir, "persona.yaml");
  let entry: fs.Stats;
  try {
    entry = fs.lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : reject("cannot inspect file permissions");
  }
  if (entry.isSymbolicLink()) {
    try {
      const root = fs.realpathSync.native(c.dir);
      file = fs.realpathSync.native(file);
      const relative = path.relative(root, file);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return reject("link target outside role directory");
      }
    } catch {
      return reject("broken or inaccessible link");
    }
  }
  const read = readRegularFileCappedNoFollow(file, 64 * 1024);
  if (!read.ok) return reject("expected a readable regular file");
  if (read.truncated) return reject("exceeds 64 KiB");
  try {
    return parsePersonaMeta(new TextDecoder("utf-8", { fatal: true }).decode(read.buf));
  } catch {
    return reject("invalid YAML or persona fields");
  }
}

// Description matches use the existing plan format with no metadata or memory contribution.
export function descriptionScore(score: PersonaScore | undefined) {
  return score?.total && !score.scope && !score.keywords && !score.memory ? score.total : undefined;
}

// Normalize explicit domain labels only. API and testing occur on both sides.
function domain(words: Set<string>) {
  const back = words.has("後端") || words.has("backend");
  const front = words.has("前端") || words.has("frontend");
  return back === front ? undefined : back ? "backend" : "frontend";
}

// Role descriptions are short prose, where words like "scope" or "changes" would shift scores. Search still accepts them.
const HEADING_WORDS = new Set(extractKeywords(Object.values(REQUIRED_SECTIONS).flat().join(" ")));

function terms(text: string): string[] {
  return extractKeywords(text).filter((word) => !HEADING_WORDS.has(word) && !/^(fix|update|run|修復|修正|執行|修改)$/.test(word));
}

function byScore(a: PersonaScore, b: PersonaScore) {
  return b.total - a.total || a.name.localeCompare(b.name);
}

function descriptionScores(query: string[], descriptions: { name: string; text: string }[], expected: ReturnType<typeof domain>, kind: "persona" | "skill" | "domain-skill") {
  const denominator = kind === "persona" ? Math.min(query.length, 8) : query.length;
  return descriptions.map(({ name, text }) => {
    const words = new Set(terms(text));
    const hits = query.filter((word) => words.has(word));
    const strong = hits.length >= 2 && hits.some((word) => !/^(tests?|testing|測試|code|程式)$/.test(word));
    const actual = domain(words);
    const overlap = strong ? hits.length / Math.max(denominator, hits.length) : 0;
    const conflict = expected && actual && expected !== actual;
    const missing = kind === "domain-skill" && !actual;
    const floor = kind === "persona" && expected && expected === actual ? PERSONA_SELECTION.threshold : 0;
    const total = conflict || missing ? 0 : Math.max(overlap, floor);
    return { name, total, scope: 0, keywords: 0, memory: 0 };
  });
}

function inferPersona(task: string, candidates: PersonaCandidate[], inputs: PersonaInput[], rejected: Set<string>) {
  const byName = new Map(candidates.map((c) => [c.name, c]));
  const descriptions = inputs.map(({ name, meta }) => {
    const c = byName.get(name)!;
    // Skills alone do not define a matching rule. Invalid metadata still disables inference.
    const eligible = meta ? !meta.scope.length && !meta.keywords.length : !rejected.has(name);
    const read = eligible && c.descriptionFile ? readRegularFileCappedNoFollow(c.descriptionFile, 4096) : undefined;
    return { name, text: read?.ok ? read.buf.toString("utf8") : "" };
  });
  const query = terms(task);
  return descriptionScores(query, descriptions, domain(new Set(query)), "persona");
}

export function skillManifestItem(s: ResolvedSkill & { reason: string }): ManifestItemInput {
  const text = s.text.trim() + (s.truncated ? "\n[skill truncated: read the file for the rest]" : "");
  return { id: "skill:" + s.name, kind: "skill", source: s.file, sha256: sha256Of(text), reason: s.reason, scope: s.scope, text };
}

export function skillSummaries(roots: SkillRoot[], explicit: string[] = []) {
  return discoverSkills(roots, explicit).map(({ name, summary }) => ({ name, summary }));
}

export function roleSkills(role: { name: string; dir: string; text: string }, task: string, roots: SkillRoot[], explicit: boolean, warnings: string[] = []): string[] {
  const meta = readMeta(role, warnings);
  if (meta !== undefined || explicit) return meta?.skills ?? [];
  if (!roots.length) return [];
  const words = new Set(terms(role.text.slice(0, 4096)));
  const taskWords = terms(task);
  const roleDomain = domain(words);
  const taskDomain = domain(new Set(taskWords));
  if (roleDomain && taskDomain && roleDomain !== taskDomain) return [];
  const shared = taskWords.filter((word) => words.has(word));
  // A terse role may share only the domain. Require a second task hit in that skill.
  const sparse = shared.length < 2;
  if (sparse && (!roleDomain || roleDomain !== taskDomain)) return [];
  const summaries = skillSummaries(roots).map(({ name, summary }) => ({ name, text: summary }));
  const scores = descriptionScores(sparse ? taskWords : shared, summaries, roleDomain ?? taskDomain, sparse ? "domain-skill" : "skill");
  const match = selectPersona(scores.sort(byScore));
  return match ? [match] : [];
}

/**
 * Decide what a solo instance is told besides the task. Deterministic: no model call, and the same inputs give the same manifest.
 * A `*-reviewer` is never chosen by score (the reviewer comes from config); an explicit `persona:` may name any candidate.
 */
export function assemble(i: AssembleInput): Assembled {
  const warnings: string[] = [];
  const rejected = new Set<string>();
  const inputs = collectInputs(i.candidates, warnings, rejected);
  // A later wake may carry different mail. Keep the original scores for a pinned choice,
  // but never reintroduce a candidate excluded by the current reviewer policy.
  const names = new Set(inputs.map((input) => input.name));
  const pinned = !i.override && i.plan?.source === "deterministic"
    ? i.plan.baseline.persona_candidates.filter((s) => names.has(s.name)) : undefined;
  const metadata = pinned ?? scorePersonas(i.taskText, inputs);
  // Keep qualifying metadata (including ambiguous ties) authoritative.
  const fallback = !pinned && !i.override && (metadata[0]?.total ?? 0) < PERSONA_SELECTION.threshold;
  const descriptions = fallback ? new Map(inferPersona(i.taskText, i.candidates, inputs, rejected).map((s) => [s.name, s])) : undefined;
  const executor = i.candidates.find((c) => c.executor);
  const scores = pinned ?? metadata.map((s) => {
    const description = descriptions?.get(s.name);
    return description?.total ? description : s;
  })
    .filter((s) => s.name !== executor?.name || s.total > 0)
    .sort(byScore);
  const automatic = selectPersona(scores);
  const wanted = i.override === "none" ? undefined : (i.override ?? (i.plan ? i.plan.choice.persona : automatic));
  const chosen = wanted ? i.candidates.find((c) => c.name === wanted) : undefined;
  // A plan can select a project role independently of its baseline score.
  const score = scores.find((s) => s.name === wanted);
  const inferred = !i.override && !!chosen?.descriptionFile && (i.plan?.source === "common-agent" ||
    descriptionScore(score) !== undefined);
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
    items.push({ id: `persona:${chosen.name}`, kind: "persona", source: agentMd, sha256: sha256Of(shownText), reason: i.override ? "override" : i.plan?.source === "common-agent" ? "plan" : inferred ? "AGENT.md description" : "scope+keywords+memory", text: shownText });
  }
  for (const m of i.memories ?? []) {
    items.push({ id: m.id, kind: "memory", source: m.source, sha256: sha256Of(m.text), reason: "retrieval", scope: m.scope, ...(m.score === undefined ? {} : { score: m.score }), text: m.text, ...(m.exclusion ? { exclusion: m.exclusion } : {}) });
  }
  // A persona's own skills only come with a persona that is actually loaded.
  const personaSkills = chosen && text !== undefined ? roleSkills({ ...chosen, text }, i.taskText, i.skillRoots ?? [], Boolean(i.taskSkills?.length || i.plan?.source === "common-agent"), warnings) : [];
  const taskSet = new Set(i.taskSkills ?? []);
  // Deterministic skills already come from directives and the current persona.
  const planned = i.plan?.source === "common-agent" ? i.plan.choice.skills : [];
  const skillNames = [...new Set([...(i.taskSkills ?? []), ...planned, ...personaSkills])];
  const resolved = resolveSkills(skillNames, i.skillRoots ?? []);
  const wantedSkills = resolved.found.map((s) => ({ ...s, reason: taskSet.has(s.name) ? ("task" as const) : planned.includes(s.name) ? ("plan" as const) : ("persona" as const) }));
  const { loaded: skills, excluded } = gateSkills(wantedSkills, i.taskSkills ?? [], { exclude: i.plan?.choice.exclude, noDiff: i.noDiff });
  // A skill the plan excluded stays on record although nothing asks for it this time.
  const barred = (i.plan?.choice.exclude ?? []).filter((e) => e.id.startsWith("skill:") && !skillNames.includes(e.id.slice("skill:".length)));
  for (const s of resolveSkills(barred.map((e) => e.id.slice("skill:".length)), i.skillRoots ?? []).found) {
    const planned = barred.find((e) => e.source === s.file);
    if (planned) excluded.push({ skill: { ...s, reason: "plan" }, exclusion: { stage: "plan", reason: planned.reason } });
  }
  items.push(...skills.map(skillManifestItem), ...excluded.map(({ skill, exclusion }) => ({ ...skillManifestItem(skill), exclusion })));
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
  return { manifest, skills, excludedSkills: excluded.map((e) => e.skill.name), ...(chosen && agentMd && text !== undefined ? { persona: { inferred, name: chosen.name, agentMd, text, memoryDir: path.join(chosen.dir, "memory") } } : {}) };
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
