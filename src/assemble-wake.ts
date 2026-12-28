import { belowTopK, noteVersion, wholeVersion, type CallSource } from "./context-calls.js";
import { readFileCapped } from "./fs-util.js";
import type { ContextItem } from "./context-select.js";
import type { Plan } from "./plan.js";
import path from "node:path";
import { assemble, personaDirs, personaInputs, type Assembled } from "./assemble.js";
import { loadProjectRaw, type ResolvedAgent, type ResolvedProject } from "./config.js";
import {
  MAX_KEYWORDS,
  MEMORY_RETRIEVAL_DEFAULTS,
  memoryRetrievalRoots,
  retrievalKeywords,
  retrieveMemory,
  retrieveMemoryFromRoots,
  splitTopK,
  withNearMisses,
  type MemoryRetrievalDeps,
  type MemoryRetrievalResult,
  type MemoryRetrievalSettings,
  type MemoryRoot,
} from "./memory-retrieval.js";
import { memoryRetrievalIds, memoryRetrievalItems } from "./memory-retrieval-context.js";
import { skillRoots } from "./knowledge.js";
import { homePaths } from "./paths.js";
import { PERSONA_SELECTION, PERSONA_WEIGHTS, scorePersonas } from "./persona.js";

export { skillRoots };

export interface AssembleWakeInput {
  project: ResolvedProject;
  agent: ResolvedAgent;
  runDir: string;
  /** 1-based wake number: one `stages/assemble-r<round>` folder per wake. */
  round: number;
  /** The original task text, so the persona stays the same when a later wake carries review feedback. */
  taskText: string;
  /** What the retrieval query is built from this wake. */
  query: string;
  override?: string;
  plan?: Plan;
  /** `skills:` from the task file. */
  taskSkills?: string[];
  /** The task is read-only and names no change to look at. */
  noDiff?: boolean;
  roots?: ReturnType<typeof skillRoots>;
  settings: MemoryRetrievalSettings;
  /** The repo the agent works in; its AGENTS.md and CLAUDE.md are recorded as the fixed instructions. */
  repoDir: string;
  /** Injected only by tests: how memory roots are read. */
  deps?: MemoryRetrievalDeps;
}
export interface WakeAssembly extends Assembled {
  roots: ReturnType<typeof skillRoots>;
  personaOptions: ReturnType<typeof personaInputs>;
  /** What is loaded. Entries the plan excluded are only in the manifest. */
  retrieved: MemoryRetrievalResult;
  /** `retrieved` as prompt items, with the ids the manifest uses. */
  memoryItems: ContextItem[];
  /** For the call record: each listed note's own digest and scope, and the notes that matched below the top K. */
  noteFacts: Map<string, { version: string | null; scope: string }>;
  /** `personaRoots` with their scopes. */
  personaMemory: MemoryRoot[];
  below: CallSource[];
  /** Memory folders searched because of the selected persona. */
  personaRoots: string[];
  /** Where the sealed manifest goes: the caller writes it once the context selector has run (see `sealManifest`). */
  stageDir: string;
}

/** Retrieval settings a pipeline run uses when `dispatcher.memory_retrieval` is not turned on: memory is loaded per task either way. */
export const PIPELINE_MEMORY_DEFAULTS: MemoryRetrievalSettings = MEMORY_RETRIEVAL_DEFAULTS;

/**
 * A persona's memory signal is its best hit divided by the best scanned hit, but never by less than this. Without a floor a lone contender
 * with a one-word hit would score a full 1.0. Retrieval adds the weight of every matching keyword (default weights 3/3/3/1), and the best
 * hits seen on real task texts were 7 to 12, so 8 is about "two title or tag matches plus content". Not yet calibrated on eval data.
 */
export const MEMORY_SIGNAL_FLOOR = 8;

export function implementationRoleFilter(project: ResolvedProject) {
  const reviewers = loadProjectRaw(project.home, project.name).reviewers ?? {};
  // The built-in Team inspector lives in agents, separate from the Solo reviewer table.
  return (name: string) => name !== "inspector" && !Object.hasOwn(reviewers, name) && name !== project.pipeline.reviewer && !/(^|-)reviewer$/.test(name);
}

