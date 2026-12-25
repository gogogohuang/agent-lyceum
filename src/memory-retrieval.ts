import fs from "node:fs";
import path from "node:path";
import { collectCandidates, type Grant } from "../packages/lyceum-ctx-tool/src/core/context-candidates.js";
import type { ResolvedAgent } from "./config.js";
import {
  extractKeywords,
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

/** Build fresh, explicit SDK grants. Never infer a root from the repository or cwd. */
export function authorizedMemory(query: string, roots: MemoryRoot[], settings: MemoryRetrievalSettings): MemoryRetrievalResult {
  if (!extractKeywords(query).length) return retrieveMemoryFromRoots(query, [], settings);
  const sources: Grant[] = [];
  let unsafe = 0;
  for (const [index, { scope, dir }] of roots.entries()) {
    try {
      if (!fs.lstatSync(dir).isDirectory()) {
        unsafe++;
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unsafe++;
      continue;
    }
    sources.push({ scope, dir, id: scope + "-" + index, root: "root-" + index });
  }
  try {
    const { batch, entries } = collectCandidates({ query, sources, settings, delivery: "excerpt" });
    const { candidates, scanTruncated, skips, durationMs } = batch;
    if (unsafe) skips.unsafe_path = (skips.unsafe_path ?? 0) + unsafe;
    return { entries, candidates, scanTruncated, skips, durationMs };
  } catch {
    // A replaced or overlapping grant invalidates this optional batch. Never retry with broader authority.
    return { entries: [], candidates: 0, scanTruncated: false, skips: { io: 1 }, durationMs: 0 };
  }
}

export function retrieveMemoryDefault(
  query: string,
  agent: ResolvedAgent,
  settings: MemoryRetrievalSettings,
  deps?: MemoryRetrievalDeps,
  extra?: readonly MemoryRoot[],
  scopes?: readonly MemoryRoot["scope"][],
) {
  const roots = memoryRetrievalRoots(agent, extra).filter(r => !scopes?.length || scopes.includes(r.scope));
  return deps ? retrieveMemoryFromRoots(query, roots, settings, deps) : authorizedMemory(query, roots, settings);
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

/** How many matches past the top K are looked at, only to record that they were not selected. */
const NEAR_MISSES = 10;

export const withNearMisses = (settings: MemoryRetrievalSettings): MemoryRetrievalSettings =>
  ({ ...settings, topK: Math.max(settings.topK, Math.min(50, settings.topK + NEAR_MISSES)) });

/** Split a result retrieved {@link withNearMisses} into what `topK` selects and what ranked just below it. */
export function splitTopK(result: MemoryRetrievalResult, topK: number) {
  return { selected: { ...result, entries: result.entries.slice(0, topK) }, below: result.entries.slice(topK) };
}
