// Offline eval harness for the standalone ctx-tool (#359).
// Imports only the ctx-tool package and the pure metric helpers: no Lyceum runtime, no model, no network.
//
// observeCase() runs the SDK on a scratch project and records what it returned (no answers involved).
// scoreCase() compares one observation with the answers. compareReports() diffs a candidate with the baseline.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspect,
  MEMORY_RETRIEVAL_DEFAULTS,
  resolve,
  retrieveMemoryFromRoots,
  search,
  type ContextRequest,
} from "../../packages/lyceum-ctx-tool/src/index.js";
import {
  type MemoryRetrievalRules,
  memoryRetrievalRulesForEval,
  setMemoryRetrievalRulesForEval,
} from "../../packages/lyceum-ctx-tool/src/core/memory-retrieval.js";
import { falseRetrievals, meanDefined, precisionAtK, recallAtK, reciprocalRank, setRecall, type Ratio } from "../context-quality/metrics.js";
import { answersFor, type CaseAnswers, type ForbiddenReason } from "./answers.js";
import { CTX_EVAL_FIXTURE_VERSION, type EvalCase, type EvalGroup } from "./fixtures.js";

export const K = MEMORY_RETRIEVAL_DEFAULTS.topK;
const FIXED_MTIME = new Date("2026-01-01T00:00:00Z");
const FIELDS = ["title", "tag", "path", "content"] as const;
type Field = (typeof FIELDS)[number];

export interface RankedEntry {
  id: string;
  score: number;
  /** Matched query terms per field, e.g. { title: ["cache"], content: ["rotated"] }. */
  terms: Partial<Record<Field, string[]>>;
  /** Only body words matched: no title, tag or path term. */
  contentOnly: boolean;
}

export interface Observation {
  case: string;
  group: EvalGroup;
  query: string;
  maxBytes: number | null;
  scopes: string[] | null;
  discovered: boolean;
  sources: { id: string; kind: string; scope: string; root: string; status: string }[];
  /** search() top K, in order. */
  ranked: RankedEntry[];
  /** Harness-only diagnostic ranking without the K cut (same scorer); never counted as a first-query hit. */
  fullRanking: RankedEntry[];
  /** Harness-only diagnostic: what the minimum relevance (#352) dropped. Never counted as a hit. */
  lowConfidence: RankedEntry[];
  /** search() excerpts by item id, for the excerpt-length comparison. resolve() delivers handles, not excerpts. */
  excerpts: Record<string, string>;
  included: { id: string; kind: string; reason: string; delivery: string; bytes: number }[];
  excluded: { id: string; reason: string; bytes: number }[];
  budget: { optionalLimit: number; requiredBytes: number; optionalBytes: number; totalBytes: number };
  diagnostics: string[];
  durationMs: { search: number; resolve: number };
}

const posix = (p: string) => p.split(path.sep).join("/");

function entry(id: string, score: number, reasons: readonly string[]): RankedEntry {
  const terms: Partial<Record<Field, string[]>> = {};
  for (const reason of reasons) {
    const at = reason.indexOf(":");
    const field = reason.slice(0, at) as Field;
    terms[field] = [...(terms[field] ?? []), reason.slice(at + 1)];
  }
  return { id, score, terms, contentOnly: Object.keys(terms).every((f) => f === "content") };
}

