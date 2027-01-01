import {assessSkills, expectation} from "./skill-assessment.js";
/**
 * One record per model call: which context sources were selected, and which of them the final request carried (#290 P1).
 *
 * Written for every attempt of a wake, a classification, a review and a `call`, whether or not the run has recovery evidence. Holds ids, digests and reasons, never the text. What the
 * runtime then hands the model cannot be seen from here, so `model_received` is always "unknown".
 */
import path from "node:path";
import { z } from "zod";
import type { ContextItem, ContextSelection } from "./context-select.js";
import { type ContextManifest, sha256Of } from "./context-manifest.js";
import { appendJsonLine, readFileCapped, readRegularFileCappedNoFollow } from "./fs-util.js";
import { diagnosticData } from "./redaction.js";

export const CONTEXT_CALLS_FILE = "context-calls.jsonl";
const MAX_BYTES = 64 * 1024 * 1024;

const STAGES = [
  "selection", // a candidate nothing asked for
  "retrieval", // matched the task, ranked below the top K
  "plan", // excluded by the plan
  "task", // ruled out by the task itself
  "resolve", // asked for, not found
  "limit", // cut at a length limit
  "budget", // dropped for dispatcher.max_optional_bytes
  "request", // not in, or not confirmed in, the final request
  "runtime", // loaded by the runtime itself
  "lookup", // read by the agent during the call
] as const;
export interface Loss {
  stage: (typeof STAGES)[number];
  reason: string;
}

/** A source as the prompt builder knows it, before the call. */
export interface CallSource {
  id: string;
  kind: string;
  /** A rule or instruction the agent must have in full. */
  required: boolean;
  /** Digest of the whole source, also when only a part is delivered. null: not known. */
  version: string | null;
  scope?: string;
  selected: boolean;
  /** Loaded because the task or the evaluation requires it, although the model left it out. */
  reconciled?: true;
  /** What is placed in the prompt. Absent: nothing is. */
  text?: string;
  loss?: Loss;
}

const loss = { stage: z.enum(STAGES), reason: z.string() };
const digest = z.string().regex(/^[a-f0-9]{64}$/).nullable();
const sourceRow = z.object({
  id: z.string(),
  kind: z.string(),
  scope: z.string().optional(),
  required: z.boolean(),
  version: digest,
  selected: z.boolean(),
  reconciled: z.literal(true).optional(),
  sent: z.enum(["full", "partial", "none", "unknown"]),
  sent_sha256: digest,
  stage: loss.stage.optional(),
  reason: loss.reason.optional(),
});
/** What the agent read by itself during the call, as far as the runtime reports it. */
export const lookupsSchema = z.strictObject({
  /**
   * `reported`: valid events from the first turn to the end of the process. `partial`: some may be missing, `gaps` says why.
   * `opaque`: no valid event came, so an empty list says nothing.
   */
  coverage: z.enum(["reported", "partial", "opaque"]),
  gaps: z.array(z.string()),
  /** One entry per tool call, in the order they were first seen. The same source read twice is in two entries. */
  events: z.array(z.strictObject({
    item: z.string().nullable(),
    thread: z.string().nullable(),
    /** The turn of this process, from 1. One turn can hold many model requests. */
    turn: z.number().int().nullable(),
    tool: z.string().nullable(),
    /** Places in one count over all starts and ends; null when that event was not seen. */
    started: z.number().int().nullable(),
    completed: z.number().int().nullable(),
    /** `resolved`: everything it read is in `sources`. */
    state: z.enum(["resolved", "unresolved", "unfinished"]),
    sources: z.array(z.strictObject({
      id: z.string(),
      kind: z.string(),
      scope: z.string().optional(),
      /** Known only when the whole source came out. */
      version: digest,
      /** What the tool gave back to the runtime. It does not say what the runtime then put in a model request. */
      returned: z.enum(["full", "unknown"]),
      /** false: outside what this agent is granted. */
      authorized: z.boolean(),
    })),
    /** Whether the model request after it carried the output. No runtime reports that request. */
    next_request: z.literal("unknown"),
  })),
});
export type Lookups = z.infer<typeof lookupsSchema>;
const assessment = z.array(z.object({
    mode:z.string(),basis:z.string(),ids:z.array(z.string()),actual:z.string(),result:z.enum(["unknown","missed","wrong_load","allowed","satisfied"]),
    evidence:z.array(z.object({id:z.string(),scope:z.string().optional(),version:digest}))
  }));
