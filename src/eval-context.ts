import {cacheEval} from "./cache-eval.js";
import {dailySkills} from "./skill-assessment.js";
import {readContextCalls} from "./context-calls.js";
import { sessionHistory } from "./session-history.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ResolvedAgent, ResolvedProject } from "./config.js";
import { countInjections, type DupReport, type DupSource, findDuplicates } from "./context-dup.js";
import type { EvalRun } from "./eval-metrics.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { memoryRetrievalRoots } from "./memory-retrieval.js";
import { commonFile } from "./policy.js";
import { COMMON_LIMIT, CONTEXT_LIMIT, MEMORY_INDEX_LIMIT, PERSONA_LIMIT } from "./prompt.js";
import { listRecords, RECORD_KINDS, recordsViewParts } from "./records.js";
import { readWakeMetricsForRun } from "./wake-metrics-read.js";

/** An agent whose same-prompt duplicate text reaches this many bytes makes the verdict "significant". */
export const DUP_SIGNIFICANT_BYTES = 1024;

const TOP_GROUPS = 3;
const TOP_INJECTIONS = 10;

export interface InjectionCount {
  label: string;
  count: number;
}

const provenance = {
  currentFiles: ["agents", "crossFile", "skippedFiles", "significant"],
  historicalSamples: ["injections", "requiredInjections", "wakesWithItems", "sessions", "cache", "automaticSkills"],
  historicalPromptFileBytes: "unknown",
  historicalPromptDuplication: "unknown",
} as const;

export interface ContextAuditReport {
  provenance: typeof provenance;
  cache?:ReturnType<typeof cacheEval>;
  automaticSkills?:ReturnType<typeof dailySkills>;
  sessions?: {run:string; history:ReturnType<typeof sessionHistory>}[];
  agents: { name: string; promptFileBytes: number; samePromptDuplicateBytes: number; groups: DupReport["groups"] }[];
  crossFile: { persona: DupReport };
  /** Optional context items (mail, retrieved memory, environment facts) by path-free label. */
  injections: InjectionCount[] | null;
  /** Memory indexes recorded in sampled wakes. */
  requiredInjections: InjectionCount[] | null;
  wakesWithItems: number | null;
  skippedFiles: number;
  significant: boolean;
}

interface Skips {
  n: number;
}

/**
 * Read one regular file the way the prompt builder does, cut at `limit` bytes (never through a symlink).
 * A refusal counts as skipped; a missing optional file does not.
 */
function readSource(file: string, limit: number, label: string, kind: DupSource["kind"], skips: Skips): DupSource | undefined {
  const r = readRegularFileCappedNoFollow(file, limit);
  if (!r.ok) {
    if (r.reason !== "open_error:ENOENT") skips.n += 1;
    return undefined;
  }
  return { label, kind, text: r.buf.toString("utf8") };
}

/** One memory dir's `MEMORY.md` index, cut at the prompt limit. A missing dir is normal; a symlinked or non-directory one is skipped. */
function memoryIndex(dir: string, scope: string, skips: Skips): DupSource | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return undefined;
  }
  if (!st.isDirectory()) {
    skips.n += 1;
    return undefined;
  }
  return readSource(path.join(dir, "MEMORY.md"), MEMORY_INDEX_LIMIT, `memory:${scope}/MEMORY.md`, "memory", skips);
}

/** Project-wide prompt parts, read once: COMMON.md and the records each wake shows whole. */
function projectSources(project: ResolvedProject, skips: Skips): DupSource[] {
  const out: DupSource[] = [];
  const common = readSource(commonFile(project), COMMON_LIMIT, "COMMON.md", "common", skips);
  if (common) out.push(common);
  for (const kind of RECORD_KINDS) {
    for (const r of recordsViewParts(listRecords(project, kind), CONTEXT_LIMIT).shown) {
      out.push({ label: `records/${kind}/${r.id}`, kind: "records", text: r.text });
    }
  }
  return out;
}

function shortHash(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 8);
}

/** resolved memory dir -> scope name, across every agent of the project. */
function memoryScopes(project: ResolvedProject): Map<string, string> {
  const scopes = new Map<string, string>();
  for (const agent of Object.values(project.agents)) {
    for (const root of memoryRetrievalRoots(agent)) if (!scopes.has(root.dir)) scopes.set(root.dir, root.scope);
  }
  return scopes;
}

/**
 * A path-free label for an injected context id. `memory:<abs dir>[#n]` (a required memory index) becomes
 * `memory:<scope>[#n]`, or `memory:other#<hash>` for a dir no agent has now. Any other id that looks like it holds a
 * path becomes `<source>:#<hash>`. Other ids (mail ids and the like) are kept.
 */
