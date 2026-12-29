import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { ResolvedProject } from "./config.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { CONTEXT_CALLS_FILE, groupIntentTasks, readContextCalls } from "./context-calls.js";
import { loadEvalRuns } from "./eval-metrics.js";
import { buildTaskReport, type Ledger } from "./eval-tasks.js";
import { collectFacts, gateWithFacts } from "./review-facts.js";
import { dailySkills, expectation, skillMetrics } from "./skill-assessment.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reason = z.enum([
  "missing records",
  "unreadable record",
  "missing expectations",
  "no assessable candidates",
  "conflicting call records",
  "invalid or missing independent evidence",
  "missing intent binding",
  "intent binding mismatch",
  "conflicting expectations",
  "missing assessment",
  "duplicate assessment",
  "phase not closed",
  "lookup coverage not reported",
  "incomplete call",
  "incomplete phase evidence",
  "conflicting assessments",
  "missing load evidence",
  "missing description",
  "portable eligibility unverified",
  "unknown expectation",
  "missing request hash",
  "unknown send status",
  "unknown lookup result",
  "missing version",
  "lookup authorization unconfirmed",
  "source identity mismatch",
  "phase or lookup evidence incomplete",
  "incomplete semantic delivery evidence",
  "reason not recorded",
  "missing requirement evidence",
  "requirement identity unconfirmed",
  "conflicting requirement evidence",
  "legacy forbidden: prohibition or unrelated shared skill",
  "shared authority unconfirmed",
  "incomplete shared skill evidence",
  "unclassified",
  "missing identity",
  "excluded purpose",
]);
const actual = z.enum(["full", "partial", "lookup", "selected", "metadata", "unknown"]);
const sample = z.strictObject({
  run: digest,
  calls: z.array(digest),
  requirement: digest.nullable(),
  unit: digest.nullable(),
  sources: z.array(digest),
  mode: expectation.shape.groups.element.shape.mode,
  result: z.enum(["missed", "wrong_load", "satisfied", "allowed", "unknown"]),
  actual,
  reasons: z.array(reason),
  identityGap: z.literal("missing identity").optional(),
  duplicate: z.boolean(),
});
type Sample = z.infer<typeof sample>;
const runSchema = z.strictObject({
  run: digest,
  config: digest.nullable(),
  evidence: digest.nullable(),
  verification: z.enum(["pass", "fail", "unknown"]),
  review: z.enum(["pass", "fail", "changes_requested", "pending", "unknown"]),
  pipeline: z.enum(["pass", "exhausted", "fail", "skipped", "unknown"]),
  gateAtCollection: z.enum(["passed", "rejected", "unknown", "n/a"]),
});
const payload = z.strictObject({
  schema: z.literal("core-eval/1"),
  cli: z.string().regex(/^\d+\.\d+\.\d+[-.\w+]*$/),
  collectedAt: z.iso.datetime(),
  project: digest,
  provenance: z.literal("eval-snapshot.json, state.json, review ledger, context-calls.jsonl, intent-boundaries.jsonl"),
  runs: z.array(runSchema),
  samples: z.array(sample),
  excluded: z.array(
    z.strictObject({
      run: digest.nullable(),
      reason: z.enum(["invalid or unfinished run", "duplicate run", "excluded purpose"]),
    }),
  ),
  skipped: z.number().int().nonnegative(),
  inFlight: z.number().int().nonnegative(),
});
type Payload = z.infer<typeof payload>;

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
// readContextCalls re-evaluates tasks. Fingerprint the stored JSONL independently,
// preserving duplicate lines but ignoring record order. Latin1 maps bytes one-to-one.
function recordedEvidence(dir: string) {
  const files = [];
  for (const name of [CONTEXT_CALLS_FILE, "intent-boundaries.jsonl"]) {
    const read = readRegularFileCappedNoFollow(path.join(dir, name), 64 * 1024 * 1024);
    if (!read.ok) {
      if (name === CONTEXT_CALLS_FILE || read.reason !== "open_error:ENOENT") return null;
      files.push(null);
      continue;
    }
    if (read.truncated) return null;
    const lines = read.buf.toString("latin1").split("\n");
    if (lines.at(-1) === "") lines.pop();
    files.push(hash(lines.sort()));
  }
  return hash(files);
}