const callRow = z.object({
  /** Whole automatic skill blocks in observed order, including repeats. Absent when unknown. */
  skill_renders: z.array(digest.unwrap()).optional(),
  skill_plan: z.array(z.strictObject({
    id: z.string(),
    scope: z.string().optional(),
    version: digest,
    rendered_sha256: digest,
  })).optional(),
  skill_expectation:expectation.optional(),
  skill_assessment: assessment.optional(),
  skill_tasks: z.array(z.object({plan: expectation, assessment, closed: z.boolean(), through: z.number().int().nonnegative()})).optional(),
  schema_version: z.literal(1),
  /** What the model was called for. Records from before this field are all wakes. */
  purpose: z.enum(["wake", "classify", "review", "call"]).default("wake"),
  call: z.string(),
  at: z.string(),
  /** The dispatcher's round; 0 for a call made outside one. */
  round: z.number().int(),
  attempt: z.number().int(),
  agent: z.string(),
  runtime: z.string().nullable(),
  model: z.string().nullable(),
  /** `start`: before or at the agent's first wake of the run, or a `call`. `during`: any later wake, with context selected again, and every review. */
  phase: z.enum(["start", "during"]),
  /** Digest of the final system and user prompt; null when the adapter never reported it. */
  request_sha256: digest,
  model_received: z.literal("unknown"),
  runtime_lookups: lookupsSchema,
  /** Why `sources` may lack some. Such a record never passes. */
  incomplete: z.string().optional(),
  sources: z.array(sourceRow),
  /** `pass`: each required source is whole in the final request. `fail`: one is not, or the agent read a source it has no grant for. */
  verdict: z.enum(["pass", "fail", "unknown"]),
  failed: z.array(z.object({ id: z.string(), ...loss })),
  unknown: z.array(z.string()),
});
export type ContextCall = z.infer<typeof callRow>;
type SourceRow = z.infer<typeof sourceRow>;

const UNSEEN: Loss = { stage: "request", reason: "the final request was not confirmed" };
const BY_RUNTIME: Loss = { stage: "runtime", reason: "loaded by the runtime itself, which does not report it" };

function settle(s: CallSource, request: string | undefined): SourceRow {
  const { id, kind, scope, required, version, selected } = s;
  const row = (sent: SourceRow["sent"], why?: Loss): SourceRow => ({
    id, kind, ...(scope ? { scope } : {}), required, version, selected, ...(s.reconciled ? { reconciled: s.reconciled } : {}), sent,
    sent_sha256: s.text !== undefined && (sent === "full" || sent === "partial") ? sha256Of(s.text) : null, ...why,
  });
  if (s.loss?.stage === "runtime") return row("unknown", s.loss);
  if (!selected || s.text === undefined) return row("none", s.loss ?? { stage: "request", reason: "nothing was placed in the prompt" });
  // A cut made before the call stays the reason to report, whatever happened to the rest.
  if (request === undefined) return row("unknown", s.loss ?? UNSEEN);
  if (!request.includes(s.text)) return row("none", { stage: "request", reason: "absent from the final request" });
  return s.loss ? row("partial", s.loss) : row("full");
}

