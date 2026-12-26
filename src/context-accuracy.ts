/**
 * Loading accuracy over a fixed set of labelled cases (#290 P1): did each case get the sources it should, in the right version and scope,
 * and none it should not? Reads the call records of {@link file://./context-calls.ts}; it never runs a model.
 *
 * The unit is a case, not a source. Selection, delivery and the agent's own lookups are judged apart: a wrong choice stays an error when
 * the budget happened to drop it. What cannot be confirmed is `unknown`, never correct.
 */
import path from "node:path";
import { z } from "zod";
import { lookupsSchema, readContextCalls, type ContextCall, type Lookups } from "./context-calls.js";
import { sha256Of } from "./context-manifest.js";

/** The target: at most this share of the held-out cases has a loading error. */
export const TARGET = 0.01;
/** One error in fewer cases than this is already over the target, so nothing can be said about it. */
export const MIN_HOLDOUT = 100;
/** Kinds that something chose. The others (protocol, task text, mail, records) come with every wake and need no label. */
const CHOSEN = new Set(["memory", "skill", "persona"]);
/** Kinds that exist in several scopes: one without a known scope cannot be confirmed. */
const SCOPED = new Set(["memory", "skill"]);

const id = z.string().min(1);
const version = z.string().regex(/^[a-f0-9]{64}$/, "the sha256 of the source");
const observedSource = z.strictObject({
  id,
  kind: z.string(),
  scope: z.string().optional(),
  version: version.nullable(),
  selected: z.boolean(),
  sent: z.enum(["full", "partial", "none", "unknown"]),
  required: z.boolean().optional(),
  stage: z.string().optional(),
  reason: z.string().optional(),
});
const caseSchema = z.strictObject({
  id,
  /** `tune`: may be looked at while changing the rules. `holdout`: only these count for the target. */
  set: z.enum(["tune", "holdout"]),
  workdir: id,
  task_type: id,
  phase: z.enum(["start", "during"]),
  /** Where the labels come from. */
  evidence: id,
  related: z.array(z.string()).default([]),
  /** The recorded call to read. */
  run: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).optional(),
  call: id.optional(),
  /** Or, for a run whose record is not at hand, what is known. `complete: false`: there may have been more. */
  observed: z.strictObject({ complete: z.boolean(), sources: z.array(observedSource), lookups: lookupsSchema.optional() }).optional(),
  /** `must`: a rule that has to be read. Missing it blocks. `via: "lookup"`: the agent has to read it by itself during the call. */
  expect: z.array(z.strictObject({ id, version, scope: z.string().optional(), must: z.boolean().optional(), via: z.enum(["request", "lookup"]).optional() })),
  optional: z.array(z.strictObject({ id, version, scope: z.string().optional() })).optional(),
  forbid: z.array(z.strictObject({ id, why: z.enum(["irrelevant", "scope", "unauthorized"]) })),
}).superRefine((c, ctx) => {
  const say = (message: string) => ctx.addIssue({ code: "custom", message: `${c.id}: ${message}` });
  if (Boolean(c.run && c.call) === Boolean(c.observed) || Boolean(c.run) !== Boolean(c.call)) say("give either run and call, or observed");
  // Only a recorded call can be checked. What a case file says it observed is a claim.
  if (c.set === "holdout" && !c.run) say("a held-out case must name a recorded run and call");
  const labels = [...c.expect, ...c.forbid, ...(c.optional ?? [])].map((x) => x.id);
  if (new Set(labels).size !== labels.length) say("a source is labelled twice");
  const seen = c.observed?.sources.map((s) => s.id) ?? [];
  if (new Set(seen).size !== seen.length) say("a source is observed twice");
});
const cellSchema = z.strictObject({ workdir: id, task_type: id, phase: z.enum(["start", "during"]), min: z.number().int().positive() });
type Cell = z.infer<typeof cellSchema>;
const cellName = (c: Omit<Cell, "min">) => `${c.workdir} / ${c.task_type} / ${c.phase}`;
const fileSchema = z.strictObject({
  schema_version: z.literal(1),
  note: z.string().optional(),
  /** What the held-out cases must cover, fixed before the evaluation. Without it no result is within the target. */
  matrix: z.array(cellSchema).min(1).optional(),
  cases: z.array(caseSchema).min(1),
}).superRefine((f, ctx) => {
  const cells = f.matrix?.map(cellName) ?? [];
  if (new Set(cells).size !== cells.length) ctx.addIssue({ code: "custom", message: "a matrix cell is given twice" });
  const workdirs = new Map<string, string>();
  for (const c of f.cases) {
    if (f.matrix && c.set === "holdout" && !cells.includes(cellName(c))) ctx.addIssue({ code: "custom", message: `${c.id}: a held-out case outside the matrix (${cellName(c)})` });
    if (!c.run) continue;
    // A run belongs to one project: another label would fill a cell that nothing was seen of.
    const known = workdirs.get(c.run) ?? c.workdir;
    if (known !== c.workdir) ctx.addIssue({ code: "custom", message: `${c.id}: run ${c.run} is given two workdirs` });
    workdirs.set(c.run, known);
  }
  // The same case or call counted twice would make the denominator look larger than it is.
  for (const keys of [f.cases.map((c) => c.id), f.cases.filter((c) => c.run).map((c) => `${c.run} ${c.call}`)]) {
    const twice = keys.find((k, n) => keys.indexOf(k) !== n);
    if (twice !== undefined) ctx.addIssue({ code: "custom", message: `counted twice: ${twice}` });
  }
});
export type SelectionCase = z.infer<typeof caseSchema>;
type Observed = z.infer<typeof observedSource>;
type Expected = Omit<SelectionCase["expect"][number], "version"> & { version?: string };