function ordered<T>(items: T[]) {
  return items
    .map((value) => ({ value, key: JSON.stringify(value) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((item) => item.value);
}
export function safeReason(value: string) {
  // Intent bases can be arbitrary user text. Never serialize those verbatim.
  return reason.safeParse(value).data ?? "unclassified";
}

function metrics(rows: Sample[]) {
  const unknownReasons: Record<string, number> = {};
  for (const row of rows) {
    if (row.result !== "unknown") continue;
    for (const r of row.reasons) unknownReasons[r] = (unknownReasons[r] ?? 0) + 1;
  }
  return { total: rows.length, ...skillMetrics(rows), unknownReasons };
}

// An integrity check for accidental edits only. Neither file is a delivery credential.
export function sealSnapshot(input: Payload) {
  const data = payload.parse(input);
  data.runs = ordered(data.runs);
  data.samples = ordered(data.samples);
  data.excluded = ordered(data.excluded);
  const summary = metrics(data.samples);
  return { ...data, summary, sha256: hash([data, summary]) };
}

export type SkillCase = ReturnType<typeof dailySkills>["cases"][number];

export function portableSample(c: SkillCase, f: SkillCase["findings"][number], duplicates: Set<string>): Sample {
  const binding = c.intent ?? c.semantic?.binding;
  const calls = c.calls?.map((t) => t.call) ?? [c.call];
  const deliveries = c.calls?.flatMap((t) => [...t.sent, ...t.lookups.flatMap((l) => l.sources)]) ?? [...c.sent, ...c.lookups];
  const sources = f.ids
    .map((id) => {
      const versions = deliveries.filter((s) => s.id === id).map((s) => hash([s.scope, s.version]));
      const candidate = binding?.candidates.find((m) => "skill:" + m.name === id);
      return hash([id, candidate?.scope, candidate?.version, [...new Set(versions)].sort()]);
    })
    .sort();
  const missing = (!binding && !c.request_sha256) || !sources.length || f.ids.some((id) => !id) || calls.some((id) => !id);
  const index = c.expected?.findIndex((g) => g.basis === f.basis && g.mode === f.mode && hash(g.ids) === hash(f.ids));
  const need = index === undefined ? undefined : c.semantic?.needs?.[index];
  return {
    run: hash(c.run),
    calls: calls.map(hash).sort(),
    sources,
    // Legacy plans have no revision/unit. Bind them to their recorded call and request.
    requirement: binding
      ? hash([binding.taskId, binding.revision, "fingerprint" in binding ? binding.fingerprint : binding.digest, need])
      : c.request_sha256
        ? hash([c.rules, c.request_sha256])
        : null,
    unit: missing ? null : hash([binding?.unitId, c.agent, c.runtime, binding?.phase ?? c.phase]),
    mode: f.mode,
    result: f.result,
    actual: actual.safeParse(f.actual).data ?? "unknown",
    reasons: f.reasons.map(safeReason).sort(),
    ...(missing ? { identityGap: "missing identity" as const } : {}),
    duplicate: calls.some((id) => duplicates.has(hash([c.run, id]))),
  };
}

export function collectSnapshot(project: ResolvedProject, cli: string, ledger: Ledger, ids?: string[]) {
  const loaded = loadEvalRuns(project.paths.runs, project.lead, project);
  const available = new Map(
    loaded.runs
      .filter((r) => r.runDir && path.basename(r.runDir) === r.id && /^[a-zA-Z0-9_-]+$/.test(r.id))
      .map((r) => [r.id, r]),
  );
  const excluded: Payload["excluded"] = [];
  const seen = new Set<string>();
  const runs = (ids ?? loaded.runs.map((r) => r.id)).sort().flatMap((id) => {
    const run = available.get(id);
    if (!run || seen.has(id)) {
      excluded.push({ run: hash(id), reason: run ? "duplicate run" : "invalid or unfinished run" });
      return [];
    }
    seen.add(id);
    return [run];
  });
  const history = buildTaskReport({
    runs,
    ledger,
    repoDir: project.dir,
    skipped: 0,
    inFlight: 0,
    gate: (implRunId) => gateWithFacts(collectFacts({ home: project.home, project: project.name, implRunId })),
  });
  const facts = new Map([...history.tasks, ...history.reviewRuns].map((t) => [t.id, t]));
  const records = runs.map((r) => {
    const calls = readContextCalls(r.runDir!);
    const evidence = calls.rows.length ? recordedEvidence(r.runDir!) : null;
    return { id: r.id, rows: ordered(calls.rows), unreadable: calls.unreadable, evidence };
  });
  const samples: Sample[] = [];
  const duplicates = new Set<string>();
  function gap(run: string, why: string, call?: string) {
    samples.push({
      run: hash(run),
      calls: call ? [hash(call)] : [],
      unit: null,
      requirement: null,
      sources: [],
      mode: "unknown",
      actual: "unknown",
      result: "unknown",
      reasons: [safeReason(why)],
      identityGap: "missing identity",
      duplicate: false,
    });
  }
  for (const { id, rows, unreadable } of records) {
    if (!rows.length) gap(id, "missing records");
    for (let i = 0; i < unreadable; i++) gap(id, "unreadable record");
    const calls = new Set<string>();
    for (const row of rows) {
      if (row.purpose !== "wake" && !(row.purpose === "review" && (row.skill_expectation || row.skill_tasks))) {
        excluded.push({ run: hash(id), reason: "excluded purpose" });
        continue;
      }
      if (calls.has(row.call)) duplicates.add(hash([id, row.call]));
      calls.add(row.call);
    }
  }
  for (const c of dailySkills(records, groupIntentTasks).cases) {
    if (c.gap) {
      gap(c.run, c.gap, c.call);
      continue;
    }
    for (const f of c.findings) samples.push(portableSample(c, f, duplicates));
  }
  return sealSnapshot({
    schema: "core-eval/1",
    cli,
    collectedAt: new Date().toISOString(),
    project: hash(project.name),
    provenance: "eval-snapshot.json, state.json, review ledger, context-calls.jsonl, intent-boundaries.jsonl",
    runs: runs.map((r, i) => {
      const h = facts.get(r.id)?.historical;
      return {
        run: hash(r.id),
        config: r.snapshot ? hash(r.snapshot) : null,
        evidence: records[i]!.evidence,
        verification: h?.verification ?? "unknown",
        review: h?.review ?? "unknown",
        pipeline: h?.pipeline ?? "unknown",
        gateAtCollection: facts.get(r.id)?.gate ?? "unknown",
      };
    }),
    samples,
    excluded,
    skipped: loaded.skipped,
    inFlight: loaded.inFlight,
  });
}

function verify(input: unknown) {
  if (!input || typeof input !== "object" || !("schema" in input) || input.schema !== "core-eval/1")
    throw new Error("incompatible snapshot schema");
  const parsed = payload.extend({ summary: z.unknown(), sha256: digest }).safeParse(input);
  if (!parsed.success) throw new Error("invalid snapshot data");
  const { summary, sha256, ...data } = parsed.data;
  const expected = sealSnapshot(data);
  if (sha256 !== expected.sha256 || !isDeepStrictEqual(summary, expected.summary)) throw new Error("snapshot integrity mismatch");
  return expected;
}

function indexSnapshot(data: Payload) {
  const groups = new Map<string, Sample[]>();
  const unpairable: Sample[] = [];
  const duplicates: Sample[] = [];
  const unique = new Map<string, Sample>();
  for (const row of data.samples) {
    if (row.identityGap || !row.requirement || !row.unit || !row.calls.length || !row.sources.length) {
      unpairable.push(row);
      continue;
    }
    const key = hash([data.project, row.run, row.calls, row.requirement, row.unit, row.sources]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  for (const [key, rows] of groups) {
    if (rows.length > 1 || rows[0]!.duplicate) duplicates.push(...rows);
    else unique.set(key, rows[0]!);
  }
  return { unique, duplicates, unpairable, groups };
}

export function compareSnapshots(left: unknown, right: unknown) {
  const a = verify(left),
    b = verify(right);
  const x = indexSnapshot(a),
    y = indexSnapshot(b);
  const added: Sample[] = [],
    removed: Sample[] = [];
  const prior = new Map(a.runs.map((r) => [r.run, r]));
  const current = new Map(b.runs.map((r) => [r.run, r]));
  const pairs = [];
  for (const key of [...new Set([...x.unique.keys(), ...y.unique.keys()])].sort()) {
    const before = x.unique.get(key),
      after = y.unique.get(key);
    if (!before && after) (x.groups.has(key) ? y.unpairable : added).push(after);
    if (!after && before) (y.groups.has(key) ? x.unpairable : removed).push(before);
    if (!before || !after) continue;
    const leftDigest = prior.get(before.run)?.evidence;
    const rightDigest = current.get(after.run)?.evidence;
    const evidence = !leftDigest || !rightDigest ? "missing" : leftDigest === rightDigest ? "same" : "changed";
    const comparable = evidence === "same" && before.result !== "unknown" && after.result !== "unknown" && before.mode === after.mode;
    const change =
      before.result !== after.result
        ? before.result + " -> " + after.result
        : before.mode !== after.mode
          ? "expectation changed"
          : before.actual !== after.actual
            ? "delivery changed"
            : !isDeepStrictEqual(before.reasons, after.reasons)
              ? "reasons changed"
              : "unchanged";
    const reason =
      [...before.reasons, ...after.reasons].join(" / ") ||
      before.mode + " (" + before.actual + ") -> " + after.mode + " (" + after.actual + ")";
    pairs.push({ key, before, after, change, reason, evidence, comparable });
  }
  const known = pairs.filter((p) => p.comparable);
  const changedRuns =
    a.project !== b.project
      ? []
      : b.runs.flatMap((r) => {
          const old = prior.get(r.run);
          if (!old) return [];
          const fields = (["config", "evidence", "verification", "review", "pipeline", "gateAtCollection"] as const).filter(
            (field) => old[field] !== r[field],
          );
          return fields.length ? [{ run: r.run, fields }] : [];
        });
  const describe = (data: ReturnType<typeof verify>) => ({
    cli: data.cli,
    project: data.project,
    collectedAt: data.collectedAt,
    runs: data.runs,
    summary: data.summary,
    excluded: data.excluded,
    skipped: data.skipped,
    inFlight: data.inFlight,
  });
  return {
    schema: "core-eval-comparison/1",
    liveGate: "not_checked",
    deliveryAuthorized: false,
    inputs: [describe(a), describe(b)],
    changedRuns,
    before: metrics(pairs.map((p) => p.before)),
    after: metrics(pairs.map((p) => p.after)),
    comparable: { before: metrics(known.map((p) => p.before)), after: metrics(known.map((p) => p.after)) },
    pairs,
    added,
    removed,
    duplicates: { before: x.duplicates, after: y.duplicates },
    unpairable: { before: x.unpairable, after: y.unpairable },
  };
}

export function formatMetrics(m: ReturnType<typeof metrics>) {
  return [
    "wrong_load " + m.wrong_load.errors + "/" + m.wrong_load.denominator,
    "missed " + m.missed.errors + "/" + m.missed.denominator,
    "coverage " + (m.coverage === null ? "unknown" : m.total - m.unknown + "/" + m.total),
    "unknown " + m.unknown + " " + JSON.stringify(m.unknownReasons),
  ].join("  ");
}