function wakePersonas(i: AssembleWakeInput, eligible: (name: string) => boolean) {
  const { project } = i;
  const library = new Map(personaDirs([project.paths.agentsDir, homePaths(project.home).globalAgentsDir]).map(({ name, dir }) => [name, dir]));
  for (const agent of Object.values(project.agents)) {
    if (!agent.instance) library.set(agent.name, path.dirname(agent.agentMd));
  }
  return [...library].flatMap(([name, dir]) => {
    if (!eligible(name)) return [];
    const configured = project.agents[name]?.agentMd;
    const descriptionFile = configured ?? (path.dirname(dir) === project.paths.agentsDir ? path.join(dir, "AGENT.md") : undefined);
    return [{ name, dir, descriptionFile, executor: name === i.agent.name }];
  });
}

/** Memories the plan excluded that this wake's search did not find again: the decision still stands, so the manifest still says so. */
function unmatchedExclusions(plan: Plan | undefined, listed: ReadonlySet<string>, ids: Set<string>) {
  return (plan?.choice.exclude ?? []).flatMap(({ id: planned, source, reason }) => {
    const scope = /^memret:([^:]+):/.exec(planned)?.[1];
    if (!scope || listed.has(source)) return [];
    // Another folder's note may have the id by now.
    let id = planned;
    for (let n = 2; ids.has(id); n++) id = `${planned}#${n}`;
    ids.add(id);
    const text = readFileCapped(source, 64 * 1024)?.text.trim() ?? "";
    return [{ id, source, scope, text, exclusion: { stage: "plan" as const, reason } }];
  });
}