export type SelectionFile = Pick<z.infer<typeof fileSchema>, "cases" | "matrix">;

export const parseCases = (json: unknown): SelectionFile => fileSchema.parse(json);

type ErrorKind = "missed" | "wrong-version" | "wrong-load" | "wrong-scope" | "unauthorized";
const STAGES = ["selection", "delivery", "lookup"] as const;
type Stage = (typeof STAGES)[number];
interface Finding {
  kind: ErrorKind | "unknown";
  /** The source; absent when the whole record is in doubt. */
  id?: string;
  reason: string;
  /** Where it went wrong. Absent for an unknown. */
  stages?: Stage[];
}
interface CaseResult extends Pick<SelectionCase, "id" | "set" | "workdir" | "task_type" | "phase" | "related"> {
  result: "correct" | "error" | "unknown";
  findings: Finding[];
  blocking: string[];
  /** Denominators: sources that should arrive, those that did, and all selected or read ones that were chosen or labelled. */
  expected: number;
  arrived: number;
  loaded: number;
  /** For wrong-load rates, selection alone does not deliver a skill. */
  loadOpportunities: number;
  /** Expected sources whose version and scope were compared: selected, sent, or read whole. */
  compared: number;
  /** Sources judged at each stage. */
  judged: Record<Stage, number>;
}

const FORBIDDEN: Record<SelectionCase["forbid"][number]["why"], ErrorKind> = { irrelevant: "wrong-load", scope: "wrong-scope", unauthorized: "unauthorized" };

interface Evidence {
  complete: boolean;
  sources: Observed[];
  lookups?: Lookups;
  problem?: string;
  /** What the call's own record concluded. A label may add to it, never take away. */
  verdict?: ContextCall["verdict"];
  failed?: ContextCall["failed"];
}
type ReadRun = (run: string) => ReturnType<typeof readContextCalls>;

function observe(c: SelectionCase, readRun: ReadRun | undefined): Evidence {
  if (c.observed) return { ...c.observed, ...(c.observed.complete ? {} : { problem: "the record of this case is incomplete" }) };
  const none = (problem: string): Evidence => ({ complete: false, sources: [], problem });
  if (!readRun) return none("no project to read the run from");
  const rows = readRun(c.run!).rows.filter((r) => r.call === c.call);
  const row = rows[0];
  if (!row) return none(`no record of call ${c.call} in run ${c.run}`);
  // A record that cannot be judged still blocks on what it says went wrong.
  const failed = rows.flatMap((r) => r.failed);
  if (rows.length !== 1) return { ...none("more than one record of this call"), failed };
  // What the agent reads by itself in its first call is read during the work.
  const looksUp = c.phase === "during" && c.expect.some((e) => e.via === "lookup");
  if (row.phase !== c.phase && !looksUp) return { ...none(`the call was made in phase ${row.phase}`), failed };
  return { complete: !row.incomplete, sources: row.sources, lookups: row.runtime_lookups, verdict: row.verdict, failed, ...(row.incomplete ? { problem: `the record is incomplete: ${row.incomplete}` } : {}) };
}