function injectionLabel(
  ref: { id: string; source: string },
  scopes: Map<string, string>,
  taskRoot: string,
): { label: string; required: boolean } {
  if (ref.id.startsWith("memory:")) {
    const m = /^(.*?)(#\d+)?$/s.exec(ref.id.slice("memory:".length))!;
    const dir = m[1] ?? "";
    if (path.isAbsolute(dir) || /[\\/]/.test(dir)) {
      const resolved = path.resolve(dir);
      const scope = scopes.get(resolved) ?? (resolved.startsWith(taskRoot + path.sep) ? "task" : undefined);
      return { label: scope ? `memory:${scope}${m[2] ?? ""}` : `memory:other#${shortHash(ref.id)}`, required: true };
    }
  }
  if (/[\\/~]/.test(ref.id)) return { label: `${ref.source}:#${shortHash(ref.id)}`, required: false };
  return { label: ref.id, required: false };
}

function toCounts(rows: { includedContext: { id: string }[] }[]): InjectionCount[] {
  return countInjections(rows).map((c) => ({ label: c.id, count: c.count }));
}

export function buildContextAudit(project: ResolvedProject, runs: EvalRun[]): ContextAuditReport {
  const sessions=runs.filter(run=>/^[a-zA-Z0-9_-]+$/.test(run.id)).map(run=>({run:run.id,history:sessionHistory(path.join(project.paths.runs,run.id))}));
  const skips: Skips = { n: 0 };
  const shared = projectSources(project, skips);
  const agents: ContextAuditReport["agents"] = [];
  const personas: DupSource[] = [];
  for (const agent of Object.values(project.agents)) {
    const all: DupSource[] = [];
    const persona = readSource(agent.agentMd, PERSONA_LIMIT, "persona", "persona", skips);
    if (persona) {
      all.push(persona);
      personas.push({ ...persona, label: `persona:${agent.name}` });
    }
    all.push(...shared);
    all.push(...agentMemoryIndexes(agent, skips));
    const dup = findDuplicates(all);
    agents.push({
      name: agent.name,
      promptFileBytes: all.reduce((n, s) => n + Buffer.byteLength(s.text, "utf8"), 0),
      samePromptDuplicateBytes: dup.duplicateBytes,
      groups: dup.groups,
    });
  }

  const scopes = memoryScopes(project);
  const taskRoot = path.resolve(project.paths.taskMemory);
  const optional: { includedContext: { id: string }[] }[] = [];
  const required: { includedContext: { id: string }[] }[] = [];
  for (const run of runs) {
    if (!run.runDir) continue;
    for (const row of readWakeMetricsForRun(run.runDir).rows) {
      if (row.includedContext === undefined) continue;
      const opt: { id: string }[] = [];
      const req: { id: string }[] = [];
      for (const ref of row.includedContext) {
        const l = injectionLabel(ref, scopes, taskRoot);
        (l.required ? req : opt).push({ id: l.label });
      }
      optional.push({ includedContext: opt });
      required.push({ includedContext: req });
    }
  }
  const maxDup = agents.reduce((m, a) => Math.max(m, a.samePromptDuplicateBytes), 0);
  const haveRows = optional.length > 0;
  return {
    provenance,
    automaticSkills:dailySkills(runs.filter(run=>/^[a-zA-Z0-9_-]+$/.test(run.id)).map(run=>({id:run.id,...readContextCalls(path.join(project.paths.runs,run.id))}))),
    sessions,cache:cacheEval(sessions.flatMap(s=>s.history.timeline)),
    agents,
    crossFile: { persona: findDuplicates(personas) },
    injections: haveRows ? toCounts(optional) : null,
    requiredInjections: haveRows ? toCounts(required) : null,
    wakesWithItems: haveRows ? optional.length : null,
    skippedFiles: skips.n,
    significant: maxDup >= DUP_SIGNIFICANT_BYTES,
  };
}

/** The memory indexes in this agent's prompt: shared global/project, then its own global/project/task, each dir once. */
function agentMemoryIndexes(agent: ResolvedAgent, skips: Skips): DupSource[] {
  const out: DupSource[] = [];
  for (const root of memoryRetrievalRoots(agent)) {
    const s = memoryIndex(root.dir, root.scope, skips);
    if (s) out.push(s);
  }
  return out;
}

function pushCounts(lines: string[], counts: InjectionCount[] | null, limit: number): void {
  if (counts === null) lines.push("  unknown");
  else if (counts.length === 0) lines.push("  none");
  else for (const i of counts.slice(0, limit)) lines.push(`  ${i.label}: ${i.count}`);
}

export function formatContextAudit(r: ContextAuditReport): string {
  const lines: string[] = ["Context duplication audit", "", "Current file diagnostics", "Same-prompt duplicates (per agent)"];
  if (r.agents.length === 0) lines.push("  n/a");
  for (const a of r.agents) {
    lines.push(`  ${a.name}: ${a.samePromptDuplicateBytes} B duplicated of ${a.promptFileBytes} B in prompt files`);
    for (const g of a.groups.slice(0, TOP_GROUPS)) lines.push(`    ${g.bytes} B x${g.occurrences}: ${g.labels.join(", ")}`);
  }
  lines.push("", "Cross-file persona duplicates (maintenance cost; not repeated in one prompt)");
  const p = r.crossFile.persona;
  lines.push(`  ${p.duplicateBytes} B`);
  for (const g of p.groups.slice(0, TOP_GROUPS)) lines.push(`    ${g.bytes} B x${g.occurrences}: ${g.labels.join(", ")}`);
  lines.push("", `skipped files: ${r.skippedFiles}`);
  lines.push(r.significant ? `significant duplication (>= ${DUP_SIGNIFICANT_BYTES} B in at least one agent)` : "no significant duplication");
  lines.push("", "Historical samples", "Prompt file bytes and duplication at injection time: unknown");
  lines.push("", `Injection frequency (top ${TOP_INJECTIONS} optional items, recorded includedContext only)`);
  if (r.wakesWithItems !== null) lines.push(`  wakes with includedContext: ${r.wakesWithItems}`);
  pushCounts(lines, r.injections, TOP_INJECTIONS);
  lines.push("", "Required memory indexes (recorded samples only)");
  pushCounts(lines, r.requiredInjections, Number.POSITIVE_INFINITY);
  lines.push("", "per-source byte totals and context bytes before/after selection: run lyceum eval wakes", "");
  for(const {run,history:h} of r.sessions??[]) {
    lines.push(run+" measured "+h.measured+"/"+h.attempts+" attempts, observed rotations "+h.observedRotations+", savings and quality unknown");
    for(const row of h.timeline) lines.push("  "+[row.agent,row.runtime,row.round,row.decision,row.reason,row.before??"?", "→",row.after??"?",row.recovery].join(" "));
  }
  return `${lines.join("\n")}\n`;
}