/** Pick a role, retrieve authorized memory and record the wake's context. */
export function assembleWake(i: AssembleWakeInput): WakeAssembly {
  const eligible = implementationRoleFilter(i.project);
  const reviewer = eligible(i.agent.name) ? undefined : i.agent.name;
  const roots = i.roots ?? skillRoots(i.project, reviewer);
  const dirs = reviewer ? [] : wakePersonas(i, eligible);
  // Memory adds at most PERSONA_WEIGHTS.memory to a score. A persona that cannot reach the threshold even with a perfect memory hit
  // is never scanned (each scan costs ~70 ms, and a library holds dozens of personas): its memory signal stays 0 and is not evaluated.
  const personaOptions = personaInputs(dirs.map((d) => ({ ...d, memory: 0 })));
  const cheap = scorePersonas(i.taskText, personaOptions);
  const contenders = new Set(cheap.filter((s) => s.total >= PERSONA_SELECTION.threshold - PERSONA_WEIGHTS.memory).map((s) => s.name));
  const raw = new Map<string, number>();
  for (const d of dirs) {
    if (!contenders.has(d.name)) continue;
    const hit = retrieveMemoryFromRoots(i.query, () => [{ scope: "project", dir: path.join(i.project.paths.root, "memory", d.name) }], i.settings, i.deps);
    raw.set(d.name, hit.entries[0]?.score ?? 0);
  }
  const top = Math.max(MEMORY_SIGNAL_FLOOR, ...raw.values());
  const candidates = dirs.map((d) => ({ ...d, memory: Math.min(1, (raw.get(d.name) ?? 0) / top) }));

  // Retrieval needs the chosen persona's memory root, and the choice needs retrieval scores: score first, then retrieve once more with the root.
  const preview = assemble({ plan: i.plan, taskText: i.taskText, ...(i.override ? { override: i.override } : {}), round: i.round, candidates, instructionFiles: [] });
  // A configured role can inherit a global AGENT.md while keeping its notes in the project.
  // Never bring another member's task directory into the execution context.
  const selected = preview.persona;
  const member = selected && i.project.agents[selected.name];
  const extra = member && member.agentMd === selected?.agentMd
    ? memoryRetrievalRoots(member).filter((root) => root.scope === "global" || root.scope === "project")
    : selected ? [{ scope: "project" as const, dir: path.join(i.project.paths.root, "memory", selected.name) }] : [];
  const memory = i.plan?.choice.memory;
  // Reserve at most a quarter of the keyword budget for hints, even on long mail.
  // Joined words lose their hyphens, so take the alias phrases ("sign-in") along here.
  const hint = memory?.hint ? retrievalKeywords(memory.hint) : [];
  const reserved = hint.slice(0, MAX_KEYWORDS / 4);
  const own = reserved.length ? retrievalKeywords(i.query) : [];
  // Keywords are lowercase, which would hide proper names, so keep the original text when nothing has to be cut.
  const fits = hint.length === reserved.length && own.length + hint.length <= MAX_KEYWORDS;
  const query = !reserved.length ? i.query
    : fits ? `${i.query}\n${memory!.hint}`
    : [...own.slice(0, MAX_KEYWORDS - reserved.length), ...reserved].join(" ");
  // An automatically selected project role replaces role context, while explicit and metadata personas remain additive.
  const owner = selected?.inferred && selected.name !== i.agent.name
    ? { ...i.agent, memory: { task: i.agent.memory.task } }
    : i.agent;
  const { selected: found, below: ranked } = splitTopK(retrieveMemory(query, owner, withNearMisses(i.settings), i.deps, extra, memory?.scopes), i.settings.topK);
  const exclusionOf = (file: string) => i.plan?.choice.exclude?.find((x) => x.source === file);
  // Loaded entries come first, so their ids are the same with or without the ones behind them.
  const retrieved = { ...found, entries: found.entries.filter((e) => !exclusionOf(e.path)) };
  // An excluded note is listed as such wherever it ranks now, never as merely "below the top K".
  const listed = [...retrieved.entries, ...[...found.entries, ...ranked].filter((e) => exclusionOf(e.path))];
  const below = ranked.filter((e) => !exclusionOf(e.path));
  const all = { ...found, entries: [...listed, ...below] };

  // What the agent is shown for a memory is the whole block, not the bare excerpt: keep that, so a snapshot matches the prompt.
  const ids = memoryRetrievalIds(all);
  const blocks = memoryRetrievalItems(all);
  const unmatched = unmatchedExclusions(i.plan, new Set(listed.map((e) => e.path)), new Set(ids));
  const assembled = assemble({
    plan: i.plan,
    taskText: i.taskText,
    ...(i.override ? { override: i.override } : {}),
    round: i.round,
    candidates,
    instructionFiles: [path.join(i.repoDir, "AGENTS.md"), path.join(i.repoDir, "CLAUDE.md")],
    // The id is the one the context selector reports for this entry (`memret:` + the entry id), so a dropped one can be marked afterwards.
    memories: [...listed.map((e, n) => {
      const reason = exclusionOf(e.path)?.reason;
      return { id: ids[n]!, source: e.path, scope: e.scope, score: e.score, text: blocks[n]!.content, ...(reason ? { exclusion: { stage: "plan" as const, reason } } : {}) };
    }), ...unmatched],
    noDiff: i.noDiff,
    ...(i.taskSkills?.length ? { taskSkills: i.taskSkills } : {}),
    skillRoots: roots,
  });
  return { ...assembled, roots, personaOptions, retrieved, memoryItems: memoryRetrievalItems(retrieved, "wake"),
    noteFacts: new Map([
      ...listed.map((e, n) => [ids[n]!, { version: noteVersion(e), scope: e.scope }] as const),
      ...unmatched.map((m) => [m.id, { version: wholeVersion(m.source), scope: m.scope }] as const),
    ]),
    personaMemory: extra,
    below:below.map((e, n) => belowTopK(ids[listed.length + n]!, e.scope, noteVersion(e), i.settings.topK)), personaRoots: extra.map((r) => r.dir), stageDir: path.join(i.runDir, "stages", `assemble-r${i.round}`) };
}