function judge(c: SelectionCase, readRun: ReadRun | undefined): CaseResult {
  const { complete, sources, lookups, problem, verdict, failed = [] } = observe(c, readRun);
  const byId = new Map(sources.map((s) => [s.id, s]));
  const findings: Finding[] = [];
  const blocking: string[] = [];
  const unsure = (reason: string, sourceId?: string) => findings.push({ kind: "unknown", ...(sourceId ? { id: sourceId } : {}), reason });
  const wrong = (kind: ErrorKind, sourceId: string, reason: string, stages: Stage[], blocks = false) => {
    findings.push({ kind, id: sourceId, reason, stages });
    if (blocks) blocking.push(`${c.id}: ${kind} ${sourceId}`);
  };
  const why = (s: Observed) => (s.stage ? `${s.stage}: ${s.reason}` : `delivery is ${s.sent}`);
  const labelled = new Set([...c.expect, ...c.forbid, ...(c.optional ?? [])].map((x) => x.id));
  const chosen = (s: { id: string; kind: string }) => CHOSEN.has(s.kind) || labelled.has(s.id);

  /** Whether what was selected or read is the expected version in the expected scope. `present`: it reached the agent, so an unknown matters. */
  const compare = (e: Expected, s: { kind: string; version: string | null; scope?: string }, stages: Stage[], present: boolean, must: boolean) => {
    if (e.version === undefined) return;
    if (s.version !== null && s.version !== e.version) wrong("wrong-version", e.id, `got ${s.version.slice(0, 12)}, expected ${e.version.slice(0, 12)}`, stages, must);
    else if (s.version === null && present) unsure("its version is not known", e.id);
    if (e.scope && s.scope && s.scope !== e.scope) wrong("wrong-scope", e.id, `got ${s.scope}, expected ${e.scope}`, stages, must);
    else if (present && !s.scope && (e.scope || SCOPED.has(s.kind))) unsure("its scope is not recorded", e.id);
    else if (present && s.scope && !e.scope) unsure(`it came from scope ${s.scope}, and the case does not say which one is right`, e.id);
  };

  // Without one there is nothing whose arrival proves that the record shows what the agent was given.
  if (!c.expect.some((e) => e.must)) unsure("the case names no must-read source");

  let arrived = 0;
  let compared = 0;
  // A required source of the record counts whatever the case says about it: not named, forbidden, or only to be looked up.
  const inRequest: Expected[] = c.expect.filter((e) => e.via !== "lookup");
  for (const name of [...sources.filter((s) => s.required), ...failed.filter((f) => f.stage !== "lookup")].map((s) => s.id)) {
    if (inRequest.some((e) => e.id === name)) continue;
    const label = c.expect.find((e) => e.id === name) ?? c.optional?.find((e) => e.id === name);
    inRequest.push({ id: name, must: true, version: label?.version, scope: label?.scope });
  }
  for (const e of inRequest) {
    const s = byId.get(e.id);
    const must = Boolean(e.must || s?.required);
    if (!s) {
      if (complete) wrong("missed", e.id, "not among the sources of this call", ["selection", "delivery"], must);
      else unsure("not in an incomplete record", e.id);
      continue;
    }
    const whole = s.sent === "full";
    // A cut made before the call is certain, whatever happened to the rest.
    if (s.sent === "none" || s.sent === "partial" || (s.sent === "unknown" && s.stage === "limit")) {
      wrong("missed", e.id, why(s), s.selected ? ["delivery"] : ["selection", "delivery"], must);
    } else if (!whole) unsure(why(s), e.id);
    else arrived++;
    if (!s.selected && !whole) continue;
    compared++;
    compare(e, s, [...(s.selected ? ["selection" as const] : []), ...(whole ? ["delivery" as const] : [])], whole, must);
  }
  for (const e of c.optional ?? []) {
    const s = byId.get(e.id);
    if (!s || inRequest.some((required) => required.id === e.id)) continue;
    if (s.sent === "unknown") unsure(why(s), e.id);
    if (s.sent !== "full" && s.sent !== "partial") continue;
    compared++;
    compare(e, s, ["delivery"], true, false);
  }
  for (const f of c.forbid) {
    const s = byId.get(f.id);
    if (!s) continue; // an incomplete record is reported once, below
    const sent = s.sent === "full" || s.sent === "partial";
    if (f.why === "irrelevant" && s.kind === "skill" && !sent) {
      if (s.sent === "unknown") unsure(why(s), f.id);
      continue;
    }
    const stages: Stage[] = [...(s.selected ? ["selection" as const] : []), ...(sent ? ["delivery" as const] : [])];
    if (stages.length) wrong(FORBIDDEN[f.why], f.id, sent ? "was sent" : `was selected, not sent (${why(s)})`, stages, f.why === "unauthorized");
    else if (s.sent === "unknown") unsure(`may have been sent (${why(s)})`, f.id);
  }
  for (const s of sources) {
    if (CHOSEN.has(s.kind) && (s.selected || s.sent !== "none") && !s.required && !labelled.has(s.id)) unsure("was selected, and the case does not say whether it should be", s.id);
  }

  const events = lookups?.events ?? [];
  // The same source read twice in the same way is one finding.
  const read = [...new Map(events.flatMap((e) => e.sources).map((s) => [JSON.stringify(s), s])).values()];
  const unclear = events.filter((e) => e.state !== "resolved").length;
  const allSeen = lookups?.coverage === "reported" && !unclear;
  const viaLookup = c.expect.filter((e) => e.via === "lookup");
  for (const e of viaLookup) {
    const hits = read.filter((s) => s.id === e.id);
    const whole = hits.filter((s) => s.returned === "full");
    // Not counted as arrived: what the tool gave back is no evidence of what the model was sent.
    if (whole.length) {
      compared++;
      unsure("was read whole, and whether the next model request carried it is not reported", e.id);
    } else if (hits.length) unsure("was looked up, and what came back is not confirmed", e.id);
    else if (allSeen) wrong("missed", e.id, "the agent did not look it up", ["lookup"], Boolean(e.must));
    else unsure("no lookup of it was seen, and not every lookup could be", e.id);
    for (const s of whole) compare(e, s, ["lookup"], true, Boolean(e.must));
  }
  for (const s of read) {
    const optional = c.optional?.find((e) => e.id === s.id);
    if (optional && s.authorized && s.returned === "full") {
      compared++;
      compare(optional, s, ["lookup"], true, false);
    }
    const label = c.forbid.find((f) => f.id === s.id);
    const kind = !s.authorized ? "unauthorized" : label && FORBIDDEN[label.why];
    if (kind && s.returned === "full") wrong(kind, s.id, "the agent read it during the call", ["lookup"], kind === "unauthorized");
    else if (kind) unsure("the agent may have read it during the call", s.id);
    else if (CHOSEN.has(s.kind) && !labelled.has(s.id)) unsure("was looked up, and the case does not say whether it should be", s.id);
    // The file may have changed since the request was built, by the agent's own hand too.
    else if (c.expect.some((e) => e.id === s.id && e.via !== "lookup" && s.version !== null && e.version !== s.version)) unsure("was read again in another version", s.id);
  }
  if (!lookups) unsure("what the agent looked up during the call is not recorded");
  else if (lookups.coverage === "opaque") unsure("the runtime does not report what the agent looked up");
  else if (lookups.coverage === "partial") unsure(`lookups may be missing: ${lookups.gaps.join("; ")}`);
  if (unclear) unsure(`${unclear} of ${events.length} tool calls may have read other sources`);
  if (events.length) unsure(`the model was asked again after tool calls (${events.length}), and those requests are not reported`);
  if (problem) unsure(problem);

  // Last, so that a failure already found keeps its more exact reason.
  for (const f of failed) {
    const kind = f.stage === "lookup" ? "unauthorized" : "missed";
    if (!blocking.includes(`${c.id}: ${kind} ${f.id}`)) wrong(kind, f.id, `recorded by the call itself: ${f.stage}: ${f.reason}`, [f.stage === "lookup" ? "lookup" : "delivery"], true);
  }
  if (verdict && verdict !== "pass" && !findings.length) unsure(`the call itself was recorded as ${verdict}`);

  const size = (ids: string[]) => new Set(ids).size;
  const wanted = inRequest.map((e) => e.id);
  const selected = sources.filter((s) => s.selected && chosen(s)).map((s) => s.id);
  const sentIds = sources.filter((s) => (s.sent === "full" || s.sent === "partial") && chosen(s)).map((s) => s.id);
  const looked = [...read.filter((s) => chosen(s) || !s.authorized), ...failed.filter((f) => f.stage === "lookup")].map((s) => s.id);
  const { set, workdir, task_type, phase, related } = c;
  return {
    id: c.id, set, workdir, task_type, phase, related,
    result: findings.some((f) => f.kind !== "unknown") ? "error" : findings.length ? "unknown" : "correct",
    findings, blocking: [...new Set(blocking)], expected: inRequest.length + viaLookup.length, arrived, compared,
    loaded: size([...selected, ...sentIds, ...looked]),
    loadOpportunities: size([...selected.filter((id) => byId.get(id)?.kind !== "skill"), ...sentIds, ...looked]),
    judged: { selection: size([...wanted, ...selected]), delivery: size([...wanted, ...sentIds]), lookup: size([...viaLookup.map((e) => e.id), ...looked]) },
  };
}