export function contextCall(i: Partial<Pick<ContextCall, "purpose">> & Pick<ContextCall, "call" | "round" | "attempt" | "agent" | "runtime" | "model" | "phase"> & {
  sources: readonly CallSource[];
  /** The final prompts as the adapter reported them. */
  request: { system: string; user: string } | undefined;
  /** Whether the runtime process is known to have run. */
  started: boolean;
  lookups: Lookups;
  incomplete?: string;
}): ContextCall {
  const { sources: given, request, started, lookups, incomplete, purpose = "wake", ...meta } = i;
  const sources = given.map((s) => settle(s, request && started ? `${request.system}\0${request.user}` : undefined));
  const required = sources.filter((s) => s.required);
  const unauthorized = new Set(lookups.events.flatMap((e) => e.sources).filter((s) => !s.authorized && s.returned === "full").map((s) => s.id));
  const failed: ContextCall["failed"] = [
    ...required.filter((s) => s.sent === "none" || s.stage === "limit").map((s) => ({ id: s.id, stage: s.stage!, reason: s.reason! })),
    ...[...unauthorized].map((id) => ({ id, stage: "lookup" as const, reason: "read without a grant" })),
  ];
  const unknown = required.filter((s) => s.sent === "unknown" && s.stage !== "limit").map((s) => s.id);
  return {
    schema_version: 1,
    purpose,
    ...meta,
    at: new Date().toISOString(),
    request_sha256: request ? sha256Of(JSON.stringify([request.system, request.user])) : null,
    model_received: "unknown",
    runtime_lookups: lookups,
    ...(incomplete ? { incomplete } : {}),
    sources,
    // Every call has at least the protocol: a list without a required source is itself missing evidence.
    verdict: failed.length ? "fail" : unknown.length || !required.length || incomplete ? "unknown" : "pass",
    failed,
    unknown,
  };
}

/** Digest of a whole file, trimmed the way prompts place it. Used when a length limit cut what was read. */
export function wholeVersion(file: string): string | null {
  const read = readFileCapped(file, 8 * 1024 * 1024);
  return read && !read.truncated ? sha256Of(read.text.trim()) : null;
}

/** A note's own digest. The prompt block around it carries the query's score, so hashing that would change the version on every query. */
export function noteVersion(e: { path: string; excerpt: string; excerptTruncated: boolean }): string | null {
  return e.excerptTruncated ? wholeVersion(e.path) : sha256Of(e.excerpt);
}

export function skillVersion(s: { file: string; text: string; truncated: boolean; metadataOnly?: boolean }): string | null {
  if (s.metadataOnly) return null;
  return s.truncated ? wholeVersion(s.file) : sha256Of(s.text.trim());
}

const ITEM_KINDS: Record<ContextItem["source"], string> = { protocol: "protocol", persona: "persona", project: "fact", memory: "memory", mailbox: "mail", redo: "redo" };

/** The repo's own AGENTS.md / CLAUDE.md: the runtime may load them, and nothing here can tell. */
export function repoInstructionSources(repoDir: string): CallSource[] {
  return ["AGENTS.md", "CLAUDE.md"].flatMap((name) => {
    const file = path.join(repoDir, name);
    const version = wholeVersion(file);
    return version === null ? [] : [{ id: `instructions:${file}`, kind: "instructions", required: true, version, selected: true, loss: BY_RUNTIME }];
  });
}

/** A prompt block the dispatcher itself wrote or passes on whole. */
export function wholeSource(id: string, kind: string, text: string, required = true): CallSource {
  return { id, kind, required, version: sha256Of(text), selected: true, text };
}

/** Why a memory search may have missed a note; empty when it saw everything. */
export function retrievalGaps(r: { scanTruncated: boolean; skips: { io?: number; identity_changed?: number; unsupported?: number } }): string[] {
  const { io, identity_changed, unsupported } = r.skips;
  return r.scanTruncated || io || identity_changed || unsupported ? ["memory retrieval was not complete"] : [];
}

/** A note that matched and was not selected. */
export function belowTopK(id: string, scope: string, version: string | null, topK: number): CallSource {
  return { id, kind: "memory", scope, required: false, version, selected: false, loss: { stage: "retrieval", reason: `ranked below the top ${topK}` } };
}

