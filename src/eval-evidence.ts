import { z } from "zod";
import { isCommitId } from "./attribution.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import type { TaskRow } from "./eval-tasks.js";
import { TOKEN_FIELDS } from "./wake-metrics.js";

const id = z.string().trim().min(1).max(200);
const commit = id.refine(isCommitId);
const learning = z
  .object({
    id,
    trigger: id,
    kind: z.enum(["memory", "skill"]),
    version: id,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    proposal: id.optional(),
    adopted: z.boolean().optional(),
    tidy: id.optional(),
    phase: z.enum(["before", "after"]),
    triggered: z.boolean().optional(),
    repeated: z.boolean().optional(),
    executionEvidence: id.optional(),
  })
  .strict();

const annotation = z
  .object({
    run: id,
    head: commit.nullable(),
    attempts: z
      .array(z.object({ round: z.number().int().positive(), attempt: z.number().int().nonnegative(), head: commit }).strict())
      .optional(),
    requiredAC: z.record(id, z.boolean().nullable()).optional(),
    acceptance: z
      .object({ source: z.enum(["independent-test", "human"]), passed: z.boolean() })
      .strict()
      .optional(),
    recoveryWithoutSession: z.boolean().nullable().optional(),
    humanIntervention: z.boolean().optional(),
    control: z
      .object({ task: id, start: commit, model: id, budget: id, arm: z.enum(["baseline", "candidate"]) })
      .strict()
      .optional(),
    learning: z.array(learning).optional(),
  })
  .strict();
export type Annotation = z.infer<typeof annotation>;

const lessonKey = (x: z.infer<typeof learning>) => JSON.stringify([x.id, x.trigger, x.kind, x.version, x.digest]);
export function readEvidence(file: string) {
  const read = readRegularFileCappedNoFollow(file, 4 * 1024 * 1024);
  if (!read.ok || read.truncated) throw Error("Unreadable or oversized --evidence");
  let data: unknown;
  try {
    data = JSON.parse(read.buf.toString());
  } catch {
    throw Error("Invalid --evidence JSON");
  }
  const result = z
    .object({ v: z.literal(1), tasks: z.array(annotation) })
    .strict()
    .safeParse(data);
  if (!result.success) throw Error("Invalid --evidence at " + result.error.issues[0]?.path.join("."));
  const rows = new Map<string, Annotation>();
  for (const row of result.data.tasks) {
    const keys = row.learning?.map(lessonKey) ?? [];
    const rounds = row.attempts?.map((a) => a.round) ?? [];
    if (new Set(rounds).size !== rounds.length) throw Error("Duplicate attempt in --evidence");
    if (rows.has(row.run) || new Set(keys).size !== keys.length) throw Error("Duplicate task or lesson in --evidence");
    rows.set(row.run, row);
  }
  return rows;
}

export function measure(values: (boolean | null)[]) {
  const n = values.filter((x) => x !== null).length;
  const passed = values.filter(Boolean).length;
  return { passed, n, missing: values.length - n, rate: n ? passed / n : null, insufficient: n < 5 };
}

function delta(a: number | null, b: number | null) {
  return a === null || b === null ? null : b - a;
}
function difference(a: TaskRow, b: TaskRow) {
  const before = a.trace,
    after = b.trace;
  const tokens = Object.fromEntries(
    Object.keys(before.cost)
      .filter((runtime) => Object.hasOwn(after.cost, runtime))
      .map((runtime) => {
        const x = before.cost[runtime]!,
          y = after.cost[runtime]!;
        return [
          runtime,
          Object.fromEntries(
            TOKEN_FIELDS.map((k) => [k, x[k].n === x.attempts && y[k].n === y.attempts ? delta(x[k].total, y[k].total) : null]),
          ),
        ];
      }),
  );
  const change = (x?: boolean | null, y?: boolean | null) => (x == null || y == null ? null : Number(y) - Number(x));
  return {
    baseline: a.id,
    candidate: b.id,
    rework: delta(before.rework, after.rework),
    elapsedMs: delta(a.elapsedMs, b.elapsedMs),
    acceptance: change(before.acceptance?.passed, after.acceptance?.passed),
    delivery: change(before.delivery, after.delivery),
    firstPass: change(before.firstPass, after.firstPass),
    fix: change(before.fixed, after.fixed),
    recovery: change(before.recovery, after.recovery),
    tokens,
    costCoverage: "partial",
  };
}

function pairedMean(values: (number | null)[]) {
  const known = values.filter((v): v is number => v !== null);
  return {
    n: known.length,
    missing: values.length - known.length,
    insufficient: known.length < 5,
    meanDelta: known.length ? known.reduce((sum, v) => sum + v, 0) / known.length : null,
  };
}

