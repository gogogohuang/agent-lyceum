import type { Plan } from "./plan.js";
import fs from "node:fs";
import path from "node:path";
import { assemble, personaDirs, personaInputs, type Assembled } from "./assemble.js";
import type { ResolvedAgent, ResolvedProject } from "./config.js";
import {
  extractKeywords,
  MAX_KEYWORDS,
  MEMORY_RETRIEVAL_DEFAULTS,
  memoryRetrievalRoots,
  retrieveMemory,
  retrieveMemoryFromRoots,
  type MemoryRetrievalDeps,
  type MemoryRetrievalResult,
  type MemoryRetrievalSettings,
} from "./memory-retrieval.js";
import { memoryRetrievalIds, memoryRetrievalItems } from "./memory-retrieval-context.js";
import { homePaths } from "./paths.js";
import { PERSONA_SELECTION, PERSONA_WEIGHTS, scorePersonas } from "./persona.js";

export function skillRoots(project: ResolvedProject) {
  return [
    { scope: "project" as const, dir: project.paths.skillsDir },
    { scope: "global" as const, dir: homePaths(project.home).globalSkillsDir },
  ];
}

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
  settings: MemoryRetrievalSettings;
  /** The repo the agent works in; its AGENTS.md and CLAUDE.md are recorded as the fixed instructions. */
  repoDir: string;
  /** Injected only by tests: how memory roots are read. */
  deps?: MemoryRetrievalDeps;
}
export interface WakeAssembly extends Assembled {
  retrieved: MemoryRetrievalResult;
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

function wakePersonas(i: AssembleWakeInput) {
  const library = personaDirs([i.project.paths.agentsDir, homePaths(i.project.home).globalAgentsDir]);
  const known = new Set(library.map((d) => d.name));
  for (const agent of Object.values(i.project.agents)) {
    if (!known.has(agent.name) && !agent.instance) library.push({ name: agent.name, dir: path.dirname(agent.agentMd) });
  }
  return library
    .filter(({ name }) => name !== i.agent.name && (name === i.override || (name !== i.project.pipeline.reviewer && !/(^|-)reviewer$/.test(name))))
    .map((d) => {
      const configured = i.project.agents[d.name]?.agentMd;
      if (!known.has(d.name)) return { ...d, descriptionFile: configured };
      // Keep metadata and explicit overrides on their existing library paths.
      if (i.override || fs.existsSync(path.join(d.dir, "persona.yaml"))) return d;
      const local = path.dirname(d.dir) === i.project.paths.agentsDir;
      return { ...d, descriptionFile: configured ?? (local ? path.join(d.dir, "AGENT.md") : undefined) };
    });
}

/**
 * Pick the persona for this task, retrieve memory from the agent's own roots plus the chosen persona's, and write the manifest.
 * The agent itself is not a candidate: its own memory is searched anyway. Memory scores are relative to the best persona that was scanned (see `MEMORY_SIGNAL_FLOOR`).
 */
export function assembleWake(i: AssembleWakeInput): WakeAssembly {
  const dirs = wakePersonas(i);
  // Memory adds at most PERSONA_WEIGHTS.memory to a score. A persona that cannot reach the threshold even with a perfect memory hit
  // is never scanned (each scan costs ~70 ms, and a library holds dozens of personas): its memory signal stays 0 and is not evaluated.
  const cheap = scorePersonas(i.taskText, personaInputs(dirs.map((d) => ({ ...d, memory: 0 }))));
  const contenders = new Set(cheap.filter((s) => s.total >= PERSONA_SELECTION.threshold - PERSONA_WEIGHTS.memory).map((s) => s.name));
  const raw = new Map<string, number>();
  for (const d of dirs) {
    if (!contenders.has(d.name)) continue;
    const hit = retrieveMemoryFromRoots(i.query, () => [{ scope: "project", dir: path.join(d.dir, "memory") }], i.settings, i.deps);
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
    : selected ? [{ scope: "project" as const, dir: selected.memoryDir }] : [];
  const memory = i.plan?.choice.memory;
  // Reserve at most a quarter of the keyword budget for hints, even on long mail.
  const hint = memory?.hint ? extractKeywords(memory.hint).slice(0, MAX_KEYWORDS / 4) : [];
  const query = hint.length ? [...extractKeywords(i.query).slice(0, MAX_KEYWORDS - hint.length), ...hint].join(" ") : i.query;
  const retrieved = retrieveMemory(query, i.agent, i.settings, i.deps, extra, memory?.scopes);

  // What the agent is shown for a memory is the whole block, not the bare excerpt: keep that, so a snapshot matches the prompt.
  const ids = memoryRetrievalIds(retrieved);
  const blocks = memoryRetrievalItems(retrieved);
  const assembled = assemble({
    plan: i.plan,
    taskText: i.taskText,
    ...(i.override ? { override: i.override } : {}),
    round: i.round,
    candidates,
    instructionFiles: [path.join(i.repoDir, "AGENTS.md"), path.join(i.repoDir, "CLAUDE.md")],
    // The id is the one the context selector reports for this entry (`memret:` + the entry id), so a dropped one can be marked afterwards.
    memories: retrieved.entries.map((e, n) => ({ id: ids[n]!, source: e.path, scope: e.scope, score: e.score, text: blocks[n]!.content })),
    ...(i.taskSkills?.length ? { taskSkills: i.taskSkills } : {}),
    skillRoots: skillRoots(i.project),
  });
  return { ...assembled, retrieved, stageDir: path.join(i.runDir, "stages", `assemble-r${i.round}`) };
}