/** For a note shown as an excerpt. */
export const excerptLoss = (cut: boolean): Pick<CallSource, "loss"> => (cut ? { loss: { stage: "limit", reason: "only an excerpt of the note is shown" } } : {});

/** Every source of one call: what the builder placed, what the selector kept or dropped, and what was considered and left out. */
export function wakeSources(i: {
  built: { sources: readonly CallSource[]; selection: Pick<ContextSelection, "included" | "excluded"> };
  manifest?: ContextManifest;
  /** Digest and scope of the notes and skills themselves, by id. */
  facts: ReadonlyMap<string, { version: string | null; scope?: string }>;
  /** `skills:` named by the task: these must arrive. */
  taskSkills: readonly string[];
  /** Considered, and not chosen. */
  candidates: readonly CallSource[];
}): CallSource[] {
  const out = new Map<string, CallSource>();
  const add = (s: CallSource) => {
    if (!out.has(s.id)) out.set(s.id, s);
  };
  const items = new Map((i.manifest?.items ?? []).map((x) => [x.id, x]));
  const versionOf = (id: string, other: string) => {
    const fact = i.facts.get(id);
    return fact ? fact.version : other;
  };
  const scopeOf = (id: string, own?: string) => {
    const scope = own ?? items.get(id)?.scope ?? i.facts.get(id)?.scope;
    return scope ? { scope } : {};
  };
  const mustHave = (id: string) => i.taskSkills.some((name) => id === `skill:${name}`);
  for (const s of i.built.sources) add({ ...s, ...scopeOf(s.id, s.scope), required: s.required || mustHave(s.id) });
  const item = (x: ContextItem): CallSource => {
    const known = items.get(x.id);
    return { id: x.id, kind: known?.kind ?? ITEM_KINDS[x.source], ...scopeOf(x.id), required: x.required || mustHave(x.id), version: versionOf(x.id, sha256Of(x.content)), selected: true };
  };
  for (const x of i.built.selection.included) {
    add({ ...item(x), text: x.content, ...excerptLoss(x.content.endsWith("\n[memory excerpt truncated]\n</memory_entry>")) });
  }
  for (const x of i.built.selection.excluded) add({ ...item(x), loss: { stage: "budget", reason: "over dispatcher.max_optional_bytes" } });
  for (const x of i.manifest?.items ?? []) {
    const base = { id: x.id, kind: x.kind, ...(x.scope ? { scope: x.scope } : {}), version: versionOf(x.id, x.sha256) };
    if (x.exclusion) add({ ...base, required: false, selected: false, loss: x.exclusion });
    else if (x.shown === null) add({ ...base, required: true, selected: true, loss: BY_RUNTIME });
  }
  for (const name of i.manifest?.missing_skills ?? []) {
    const id = `skill:${name}`;
    add({ id, kind: "skill", required: mustHave(id), version: null, selected: false, loss: { stage: "resolve", reason: "no readable skill of this name for this project" } });
  }
  for (const p of i.manifest?.persona_candidates ?? []) {
    add({ id: `persona:${p.name}`, kind: "persona", required: false, version: null, selected: false, loss: { stage: "selection", reason: `not chosen (score ${p.total})` } });
  }
  for (const s of i.candidates) add(s);
  return [...out.values()];
}

/** Append one record. The caller decides what a failure means. */
export function appendContextCall(runDir: string, row: ContextCall): void {
  appendJsonLine(path.join(runDir, CONTEXT_CALLS_FILE), diagnosticData(row));
}

// A successful process alone is not a completed dispatch. Keep the original
// call append-only and join its receipt only after the scheduler consumes it.
export function receiptKey(row: ContextCall) {
  // Keep historical keys readable. A new phase receipt cannot close a
  // substituted decision on the same request.
  const proofs = row.skill_tasks?.flatMap(t => t.plan.semantic ? [t.plan.semantic.proof] : []) ?? [];
  return sha256Of(JSON.stringify([row.call, row.agent, row.runtime, row.request_sha256, row.at, ...proofs]));
}
export function closeIntentCall(dir:string,row:ContextCall) {
  appendJsonLine(path.join(dir,"intent-boundaries.jsonl"),receiptKey(row));
}

