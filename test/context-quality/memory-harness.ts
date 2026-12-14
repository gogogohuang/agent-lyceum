// Runs a memory fixture through the real retrieval + selector seams (#246). No I/O, no network, no LLM.
import type { ResolvedAgent } from "../../src/config.js";
import { selectContext } from "../../src/context-select.js";
import {
  extractKeywords,
  memoryRetrievalRoots,
  rankMemorySnapshot,
  type MemoryRetrievalSettings,
  type MemoryScope,
  type MemorySnapshot,
} from "../../src/memory-retrieval.js";
import { MEMRET_ID_PREFIX, memoryRetrievalItems } from "../../src/memory-retrieval-context.js";
import {
  falseRetrievals,
  meanDefined,
  precisionAtK,
  recallAtK,
  reciprocalRank,
  setRecall,
  violations,
  type Ratio,
} from "./metrics.js";
import { MEMORY_FIXTURE_VERSION, type MemoryCase } from "./memory-fixtures.js";

export type MemoryOutcome = "included" | "not_ranked" | "selector_budget" | "not_admitted";

export interface MemoryCaseResult {
  ranked: string[];
  /** Included item ids (memory ids without the `memret:` prefix, plus required item ids). */
  included: string[];
  excluded: string[];
  /** Per fixture memory: where it ended up. not_ranked = admitted but never ranked (vetoed, no keyword match, or below top K). */
  perId: Record<string, MemoryOutcome>;
  metrics: {
    precisionAtK: Ratio;
    recallAtK: Ratio;
    mrr: Ratio;
    requiredRecall: Ratio;
    relevantOptionalRecall: Ratio;
  };
  violations: string[];
  falseRetrievals: string[];
  optionalBytes: number;
  requiredBytes: number;
}

const memId = (scope: MemoryScope, rel: string): string => `${scope}:${rel}`;
const strip = (id: string): string => (id.startsWith(MEMRET_ID_PREFIX) ? id.slice(MEMRET_ID_PREFIX.length) : id);

function agentFor(kind: MemoryCase["agent"]): ResolvedAgent {
  const base = kind === "lead"
    ? { memory: { global: "/mem/global", project: "/mem/project", task: "/mem/task" } }
    : { memory: { task: "/mem/task" }, sharedMemory: { global: "/mem/shared-global", project: "/mem/shared-project" } };
  return { name: kind, agentMd: "/mem/AGENT.md", ...base } as unknown as ResolvedAgent;
}

export function evaluateMemoryCase(c: MemoryCase, settings: MemoryRetrievalSettings): MemoryCaseResult {
  const admitted = new Set(memoryRetrievalRoots(agentFor(c.agent)).map((r) => r.scope));
  const snapshot: MemorySnapshot = {
    indexes: [],
    files: c.memories
      .filter((m) => admitted.has(m.scope))
      .map((m) => ({
        scope: m.scope,
        rel: m.rel,
        path: `/mem/${m.scope}/${m.rel}`,
        read: { ok: true as const, buf: Buffer.from(m.text, "utf8"), mtimeMs: m.mtimeMs, truncated: false },
      })),
    scanTruncated: false,
    skips: {},
  };
  const ranking = rankMemorySnapshot(extractKeywords(c.query), snapshot, settings);
  const ranked = ranking.entries.map((e) => e.id);
  const optional = memoryRetrievalItems({ ...ranking, durationMs: 0 });
  const selection = selectContext([...c.requiredItems, ...optional], c.budget);
  const included = selection.included.map((i) => strip(i.id));
  const excluded = selection.excluded.map((i) => strip(i.id));

  const perId: Record<string, MemoryOutcome> = {};
  for (const m of c.memories) {
    const id = memId(m.scope, m.rel);
    perId[id] = !admitted.has(m.scope)
      ? "not_admitted"
      : included.includes(id)
        ? "included"
        : excluded.includes(id)
          ? "selector_budget"
          : "not_ranked";
  }

  const k = settings.topK;
  return {
    ranked,
    included,
    excluded,
    perId,
    metrics: {
      precisionAtK: precisionAtK(ranked, c.relevant, k),
      recallAtK: recallAtK(ranked, c.relevant, k),
      mrr: reciprocalRank(ranked, c.relevant, k),
      requiredRecall: setRecall(included, c.required),
      relevantOptionalRecall: setRecall(included, c.relevant),
    },
    violations: violations(included, c.forbidden),
    falseRetrievals: falseRetrievals(ranked, c.relevant, k),
    optionalBytes: selection.optionalBytes,
    requiredBytes: selection.requiredBytes,
  };
}

export function buildMemoryReport(cases: readonly MemoryCase[], settings: MemoryRetrievalSettings) {
  const rows = cases.map((c) => {
    const r = evaluateMemoryCase(c, settings);
    const scopeOf = new Map(c.memories.map((m) => [memId(m.scope, m.rel), m.scope] as const));
    return {
      id: c.id,
      description: c.description,
      query: c.query,
      agent: c.agent,
      budgetBytes: c.budget,
      ...(c.limitation ? { limitation: c.limitation } : {}),
      relevant: c.relevant,
      required: c.required,
      forbidden: c.forbidden,
      conflicts: (c.conflicts ?? []).map((g) => g.map((id) => ({ id, scope: scopeOf.get(id) ?? "unknown" }))),
      ...r,
    };
  });
  const metricNames = ["precisionAtK", "recallAtK", "mrr", "requiredRecall", "relevantOptionalRecall"] as const;
  const noRel = rows.filter((r) => r.relevant.length === 0);
  const casesWithFalseRetrieval = noRel.filter((r) => r.falseRetrievals.length > 0).length;
  const rate: Ratio = noRel.length === 0 ? "n/a" : casesWithFalseRetrieval / noRel.length;
  return {
    fixtureVersion: MEMORY_FIXTURE_VERSION,
    config: {
      k: settings.topK,
      topK: settings.topK,
      weights: settings.weights,
      budgetsBytes: Object.fromEntries(rows.map((r) => [r.id, r.budgetBytes])),
    },
    cases: rows,
    aggregate: {
      cases: rows.length,
      metrics: Object.fromEntries(metricNames.map((m) => [m, meanDefined(rows.map((r) => r.metrics[m]))])),
      violations: rows.reduce((n, r) => n + r.violations.length, 0),
      optionalBytes: rows.reduce((n, r) => n + r.optionalBytes, 0),
      noRelevantMisRetrieval: {
        cases: noRel.length,
        casesWithFalseRetrieval,
        falseRetrievalIds: noRel.flatMap((r) => r.falseRetrievals),
        rate,
      },
    },
  };
}