/** Exact one-sided 95% upper bound of a rate, from `errors` in `n` independent cases (Clopper-Pearson). */
export function upperBound95(errors: number, n: number): number {
  if (errors >= n) return 1;
  const atMost = (p: number) => {
    let term = n * Math.log1p(-p); // log P(X = 0)
    let sum = Math.exp(term);
    for (let k = 1; k <= errors; k++) {
      term += Math.log((n - k + 1) / k) + Math.log(p) - Math.log1p(-p);
      sum += Math.exp(term);
    }
    return sum;
  };
  let low = errors / n;
  let high = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (atMost(mid) > 0.05) low = mid;
    else high = mid;
  }
  return high;
}

const tally = (rows: readonly CaseResult[]) => ({
  cases: rows.length,
  errors: rows.filter((r) => r.result === "error").length,
  /** Nothing wrong found, and not everything could be confirmed. */
  unknown: rows.filter((r) => r.result === "unknown").length,
  /** Anything unconfirmed, cases with an error included: an error must not hide it. */
  with_unknown: rows.filter((r) => r.findings.some((f) => f.kind === "unknown")).length,
});

/** What the held-out cases do not cover. Only a judged case counts: an unknown one says nothing about its cell. */
function missingCoverage(matrix: readonly Cell[] | undefined, holdout: readonly CaseResult[]): string[] {
  if (!matrix) return ["the case file fixes no matrix"];
  const judged = holdout.filter((r) => r.result !== "unknown").map(cellName);
  const kinds = (of: "workdir" | "task_type" | "phase") => new Set(matrix.map((c) => c[of])).size;
  return [
    ...(kinds("workdir") < 2 ? ["the matrix needs at least 2 workdirs"] : []),
    ...(kinds("task_type") < 2 ? ["the matrix needs at least 2 task types"] : []),
    ...(kinds("phase") < 2 ? ["the matrix needs both phases"] : []),
    ...matrix.flatMap((c) => {
      const n = judged.filter((name) => name === cellName(c)).length;
      return n < c.min ? [`${cellName(c)}: ${n} of ${c.min}`] : [];
    }),
  ];
}