export function assessIntentTasks(row:ContextCall,plans:NonNullable<ContextCall["skill_expectation"]>[],closed:boolean){
  const through=row.runtime_lookups.events.reduce((n,e)=>Math.max(n,e.started??0,e.completed??0),0);
  row.skill_tasks=plans.map(plan=>{
    const assessment=assessSkills(row,plan,{closed,through});
    if(!closed)for(const finding of assessment)if(finding.result!=="wrong_load")finding.result="unknown";
    return {plan,closed,through,assessment};
  });
  // Single-task calls retain the existing read-only query shape. Never flatten
  // unrelated task plans into one grant or create synthetic calls.
  if(row.skill_tasks.length===1){
    row.skill_expectation=row.skill_tasks[0]!.plan;
    row.skill_assessment=row.skill_tasks[0]!.assessment;
  }else{
    delete row.skill_expectation;
    delete row.skill_assessment;
  }
}

/** The records of a run, oldest first. `unreadable` counts lines that are not a record; a missing file is an empty list. */
export function readContextCalls(runDir: string): { rows: ContextCall[]; unreadable: number } {
  const read = readRegularFileCappedNoFollow(path.join(runDir, CONTEXT_CALLS_FILE), MAX_BYTES);
  if (!read.ok) return { rows: [], unreadable: read.reason === "open_error:ENOENT" ? 0 : 1 };
  const receipts=readRegularFileCappedNoFollow(path.join(runDir,"intent-boundaries.jsonl"),MAX_BYTES);
  const closed=new Set(receipts.ok&&!receipts.truncated?receipts.buf.toString("utf8").split("\n"):[]);
  const rows: ContextCall[] = [];
  let unreadable = read.truncated ? 1 : 0;
  for (const line of read.buf.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row=callRow.parse(JSON.parse(line));
      if(row.skill_tasks) assessIntentTasks(row,row.skill_tasks.map(t=>t.plan),closed.has(JSON.stringify(receiptKey(row))));
      rows.push(row);
    } catch {
      unreadable++;
    }
  }
  return { rows, unreadable };
}

// Query projection only. Count a phase once across retries, retain every distinct
// call as evidence, and keep a fallback on its own runtime. A replay with
// conflicting observations cannot supply a definitive result.
export function groupIntentTasks(runId: string, rows: readonly ContextCall[]) {
  type Task = NonNullable<ContextCall["skill_tasks"]>[number];
  type Binding = NonNullable<Task["plan"]["intent"]> | NonNullable<NonNullable<Task["plan"]["semantic"]>["binding"]>;
  const groups = new Map<string, { intent: Binding; calls: Map<string, Task>; conflict: boolean }>();
  let unknown = 0;
  for (const row of rows) {
    for (const task of row.skill_tasks ?? []) {
      const intent = task.plan.intent ?? task.plan.semantic?.binding;
      if (!intent || intent.runId !== runId || intent.runtime !== row.runtime || intent.instanceId !== row.agent) {
        unknown++;
        continue;
      }
      const key = JSON.stringify([runId, intent.taskId, intent.instanceId, intent.unitId, intent.phase,
        intent.revision, task.plan.semantic?.lifecycle ? task.plan.semantic.proof : "fingerprint" in intent ? intent.fingerprint : intent.digest, intent.runtime, intent.cutoff]);
      const group = groups.get(key) ?? { intent, calls: new Map<string, Task>(), conflict: false };
      const previous = group.calls.get(row.call);
      if (!previous) group.calls.set(row.call, task);
      else if (JSON.stringify(previous) !== JSON.stringify(task)) group.conflict = true;
      groups.set(key, group);
    }
  }
  return {
    unknown,
    tasks: [...groups.values()].map(({intent, calls, conflict}) => ({
      intent, conflict, calls: [...calls].map(([call, task]) => ({ call, ...task })),
    })),
  };
}
