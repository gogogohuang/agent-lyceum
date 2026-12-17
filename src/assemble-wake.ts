import path from "node:path";
import { assemble, personaDirs, type Assembled } from "./assemble.js";
import type { ResolvedAgent, ResolvedProject } from "./config.js";
import { writeManifest } from "./context-manifest.js";
import {
  MEMORY_RETRIEVAL_DEFAULTS,
  retrieveMemory,
  retrieveMemoryFromRoots,
  type MemoryRetrievalDeps,
  type MemoryRetrievalResult,
  type MemoryRetrievalSettings,
} from "./memory-retrieval.js";
import { homePaths } from "./paths.js";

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
  settings: MemoryRetrievalSettings;
  /** The repo the agent works in; its AGENTS.md and CLAUDE.md are recorded as the fixed instructions. */
  repoDir: string;
  /** Injected only by tests: how memory roots are read. */
  deps?: MemoryRetrievalDeps;
}
export interface WakeAssembly extends Assembled {
  retrieved: MemoryRetrievalResult;
  manifestFile: string;
}

/** Retrieval settings a pipeline run uses when `dispatcher.memory_retrieval` is not turned on: memory is loaded per task either way. */
export const PIPELINE_MEMORY_DEFAULTS: MemoryRetrievalSettings = MEMORY_RETRIEVAL_DEFAULTS;

/**
 * Pick the persona for this task, retrieve memory from the agent's own roots plus the chosen persona's, and write the manifest.
 * The agent itself is not a candidate: its own memory is searched anyway.
 */
export function assembleWake(i: AssembleWakeInput): WakeAssembly {
  const dirs = personaDirs([i.project.paths.agentsDir, homePaths(i.project.home).globalAgentsDir]).filter((d) => d.name !== i.agent.name);
  const raw = dirs.map((d) => {
    const hit = retrieveMemoryFromRoots(i.query, () => [{ scope: "project", dir: path.join(d.dir, "memory") }], i.settings, i.deps);
    return hit.entries[0]?.score ?? 0;
  });
  const top = Math.max(0, ...raw);
  const candidates = dirs.map((d, n) => ({ ...d, memory: top > 0 ? raw[n]! / top : 0 }));

  // Retrieval needs the chosen persona's memory root, and the choice needs retrieval scores: score first, then retrieve once more with the root.
  const preview = assemble({ taskText: i.taskText, ...(i.override ? { override: i.override } : {}), round: i.round, candidates, instructionFiles: [] });
  const extra = preview.persona ? [{ scope: "project" as const, dir: preview.persona.memoryDir }] : [];
  const retrieved = retrieveMemory(i.query, i.agent, i.settings, i.deps, extra);

  const assembled = assemble({
    taskText: i.taskText,
    ...(i.override ? { override: i.override } : {}),
    round: i.round,
    candidates,
    instructionFiles: [path.join(i.repoDir, "AGENTS.md"), path.join(i.repoDir, "CLAUDE.md")],
    memories: retrieved.entries.map((e) => ({ source: e.path, scope: e.scope, score: e.score, text: e.excerpt })),
  });
  const manifestFile = writeManifest(path.join(i.runDir, "stages", `assemble-r${i.round}`), assembled.manifest);
  return { ...assembled, retrieved, manifestFile };
}