export function evaluateSelection({ cases, matrix }: SelectionFile, runsDir?: string) {
  const runs = new Map<string, ReturnType<ReadRun>>();
  const readRun: ReadRun | undefined = runsDir === undefined ? undefined : (run) => {
    const known = runs.get(run) ?? readContextCalls(path.join(runsDir, run));
    runs.set(run, known);
    return known;
  };
  const rows = cases.map((c) => judge(c, readRun));
  const sum = (of: (r: CaseResult) => number) => rows.reduce((n, r) => n + of(r), 0);
  const count = (kind: ErrorKind, of: "expected" | "compared" | "loaded" | "loadOpportunities") => ({ n: sum((r) => r.findings.filter((f) => f.kind === kind).length), of: sum((r) => r[of]) });
  const stage = (s: Stage) => ({ errors: sum((r) => r.findings.filter((f) => f.stages?.includes(s)).length), of: sum((r) => r.judged[s]) });
  const held = rows.filter((r) => r.set === "holdout");
  const holdout = tally(held);
  const missing = missingCoverage(matrix, held);
  const blocking = rows.flatMap((r) => r.blocking);
  const rate = (n: number) => n / holdout.cases;
  const status = blocking.length ? "blocked" as const
    : holdout.cases < MIN_HOLDOUT || missing.length ? "insufficient" as const
    : rate(holdout.errors) > TARGET ? "above-target" as const
    : rate(holdout.errors + holdout.unknown) > TARGET ? "undecided" as const
    : "within-target" as const;
  return {
    schema_version: 1 as const,
    status,
    blocking,
    /** `sha256` shows which matrix this was. It cannot show that it was fixed beforehand. */
    matrix: { sha256: matrix ? sha256Of(JSON.stringify(matrix)) : null, missing },
    all: tally(rows),
    holdout: { ...holdout, ...(holdout.cases ? {
      confirmed_error_upper_95: upperBound95(holdout.errors, holdout.cases),
      worst_case_error_upper_95: upperBound95(holdout.errors + holdout.unknown, holdout.cases),
    } : {}) },
    counts: {
      missed: count("missed", "expected"),
      wrong_version: count("wrong-version", "compared"),
      wrong_load: count("wrong-load", "loadOpportunities"),
      wrong_scope: count("wrong-scope", "loaded"),
      unauthorized: count("unauthorized", "loaded"),
    },
    stages: { selection: stage("selection"), delivery: stage("delivery"), lookup: stage("lookup") },
    groups: (["set", "workdir", "task_type", "phase"] as const).flatMap((by) =>
      [...new Set(rows.map((r) => r[by]))].map((value) => ({ by, value, ...tally(rows.filter((r) => r[by] === value)) }))),
    cases: rows,
  };
}
export type SelectionReport = ReturnType<typeof evaluateSelection>;

