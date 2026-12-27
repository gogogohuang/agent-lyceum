import path from "node:path";
import { z } from "zod";
import type { ResolvedProject } from "./config.js";
import { roleOfName } from "./instances.js";
import { type IntentBinding, type IntentFacts, type IntentReference, type IntentRoot, resolveIntentFacts } from "./intent-contract.js";
import type { Message } from "./mailbox.js";
import { RouteJournal } from "./message-store.js";
import { inboxDir } from "./policy.js";

const id = z.string().regex(/^\S+$/u);
const wire = z.strictObject({
  revision: z.number().int().positive(), unitId: id,
  pathIds: z.array(id).refine(ids => new Set(ids).size === ids.length),
});

/** Validate the proposal before routing. No instance is assigned to held mail yet. */
export function taskReference(value: unknown, root: IntentRoot | undefined, role: string, readOnly: boolean): IntentReference | undefined {
  const ref = wire.safeParse(value);
  if (!ref.success || !root) return;
  const c = root.intent.contract;
  const unit = c.units.find(u => u.id === ref.data.unitId);
  if (!unit || unit.role !== role || c.revision !== ref.data.revision ||
      !ref.data.pathIds.every(key => unit.pathIds.includes(key))) return;
  if (unit.pathIds.length && (readOnly || !ref.data.pathIds.length)) return;
  return ref.data;
}

/** Captured before delivery. The scheduler must pin this once per run/task id,
 * then apply its own instance, phase, time and permission checks at wake. */
export type RoutedTask = Pick<IntentBinding, "runId" | "taskId" | "role" | "readOnly" | "fingerprint"> &
  IntentReference & { readonly replyTo?: string };

/** Trusted scheduler snapshots, keyed by delivery id. Pin the exact dispatched
 * path subset, not the whole unit. Never derive these from inbox YAML.
 * For a revision link the referenced reply/failure to the original assignment. */
export interface ScheduledTask {
  binding: IntentBinding;
  parent?: { replyTo: string; binding: IntentBinding };
}

function revisionMatches(parent: ScheduledTask["parent"], replyTo: string | undefined, b: IntentBinding) {
  if (!parent) return replyTo === undefined;
  const prev = parent.binding;
  return !!replyTo && replyTo === parent.replyTo && prev.taskId !== b.taskId &&
    prev.runId === b.runId && prev.instanceId === b.instanceId && prev.role === b.role &&
    prev.unitId === b.unitId && prev.at <= b.at && prev.revision <= b.revision &&
    (prev.revision !== b.revision || prev.fingerprint === b.fingerprint) &&
    (!prev.readOnly || b.readOnly) && b.pathIds.every(id => prev.pathIds.includes(id));
}

/** Recompute on every wake/attempt. Missing or invalid results must block affected
 * work. A valid write is still pending Core path checks. Replies grant nothing. */
export function resolveMailIntents(
  project: ResolvedProject, root: IntentRoot, instanceId: string, phase: string,
  messages: readonly Message[], schedule: ReadonlyMap<string, ScheduledTask>,
): readonly { id: string; result: IntentFacts | { kind: "invalid" } }[] {
  const run = project.run;
  const journal = run && new RouteJournal(run.dir);
  const role = roleOfName(project.agents, instanceId);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { meta } of messages) {
    if (seen.has(meta.id)) duplicates.add(meta.id);
    seen.add(meta.id);
  }

  function resolve({ meta, file }: Message) {
    const invalid = { kind: "invalid" } as const;
    const task = schedule.get(meta.id);
    if (!task?.binding || !run || !journal || !project.agents[instanceId] || duplicates.has(meta.id) ||
        path.dirname(file) !== inboxDir(project, instanceId) ||
        meta.type !== "task" || meta.from !== project.lead || meta.run_id !== run.id) return invalid;
    const b = task.binding;
    const entry = journal.byFile(path.basename(file));
    if (!entry?.delivered || entry.msg_id !== meta.id || entry.to !== meta.to ||
        entry.file.slice(entry.file.indexOf("-") + 1) !== `${project.lead}-${meta.id}.md` ||
        roleOfName(project.agents, entry.to) !== role ||
        (entry.to !== role && entry.to !== instanceId)) return invalid;
    const assigned = journal.assigned(meta.id);
    if (entry.held) {
      if (assigned?.slot !== instanceId || assigned.role !== role || assigned.file !== entry.file) return invalid;
    } else if (assigned || entry.to !== instanceId) return invalid;
    if (b.runId !== run.id || b.instanceId !== instanceId || b.taskId !== meta.id ||
        b.role !== role || b.phase !== phase ||
        meta.thread !== (meta.reply_to ?? meta.id)) return invalid;
    const facts = resolveIntentFacts(root, meta.task_intent, b);
    if (facts.kind !== "facts" || facts.paths.length !== b.pathIds.length ||
        !revisionMatches(task.parent, meta.reply_to, b) ||
        (facts.readOnly && meta.read_only !== true) ||
        (!facts.readOnly && (meta.read_only || meta.playbook === "investigate"))) return invalid;
    return facts;
  }

  // listUnread represents unreadable mail as a reply with a synthetic id.
  // Keep scheduled tasks visible even when both the type and id were lost.
  return messages.flatMap(message => {
    const { meta, file } = message;
    const id = journal?.byFile(path.basename(file))?.msg_id ?? meta.id;
    if (meta.type !== "task" && meta.task_intent === undefined && !schedule.has(id) && !schedule.has(meta.id)) return [];
    return [{ id, result: resolve(message) }];
  });
}