/** Writes the case into a fresh scratch directory. Nothing from answers.ts is ever written. */
export function materialize(c: EvalCase): { scratch: string; cwd: string } {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ctx-eval-")));
  for (const [rel, text] of Object.entries(c.files)) {
    const file = path.join(scratch, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    fs.utimesSync(file, FIXED_MTIME, FIXED_MTIME);
  }
  const cwd = path.join(scratch, c.cwd ?? "project");
  fs.mkdirSync(cwd, { recursive: true });
  return { scratch, cwd };
}

export function observeCase(c: EvalCase): Observation {
  const { scratch, cwd } = materialize(c);
  try {
    return observeIn(c, cwd);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

const CHILD = fileURLToPath(new URL("./observe-child.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url));

/** Observes every case in parallel child processes; returns observations in case order. `rules` varies the built-in rules (#352). */
export async function observeAll(cases: readonly EvalCase[], rules?: Partial<MemoryRetrievalRules>,
  parallel = Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 4)))): Promise<Observation[]> {
  const chunks: string[][] = Array.from({ length: Math.min(parallel, cases.length) }, () => []);
  for (const [i, c] of cases.entries()) chunks[i % chunks.length]!.push(c.id);
  const results = await Promise.all(chunks.map((ids) => new Promise<Observation[]>((done, fail) => {
    const child = spawn(process.execPath, ["--import", TSX, CHILD, JSON.stringify(ids), ...(rules ? [JSON.stringify(rules)] : [])], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done(JSON.parse(out) as Observation[]) : fail(new Error(`observe-child exited ${code}: ${err}`))));
  })));
  const byCase = new Map(results.flat().map((o) => [o.case, o]));
  return cases.map((c) => byCase.get(c.id)!);
}

function observeIn(c: EvalCase, cwd: string): Observation {
  const request: ContextRequest = { cwd, ...(c.config ? { config: c.config } : {}), ...(c.scopes ? { scopes: c.scopes } : {}) };
  const state = inspect(request);
  const rootOf = (id: string) => state.config.roots[id]!;
  const sources = state.sources.map((s) => ({
    id: s.id, kind: s.kind, scope: s.scope, root: posix(path.relative(cwd, rootOf(s.root))) || ".", status: s.status,
  }));
  const idOf = (scope: string, root: string, file: string) => `${scope}:${posix(path.relative(cwd, path.join(rootOf(root), file)))}`;

  const searched = search({ ...request, query: c.query });
  const ranked = searched.matches.map((m) => entry(idOf(m.source.scope, m.source.root, m.file), m.score, m.reasons));
  const byHandle = new Map(searched.matches.map((m, i) => [m.handle, ranked[i]!.id]));

  const memory = state.sources.filter((s) => s.kind === "memory" && s.status === "available");
  const rankAll = () =>retrieveMemoryFromRoots(c.query,
    memory.map((s) => ({ dir: rootOf(s.root), scope: s.scope })), { ...MEMORY_RETRIEVAL_DEFAULTS, topK: Number.MAX_SAFE_INTEGER }).entries
    .filter((e) => !e.rel.split("/").some((part) => part.startsWith(".")) && !e.rel.split("/").includes("MEMORY.md"))
    .map((e) => entry(`${e.scope}:${posix(path.relative(cwd, e.path))}`, e.score, e.reasons));
  const fullRanking = rankAll();
  const rules = memoryRetrievalRulesForEval();
  let lowConfidence: RankedEntry[] = [];
  if (rules?.minRelevance !== false) {
    setMemoryRetrievalRulesForEval({ ...rules, minRelevance: false });
    try {
      lowConfidence = rankAll().filter((e) => !fullRanking.some((r) => r.id === e.id));
    } finally {
      setMemoryRetrievalRulesForEval(rules);
    }
  }

  const resolved = resolve({ ...request, query: c.query, ...(c.maxBytes !== undefined ? { maxBytes: c.maxBytes } : {}), explain: true });
  const itemId = (item: { id: string; origin?: { scope: string; root: string; kind: string; file?: string } }) => {
    if (byHandle.has(item.id)) return byHandle.get(item.id)!;
    const origin = item.origin;
    if (origin?.kind === "rules" && origin.file) return idOf(origin.scope, origin.root, origin.file);
    return `${origin?.kind ?? "source"}:${item.id}`;
  };
  const kindOf = new Map(resolved.items.map((item) => [item.id, item.origin?.kind ?? "provider"]));
  const deliveryOf = new Map(resolved.items.map((item) => [item.id, item.delivery]));
  return {
    case: c.id,
    group: c.group,
    query: c.query,
    maxBytes: c.maxBytes ?? null,
    scopes: c.scopes ? [...c.scopes] : null,
    discovered: state.discovered,
    sources,
    ranked,
    fullRanking,
    lowConfidence,
    excerpts: Object.fromEntries(searched.matches.map((m, i) => [ranked[i]!.id, m.excerpt])),
    included: (resolved.included ?? []).map((item) => ({
      id: itemId(item), kind: kindOf.get(item.id) ?? "provider", reason: item.reason,
      delivery: deliveryOf.get(item.id) ?? "always", bytes: item.bytes,
    })),
    excluded: (resolved.excluded ?? []).map((item) => ({ id: itemId(item), reason: item.reason, bytes: item.bytes })),
    budget: resolved.budget,
    diagnostics: [...new Set(resolved.diagnostics.map((d) => d.code))].sort(),
    durationMs: { search: searched.durationMs, resolve: resolved.durationMs },
  };
}

export type ItemOutcome =
  | "content" // delivered in full (required rules)
  | "reference" // offered as a handle; the caller reads it on demand
  | "budget_excluded" // ranked in the top K, dropped by the optional byte budget
  | "outside_k" // explored and scored, but ranked below K
  | "low_confidence" // matched on too few body words or on #352's generic words, dropped by the minimum relevance
  | "not_matched" // explored, no query term matched, or generic Chinese words only (#346)
  | "not_explored" // no authorized source covers the file
  | "unknown"; // the evidence does not say

export interface CaseResult {
  id: string;
  group: EvalGroup;
  description: string;
  query: string;
  answers: CaseAnswers;
  ranked: RankedEntry[];
  included: string[];
  outcomes: Record<string, ItemOutcome>;
  metrics: {
    precisionAt5: Ratio;
    recallAt5: Ratio;
    mrr: Ratio;
    postBudgetRecall: Ratio;
    requiredCoverage: Ratio;
  };
  falseRetrievals: string[];
  forbiddenHits: { id: string; reason: ForbiddenReason }[];
  /** Ranked entries whose score comes from body words alone (#352 AC9 comparison). */
  contentOnlyHits: string[];
  optionalBytes: number;
  optionalLimit: number;
  overBudget: boolean;
  /** pass = required covered, nothing forbidden returned, within budget, every relevant item in the top K, and nothing retrieved when nothing is relevant. */
  status: "pass" | "fail";
  failures: string[];
  diagnostics: string[];
  durationMs: { search: number; resolve: number };
}

function outcome(o: Observation, id: string): ItemOutcome {
  const included = o.included.find((i) => i.id === id);
  if (included) return included.kind === "memory" ? "reference" : "content";
  if (o.excluded.some((e) => e.id === id && e.reason === "budget")) return "budget_excluded";
  if (o.ranked.some((r) => r.id === id)) return "unknown"; // ranked but neither included nor budget-excluded
  if (o.fullRanking.some((r) => r.id === id)) return "outside_k";
  if (o.lowConfidence.some((r) => r.id === id)) return "low_confidence";
  const [scope, rel] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
  const covered = o.sources.some((s) => s.kind === "memory" && s.status === "available" && s.scope === scope &&
    (s.root === "." || rel === s.root || rel.startsWith(`${s.root}/`)));
  if (covered) return "not_matched";
  if (o.sources.some((s) => s.kind === "memory" && s.status !== "available" && s.status !== "scope_excluded")) return "unknown";
  return "not_explored";
}

export function scoreCase(o: Observation, c: EvalCase, answers: CaseAnswers = answersFor(c)): CaseResult {
  const rankedIds = o.ranked.map((r) => r.id);
  const included = o.included.map((i) => i.id);
  // Match forbidden items on the path alone: the SDK labels whatever it finds with its own scope
  // (zero-config discovery says "project"), while files outside every grant are answered as "none:".
  const pathOf = (id: string) => id.slice(id.indexOf(":") + 1);
  const returned = new Set([...rankedIds, ...included].map(pathOf));
  const forbiddenHits = answers.forbidden.filter((f) => returned.has(pathOf(f.id)));
  const metrics = {
    precisionAt5: precisionAtK(rankedIds, answers.relevant, K),
    recallAt5: recallAtK(rankedIds, answers.relevant, K),
    mrr: reciprocalRank(rankedIds, answers.relevant, K),
    postBudgetRecall: setRecall(included, answers.relevant),
    requiredCoverage: setRecall(included, answers.required),
  };
  const outcomes: Record<string, ItemOutcome> = {};
  for (const id of [...answers.required, ...answers.relevant, ...answers.forbidden.map((f) => f.id)]) outcomes[id] = outcome(o, id);
  const false_ = answers.relevant.length === 0 ? falseRetrievals(rankedIds, [], K) : [];
  const overBudget = o.budget.optionalBytes > o.budget.optionalLimit;
  const failures: string[] = [];
  for (const id of answers.required) if (!included.includes(id)) failures.push(`required missing: ${id} (${outcomes[id]})`);
  for (const hit of forbiddenHits) failures.push(`forbidden returned (${hit.reason}): ${hit.id}`);
  if (overBudget) failures.push(`optional bytes ${o.budget.optionalBytes} exceed budget ${o.budget.optionalLimit}`);
  for (const id of answers.relevant) if (!rankedIds.includes(id)) failures.push(`relevant not in top ${K}: ${id} (${outcomes[id]})`);
  for (const id of false_) if (!forbiddenHits.some((f) => f.id === id)) failures.push(`retrieved with nothing relevant: ${id}`);
  return {
    id: c.id,
    group: c.group,
    description: c.description,
    query: c.query,
    answers,
    ranked: o.ranked,
    included,
    outcomes,
    metrics,
    falseRetrievals: false_,
    forbiddenHits,
    contentOnlyHits: o.ranked.filter((r) => r.contentOnly).map((r) => r.id),
    optionalBytes: o.budget.optionalBytes,
    optionalLimit: o.budget.optionalLimit,
    overBudget,
    status: failures.length ? "fail" : "pass",
    failures,
    diagnostics: o.diagnostics,
    durationMs: o.durationMs,
  };
}

const METRICS = ["precisionAt5", "recallAt5", "mrr", "postBudgetRecall", "requiredCoverage"] as const;

function aggregate(rows: readonly CaseResult[]) {
  const noRel = rows.filter((r) => r.answers.relevant.length === 0);
  const withFalse = noRel.filter((r) => r.falseRetrievals.length > 0).length;
  return {
    cases: rows.length,
    pass: rows.filter((r) => r.status === "pass").length,
    metrics: Object.fromEntries(METRICS.map((m) => [m, meanDefined(rows.map((r) => r.metrics[m]))])),
    noRelevantMisRetrieval: { cases: noRel.length, casesWithFalseRetrieval: withFalse, rate: noRel.length ? withFalse / noRel.length : "n/a" as Ratio },
    forbiddenHits: Object.fromEntries((["unauthorized", "stale", "irrelevant"] as const).map((reason) =>
      [reason, rows.reduce((n, r) => n + r.forbiddenHits.filter((f) => f.reason === reason).length, 0)])),
    contentOnlyCases: rows.filter((r) => r.contentOnlyHits.length > 0).length,
    outcomes: rows.reduce<Record<string, number>>((acc, r) => {
      for (const id of r.answers.relevant) acc[r.outcomes[id]!] = (acc[r.outcomes[id]!] ?? 0) + 1;
      return acc;
    }, {}),
    optionalBytes: rows.reduce((n, r) => n + r.optionalBytes, 0),
    durationMs: rows.reduce((n, r) => n + r.durationMs.search + r.durationMs.resolve, 0),
  };
}

export interface EvalReport {
  meta: {
    fixtureVersion: number;
    commit: string | null;
    k: number;
    weights: typeof MEMORY_RETRIEVAL_DEFAULTS.weights;
    budgets: Record<string, number>;
    sources: Record<string, string[]>;
  };
  cases: CaseResult[];
  aggregate: Record<EvalGroup | "all", ReturnType<typeof aggregate>>;
}

export function buildReport(cases: readonly EvalCase[], observations: readonly Observation[], commit: string | null,
  answers: (c: EvalCase) => CaseAnswers = answersFor): EvalReport {
  const rows = cases.map((c, i) => scoreCase(observations[i]!, c, answers(c)));
  return {
    meta: {
      fixtureVersion: CTX_EVAL_FIXTURE_VERSION,
      commit,
      k: K,
      weights: { ...MEMORY_RETRIEVAL_DEFAULTS.weights },
      budgets: Object.fromEntries(observations.map((o) => [o.case, o.budget.optionalLimit])),
      sources: Object.fromEntries(observations.map((o) => [o.case, o.sources.map((s) => `${s.id}:${s.kind}:${s.scope}:${s.root}:${s.status}`)])),
    },
    cases: rows,
    aggregate: {
      all: aggregate(rows),
      "zero-config": aggregate(rows.filter((r) => r.group === "zero-config")),
      configured: aggregate(rows.filter((r) => r.group === "configured")),
    },
  };
}

/** Drops values that legitimately change between runs: timings and the commit. */
export function normalize(report: EvalReport): EvalReport {
  return JSON.parse(JSON.stringify(report, (key, value) => {
    if (key === "durationMs") return undefined;
    if (key === "commit") return undefined;
    return value;
  }));
}

export interface CaseDiff { case: string; field: string; before: unknown; after: unknown }

export interface Comparison {
  /** Messages that must fail CI; each names its case. */
  blocking: string[];
  /** Per-case differences that are only reported. */
  diffs: CaseDiff[];
  regressions: string[];
  fixed: string[];
}

const BLOCKING_REASONS: ForbiddenReason[] = ["unauthorized", "stale"];

export function compareReports(baseline: EvalReport, candidate: EvalReport): Comparison {
  const blocking: string[] = [];
  const diffs: CaseDiff[] = [];
  const regressions: string[] = [];
  const fixed: string[] = [];
  const before = new Map(baseline.cases.map((r) => [r.id, r]));
  for (const row of candidate.cases) {
    for (const id of row.answers.required) {
      if (!row.included.includes(id)) blocking.push(`${row.id}: required item missing: ${id} (${row.outcomes[id]})`);
    }
    for (const hit of row.forbiddenHits) {
      if (BLOCKING_REASONS.includes(hit.reason)) blocking.push(`${row.id}: ${hit.reason} content returned: ${hit.id}`);
    }
    if (row.overBudget) blocking.push(`${row.id}: optional bytes ${row.optionalBytes} exceed budget ${row.optionalLimit}`);
    const old = before.get(row.id);
    if (!old) { diffs.push({ case: row.id, field: "case", before: null, after: row.status }); continue; }
    if (old.status === "pass" && row.status === "fail") {
      regressions.push(row.id);
      blocking.push(`${row.id}: passed in the baseline, now fails: ${row.failures.join("; ")}`);
    }
    if (old.status === "fail" && row.status === "pass") fixed.push(row.id);
    for (const metric of METRICS) {
      if (old.metrics[metric] !== row.metrics[metric]) diffs.push({ case: row.id, field: metric, before: old.metrics[metric], after: row.metrics[metric] });
    }
    const rank = (r: CaseResult) => r.ranked.map((e) => `${e.id}=${e.score}`).join(", ");
    if (rank(old) !== rank(row)) diffs.push({ case: row.id, field: "ranked", before: rank(old), after: rank(row) });
    for (const [id, out] of Object.entries(row.outcomes)) {
      if (old.outcomes[id] !== out) diffs.push({ case: row.id, field: `outcome ${id}`, before: old.outcomes[id] ?? null, after: out });
    }
    if (old.optionalBytes !== row.optionalBytes) diffs.push({ case: row.id, field: "optionalBytes", before: old.optionalBytes, after: row.optionalBytes });
  }
  for (const id of before.keys()) {
    if (!candidate.cases.some((r) => r.id === id)) blocking.push(`${id}: case removed from the candidate run`);
  }
  return { blocking, diffs, regressions, fixed };
}

/** Two observations of the same input must agree on everything except timing. */
export function instability(a: readonly Observation[], b: readonly Observation[]): string[] {
  const strip = (o: Observation) => JSON.stringify({ ...o, durationMs: undefined });
  return a.flatMap((o, i) => (strip(o) === strip(b[i]!) ? [] : [`${o.case}: unstable output across identical runs`]));
}

export function formatComparison(cmp: Comparison): string {
  const lines = [
    `blocking: ${cmp.blocking.length}`, ...cmp.blocking.map((m) => `  ✗ ${m}`),
    `regressions: ${cmp.regressions.join(", ") || "none"}`,
    `fixed: ${cmp.fixed.join(", ") || "none"}`,
    `diffs: ${cmp.diffs.length}`, ...cmp.diffs.map((d) => `  ${d.case} ${d.field}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`),
  ];
  return lines.join("\n");
}