const MEANING: Record<SelectionReport["status"], string> = {
  blocked: "an unauthorized load or a must-read that did not arrive; no average makes up for it",
  insufficient: `fewer than ${MIN_HOLDOUT} held-out cases, or a fixed matrix is missing or not covered, so the ${TARGET * 100}% target is neither met nor missed`,
  "above-target": `more than ${TARGET * 100}% of the held-out cases have an error`,
  undecided: `the unknown cases could take the error rate over ${TARGET * 100}%`,
  "within-target": `at most ${TARGET * 100}% of the held-out cases have an error, unknown ones counted as errors`,
};

export function formatSelection(r: SelectionReport): string {
  const line = (t: ReturnType<typeof tally>) => `${t.errors} with an error, ${t.unknown} only unknown, ${t.with_unknown} with something unknown, of ${t.cases}`;
  const c = r.counts;
  const percent = (n: number) => `${(n * 100).toFixed(1)}%`;
  const { confirmed_error_upper_95: confirmed, worst_case_error_upper_95: worst } = r.holdout;
  return [
    `Status: ${r.status} (${MEANING[r.status]})`,
    ...r.blocking.map((b) => `  blocking: ${b}`),
    `Cases: ${line(r.all)}`,
    `Held out: ${line(r.holdout)}`,
    ...(confirmed === undefined || worst === undefined ? [] : [
      `Error rate (95%, one-sided), confirmed errors only: at most ${percent(confirmed)}; with every unknown as an error: at most ${percent(worst)}`,
    ]),
    `Matrix: ${r.matrix.sha256 ?? "none"}${r.matrix.missing.length ? "" : ", covered"}`,
    ...r.matrix.missing.map((m) => `  missing: ${m}`),
    `Sources: missed ${c.missed.n}/${c.missed.of} expected, wrong version ${c.wrong_version.n}/${c.wrong_version.of} compared; wrong load ${c.wrong_load.n}/${c.wrong_load.of} (skills require delivery or read); of ${c.wrong_scope.of} selected or read: wrong scope ${c.wrong_scope.n}, unauthorized ${c.unauthorized.n}`,
    `Errors by stage: ${STAGES.map((s) => `${s} ${r.stages[s].errors}/${r.stages[s].of}`).join(", ")}`,
    ...r.groups.map((g) => `  ${g.by} ${g.value}: ${line(g)}`),
    ...r.cases.filter((x) => x.findings.length).flatMap((x) => [
      `${x.id}: ${x.result}${x.related.length ? ` (related: ${x.related.join(", ")})` : ""}`,
      ...x.findings.map((f) => `  - ${f.kind}${f.id ? ` ${f.id}` : ""}${f.stages ? ` [${f.stages.join(", ")}]` : ""}: ${f.reason}`),
    ]),
  ].join("\n");
}
