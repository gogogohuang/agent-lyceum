import path from "node:path";
import type { ResolvedAgent } from "./config.js";
import {
  retrieveMemoryFromRoots,
  type MemoryRetrievalDeps,
  type MemoryRetrievalResult,
  type MemoryRetrievalSettings,
  type MemoryRoot,
} from "../packages/lyceum-ctx-tool/src/core/memory-retrieval.js";

export * from "../packages/lyceum-ctx-tool/src/core/memory-retrieval.js";

/**
 * Authorized memory roots for an agent: shared global, shared project, then
 * memoryDirs (global → project → task), then any `extra` roots (e.g. a selected
 * persona's memory). Dedupe by resolved path (first wins);
 * inode dedupe of live pins happens again inside snapshotMemoryRoots.
 */
export function memoryRetrievalRoots(agent: ResolvedAgent, extra: readonly MemoryRoot[] = []): MemoryRoot[] {
  const ordered: MemoryRoot[] = [];
  if (agent.sharedMemory?.global) ordered.push({ scope: "shared-global", dir: agent.sharedMemory.global });
  if (agent.sharedMemory?.project) ordered.push({ scope: "shared-project", dir: agent.sharedMemory.project });
  if (agent.memory.global) ordered.push({ scope: "global", dir: agent.memory.global });
  if (agent.memory.project) ordered.push({ scope: "project", dir: agent.memory.project });
  if (agent.memory.task) ordered.push({ scope: "task", dir: agent.memory.task });
  ordered.push(...extra);

  const seen = new Set<string>();
  const out: MemoryRoot[] = [];
  for (const root of ordered) {
    const key = path.resolve(root.dir);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ scope: root.scope, dir: key });
  }
  return out;
}

export function retrieveMemoryDefault(
  query: string,
  agent: ResolvedAgent,
  settings: MemoryRetrievalSettings,
  deps?: MemoryRetrievalDeps,
  extra?: readonly MemoryRoot[],
  scopes?: readonly MemoryRoot["scope"][],
) {
  return retrieveMemoryFromRoots(query, () => memoryRetrievalRoots(agent, extra).filter(r => !scopes?.length || scopes.includes(r.scope)), settings, deps);
}

type RetrieveMemoryFn = typeof retrieveMemoryDefault;
let retrieveMemoryImpl: RetrieveMemoryFn = retrieveMemoryDefault;

/** Test-only seam: replace `retrieveMemory`. Pass `undefined` to restore. */
export function setRetrieveMemoryForTest(fn: RetrieveMemoryFn | undefined): void {
  retrieveMemoryImpl = fn ?? retrieveMemoryDefault;
}

/** Retrieve task-relevant memories (overridable in tests via {@link setRetrieveMemoryForTest}). */
export function retrieveMemory(
  query: string,
  agent: ResolvedAgent,
  settings: MemoryRetrievalSettings,
  deps?: MemoryRetrievalDeps,
  extra?: readonly MemoryRoot[],
  scopes?: readonly MemoryRoot["scope"][],
): MemoryRetrievalResult {
  return retrieveMemoryImpl(query, agent, settings, deps, extra, scopes);
}
