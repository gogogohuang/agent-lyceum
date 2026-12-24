import path from "node:path";
import fs from "node:fs";
import { z } from "zod";
import type { ResolvedProject } from "./config.js";
import { sha256Of } from "./context-manifest.js";
import { assertRealChain } from "./decision-log.js";
import { entryBlock } from "./memory-retrieval-context.js";
import { parseMemoryFrontmatter, RETRIEVED_ENTRY_LIMIT } from "./memory-retrieval.js";
import { fraction } from "./eval-delivery.js";
import { armSummary, pairPerformance, performanceSummary } from "./eval-performance.js";
import type { TaskRow } from "./eval-tasks.js";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import { manifest } from "./eval-manifest.js";
import { pendingProposals } from "./proposals.js";
import { proposalsDir } from "./policy.js";
import { proposalAudit } from "./tidy-sources.js";
import { TOKEN_FIELDS } from "./wake-metrics.js";

const id = z.string().regex(/^[\w-][\w./-]{0,159}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const annotation = z
  .object({
    run: id,
    case: id,
    start: z.string().regex(/^[a-f0-9]{40}$/),
    model: id,
    budget: id,
    arm: z.enum(["baseline", "candidate"]),
    truth: z.enum(["pass", "fail"]).optional(),
    source: z.enum(["human", "test"]),
    evidence: id,
    /** How the run started, as the annotator attests: "cold" without any earlier session or prompt cache of this case. */
    conditions: z.enum(["cold", "warm"]).optional(),
  })
  .strict();
const observation = z
  .object({
    run: id,
    update: digest,
    trigger: id,
    repeated: z.boolean().nullable(),
    behaviorEvidence: id.optional(),
    evidence: id,
  })
  .strict();
const schema = z.object({ v: z.literal(1), cases: z.array(annotation), learning: z.array(observation) }).strict();
export type Observations = z.infer<typeof schema>;

function text(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("Unsafe or oversized observation file");
  const r = readRegularFileCappedNoFollow(file, stat.size);
  if (!r.ok || r.truncated) throw new Error("Missing, unsafe or oversized observation file");
  return r.buf.toString("utf8");
}

export function readObservations(file: string): Observations {
  let data: Observations;
  try {
    data = schema.parse(JSON.parse(text(file)));
  } catch {
    throw new Error("Invalid or unreadable --observations file. Expected v1 JSON with cases and learning arrays.");
  }
  const unique = (keys: string[]) => {
    if (new Set(keys).size !== keys.length) throw new Error("Duplicate observation");
  };
  unique(data.cases.map((c) => c.run));
  unique(data.learning.map((c) => JSON.stringify([c.run, c.update, c.trigger])));
  return data;
}

function delta(a: number | null, b: number | null) {
  return a === null || b === null ? null : b - a;
}

function differences(before: TaskRow, after: TaskRow) {
  const tokens = (key: "tokens" | "reviewTokens") => {
    const a = before[key],
      b = after[key];
    return Object.fromEntries(
      [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().map((runtime) => {
        const left = a[runtime],
          right = b[runtime];
        return [
          runtime,
          Object.fromEntries(
            TOKEN_FIELDS.map((field) => [
              field,
              left && right && left[field].n === left.attempts && right[field].n === right.attempts
                ? delta(left[field].total, right[field].total)
                : null,
            ]),
          ),
        ];
      }),
    );
  };
  return {
    delivery: [before.gate, after.gate],
    rework: after.delivery.rework - before.delivery.rework,
    elapsedMs: delta(before.elapsedMs, after.elapsedMs),
    tokens: tokens("tokens"),
    reviewTokens: tokens("reviewTokens"),
    reviewCost: "partial",
  };
}

export function comparisons(tasks: TaskRow[], cases: Observations["cases"]) {
  const selected = new Map(tasks.map((t) => [t.id, t]));
  const groups = new Map<string, typeof cases>();
  const labels: (Observations["cases"][number] & { decision: "pass" | "fail" | null })[] = [];
  const matched: Observations["cases"] = [];
  const unmatched: string[] = [];
  for (const c of cases) {
    const t = selected.get(c.run);
    if (!t) {
      unmatched.push(c.run);
      continue;
    }
    const decision = t.gate === "passed" ? "pass" : t.gate === "rejected" ? "fail" : null;
    labels.push({ ...c, decision });
    if (
      !t.modelCoverageComplete ||
      !c.model.includes("/") ||
      t.delivery.base !== c.start ||
      t.runtimes.length !== 1 ||
      t.runtimes[0] !== c.model
    ) {
      unmatched.push(c.run);
      continue;
    }
    matched.push(c);
    const key = JSON.stringify([c.case, c.start, c.model, c.budget, c.conditions]);
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const pairs = [];
  for (const rows of groups.values()) {
    const a = rows.find((c) => c.arm === "baseline"),
      b = rows.find((c) => c.arm === "candidate");
    if (rows.length !== 2 || !a || !b) {
      unmatched.push(...rows.map((c) => c.run));
      continue;
    }
    pairs.push({
      baseline: a.run,
      candidate: b.run,
      case: a.case,
      acceptance: [a.truth ?? null, b.truth ?? null],
      delta: differences(selected.get(a.run)!, selected.get(b.run)!),
      performance: pairPerformance(selected.get(a.run)!, selected.get(b.run)!, a, b),
    });
  }
  const arm = (name: "baseline" | "candidate") =>
    armSummary(matched.filter((c) => c.arm === name).map((label) => ({ task: selected.get(label.run)!, label })));
  const judged = labels.filter((c) => c.truth && c.decision);
  const negatives = judged.filter((c) => c.truth === "fail"),
    positives = judged.filter((c) => c.truth === "pass");
  return {
    labels,
    pairs,
    performance: performanceSummary(pairs),
    arms: { baseline: arm("baseline"), candidate: arm("candidate") },
    n: pairs.length,
    insufficient: pairs.length < 5,
    unmatched,
    unknown: tasks.length - judged.length,
    falseAccept: fraction(negatives.filter((c) => c.decision === "pass").length, negatives.length),
    falseReject: fraction(positives.filter((c) => c.decision === "fail").length, positives.length),
  };
}

const snapshot = z.object({
  at: z.string().datetime(),
  project: z.string(),
  undoOf: digest.optional(),
  target: z.object({ skill: id.optional(), agent: id.optional() }),
  details: z
    .object({ run: id, id, evidence: z.array(z.string()) })
    .optional()
    .or(z.object({}).strict()),
  changes: z.array(z.object({ after: z.string().nullable(), before: z.string().nullable(), file: z.string() })).nonempty(),
});
const item = z.object({
  source: z.string(),
  score: z.number().optional(),
  sha256: digest,
});
const context = manifest.extend({ items: z.array(manifest.shape.items.element.extend(item.shape)) });
type Update = {
  update: string;
  at: string;
  record: string;
  origin: string;
  events: string[];
  kind: "memory" | "skill";
  version: string;
  promptHash: string | null;
  previous: string | null;
  undoneAt?: string;
};

function history(p: ResolvedProject) {
  const updates: Update[] = [];
  const proposals = [];
  // Never include raw private content or absolute source paths in report data.
  const sources = new Map<string, { file: string; body: string | null }>();
  const undo = new Map<string, string>();
  let unreadable = 0;
  const dir = path.join(p.paths.root, "tidy-history");
  const audits = path.join(proposalsDir(p), ".reviews");
  function files(root: string) {
    try {
      assertRealChain(p.home, root);
      return fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
    } catch {
      unreadable++;
      return [];
    }
  }
  for (const file of files(audits)) {
    if (!file.endsWith(".md")) continue;
    try {
      const raw = text(path.join(audits, file));
      if (!raw.startsWith("# Independent proposal review\n\n")) continue;
      const a = proposalAudit.parse(JSON.parse(raw.slice(raw.indexOf("\n"))));
      for (const d of a.decisions) {
        const accepted =
          d.status === "accepted" &&
          d.verified &&
          d.accepted_as === d.id &&
          d.evidence.length > 0 &&
          d.origin.runtime !== a.runtime &&
          d.origin.agent !== a.reviewer &&
          d.origin.recovery?.eligible !== false;
        proposals.push({ record: d.id, origin: d.origin.run, status: d.status, accepted, events: d.origin.recovery?.ids ?? [] });
      }
    } catch {
      unreadable++;
    }
  }
  for (const file of files(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    try {
      const raw = text(path.join(dir, file));
      const update = sha256Of(raw);
      if (update + ".json" !== file || text(path.join(dir, file + ".result")) !== "verified") {
        unreadable++;
        continue;
      }
      const row = snapshot.parse(JSON.parse(raw));
      if (row.project !== p.name) continue;
      if (row.undoOf) {
        undo.set(row.undoOf, row.at);
        continue;
      }
      if (!row.details || !("run" in row.details)) continue;
      const change = row.changes[0]!;
      if (!change.after) continue;
      const kind = row.target.skill ? "skill" : "memory";
      const parsed = kind === "memory" ? parseMemoryFrontmatter(Buffer.from(change.after), false) : null;
      const body = parsed && parsed.kind !== "invalid" && Buffer.byteLength(parsed.body) <= RETRIEVED_ENTRY_LIMIT ? parsed.body : null;
      sources.set(update, { file: change.file, body });
      updates.push({
        update,
        at: row.at,
        kind,
        origin: row.details.run,
        record: row.details.id,
        events: row.details.evidence.filter((s) => digest.safeParse(s).success),
        previous: change.before === null ? null : sha256Of(change.before),
        version: sha256Of(change.after),
        promptHash: kind === "skill" ? sha256Of(change.after.trim()) : null,
      });
    } catch {
      unreadable++;
    }
  }
  for (const u of updates) u.undoneAt = undo.get(u.update);
  return { proposals, updates, unreadable, sources };
}

function manifests(root: string, rounds: number[]) {
  const stages = path.join(root, "stages");
  const items = [];
  let complete = rounds.length > 0;
  for (const round of rounds) {
    const dir = path.join(stages, "assemble-r" + round);
    try {
      if (!isRealDir(stages) || !isRealDir(dir)) {
        complete = false;
        continue;
      }
      const m = context.parse(JSON.parse(text(path.join(dir, "context-manifest.json"))));
      if (m.round !== round) {
        complete = false;
        continue;
      }
      items.push(...m.items);
    } catch {
      complete = false;
    }
  }
  return { items, complete };
}

export function learning(
  p: ResolvedProject,
  tasks: TaskRow[],
  dirs: Map<string, string>,
  observations: Observations["learning"],
  pairs: ReturnType<typeof comparisons>["pairs"] = [],
) {
  const { proposals, updates, unreadable, sources } = history(p);
  const selected = new Set(tasks.map((t) => t.id));
  const observedEvents = new Set(tasks.flatMap((t) => t.delivery.knowledge.map((e) => e.id)));
  // Pending Recovery-IDs are claims, never evidence of acceptance.
  for (const pending of pendingProposals(p)) {
    if (!selected.has(pending.run)) continue;
    const record = pending.kind + "/" + pending.id;
    const events = [...pending.body.matchAll(/^Recovery-ID: ([a-f0-9]{64})\s*$/gm)].map((match) => match[1]!);
    proposals.push({ record, origin: pending.run, status: pending.problems.length ? "invalid" : "proposed", accepted: false, events });
  }
  const proposalEvents = new Set(proposals.filter((r) => r.accepted).flatMap((r) => r.events));
  for (const u of updates) u.events = u.events.filter((e) => observedEvents.has(e) || proposalEvents.has(e));
  const loads: { run: string; update: string; provided: boolean | null }[] = [];
  for (const task of tasks) {
    const applicable = updates.filter(
      (u) =>
        task.startedAt &&
        Date.parse(task.startedAt) > Date.parse(u.at) &&
        (!u.undoneAt || Date.parse(task.startedAt) < Date.parse(u.undoneAt)),
    );
    const dir = dirs.get(task.id);
    if (!dir || !applicable.length) continue;
    const seen = manifests(
      dir,
      task.stages.filter((s) => s.stage === "implement" || s.stage === "fix").map((s) => s.round),
    );
    for (const u of applicable) {
      const src = sources.get(u.update)!;
      const candidates = seen.items.filter((i) => i.kind === u.kind && i.source === src.file);
      const hits = candidates.filter((i) => {
        if (u.kind === "skill") return i.sha256 === u.promptHash;
        if (src.body === null || i.score === undefined) return false;
        const block = entryBlock({
          scope: "project",
          rel: path.basename(src.file),
          score: i.score,
          excerpt: src.body,
          excerptTruncated: false,
        });
        return sha256Of(block) === i.sha256;
      });
      const provided = hits.some((i) => i.shown)
        ? true
        : seen.complete && candidates.length === hits.length && !hits.some((i) => i.shown === null)
          ? false
          : null;
      loads.push({ run: task.id, update: u.update, provided });
    }
  }
  const groups = new Map<string, Observations["learning"]>();
  let unmatched = 0;
  for (const o of observations) {
    const l = loads.find((x) => x.run === o.run && x.update === o.update);
    if (!l) {
      unmatched++;
      continue;
    }
    const key = JSON.stringify([o.update, o.trigger]);
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  const recurrence = [...groups.values()].map((rows) => {
    const known = rows.filter((r) => r.repeated !== null);
    const samples = rows.map((r) => ({ ...r, provided: loads.find((l) => l.run === r.run && l.update === r.update)!.provided }));
    const update = rows[0]!.update;
    const version = updates.find((u) => u.update === update)!;
    const beforeAfter = pairs.filter(
      (pair) =>
        rows.some((r) => r.run === pair.candidate) &&
        tasks.some((t) => t.id === pair.baseline && t.endedAt && Date.parse(t.endedAt) < Date.parse(version.at)),
    );
    return {
      update,
      trigger: rows[0]!.trigger,
      samples,
      beforeAfter,
      insufficientPairs: beforeAfter.length < 5,
      repeated: fraction(known.filter((r) => r.repeated).length, known.length),
      unknown: rows.length - known.length,
      notLoaded: samples.filter((r) => r.provided === false).length,
      unknownLoad: samples.filter((r) => r.provided === null).length,
      behaviorEvidence: samples.filter((r) => r.behaviorEvidence).length,
    };
  });
  return {
    proposals: proposals.filter((r) => selected.has(r.origin) || updates.some((u) => u.origin === r.origin && u.record === r.record)),
    updates,
    loads,
    recurrence,
    unmatched,
    unreadable,
  };
}