function compare(tasks: TaskRow[]) {
  const groups = new Map<string, TaskRow[]>();
  for (const task of tasks) {
    const c = task.trace.control;
    if (!c) continue;
    const key = JSON.stringify([c.task, c.start, c.model, c.budget]);
    const rows = groups.get(key) ?? [];
    rows.push(task);
    groups.set(key, rows);
  }
  const pairs = [...groups.values()].flatMap((rows) => {
    const a = rows.find((t) => t.trace.control?.arm === "baseline"),
      b = rows.find((t) => t.trace.control?.arm === "candidate");
    return rows.length === 2 && a && b ? [difference(a, b)] : [];
  });
  return {
    mode: pairs.length ? "paired" : "observations-only",
    n: pairs.length,
    insufficient: pairs.length < 5,
    unpaired: tasks.length - 2 * pairs.length,
    ...(pairs.length
      ? {
          metrics: Object.fromEntries(
            (["firstPass", "delivery", "fix", "recovery", "rework", "acceptance", "elapsedMs"] as const).map((k) => [
              k,
              pairedMean(pairs.map((p) => p[k])),
            ]),
          ),
        }
      : {}),
    pairs,
  };
}

export function observations(tasks: TaskRow[]) {
  const traces = tasks.map((t) => t.trace);
  const returned = traces.filter((t) => t.firstVerdict === "changes_requested");
  const labels = traces.filter((t) => t.acceptance && t.delivery !== null);
  const lessons = new Map<string, TaskRow[]>();
  for (const task of tasks)
    for (const l of task.trace.learning) {
      const key = lessonKey(l);
      const rows = lessons.get(key) ?? [];
      rows.push(task);
      lessons.set(key, rows);
    }
  const learning = [...lessons].map(([key, rows]) => {
    const all = rows.map((t) => ({ run: t.id, ...t.trace.learning.find((l) => lessonKey(l) === key)! }));
    const after = all.filter((l) => l.phase === "after" && l.triggered !== false);
    const sample = after.map((l) => (l.triggered === true ? (l.repeated ?? null) : null));
    const first = all[0]!;
    return {
      id: first.id,
      trigger: first.trigger,
      version: first.version,
      kind: first.kind,
      digest: first.digest,
      runs: all.map((l) => l.run),
      recurrence: measure(sample),
      unknownTrigger: after.filter((l) => l.triggered === undefined).length,
      notLoaded: after.filter((l) => l.provided === false).length,
      unknownLoad: after.filter((l) => l.provided === null).length,
      provided: after.filter((l) => l.provided === true).length,
      executed: after.filter((l) => l.executionEvidence).length,
      comparison: compare(
        rows.filter(
          (t, i) => all[i]?.triggered === true && t.trace.control?.arm === (all[i]?.phase === "before" ? "baseline" : "candidate"),
        ),
      ),
    };
  });
  return {
    byPlaybook: [...new Set(traces.map((t) => t.playbook))].sort().map((playbook) => {
      const group = traces.filter((t) => t.playbook === playbook);
      return {
        playbook,
        runs: group.map((t) => t.run),
        n: group.length,
        firstPass: measure(group.map((t) => t.firstPass)),
        delivery: measure(group.map((t) => t.delivery)),
      };
    }),
    firstPass: measure(traces.map((t) => t.firstPass)),
    fix: { ...measure(returned.map((t) => t.fixed === true)), unknown: returned.filter((t) => t.fixed === null).length },
    notReReviewed: returned.flatMap((t) => (t.noReReview ? [{ run: t.run, reason: t.noReReview }] : [])),
    delivery: measure(traces.map((t) => t.delivery)),
    deliveryOfAll: {
      ...measure(traces.map((t) => t.delivery === true)),
      total: tasks.length,
      unknown: traces.filter((t) => t.delivery === null).length,
    },
    requiredAC: measure(traces.flatMap((t) => Object.values(t.requiredAC ?? {}))),
    missingACLists: traces.filter((t) => !t.requiredAC || !Object.keys(t.requiredAC).length).length,
    recoveryWithoutSession: measure(traces.filter((t) => t.recovery !== undefined).map((t) => t.recovery ?? null)),
    missingRecoveryLabels: traces.filter((t) => t.recovery === undefined).length,
    contextCoverage: measure(traces.flatMap((t) => t.attempts.map((a) => a.snapshot))),
    rework: traces.reduce((n, t) => n + t.rework, 0),
    independent: {
      n: labels.length,
      missing: tasks.length - labels.length,
      falseRelease: measure(labels.filter((t) => !t.acceptance!.passed).map((t) => t.delivery)),
      falseRejection: measure(labels.filter((t) => t.acceptance!.passed).map((t) => !t.delivery)),
    },
    comparison: compare(tasks),
    learning,
    missingLearning: traces.filter((t) => !t.learning.length).length,
  };
}
