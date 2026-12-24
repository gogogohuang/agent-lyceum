// #352: one-variable-at-a-time comparison on the fixed #359 cases, plus a separate set of extra cases.
// See docs/evaluations/ctx-tool-352-relevance.md.
//   npx vitest run test/ctx-eval-352.test.ts      compare with the committed report
//   npx vitest run test/ctx-eval-352.test.ts -u   rewrite it (review the diff case by case)
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  get,
  MEMORY_RETRIEVAL_DEFAULTS,
  resolve,
  search,
  selectContext,
} from "../packages/lyceum-ctx-tool/src/index.js";
import { MEMORY_RETRIEVAL_RULES, type MemoryRetrievalRules } from "../packages/lyceum-ctx-tool/src/core/memory-retrieval.js";
import { answersFor } from "./ctx-eval/answers.js";
import { CTX_EVAL_CASES, CTX_EVAL_FIXTURE_VERSION, type EvalCase } from "./ctx-eval/fixtures.js";
import {
  buildReport,
  type CaseResult,
  compareReports,
  type EvalReport,
  K,
  materialize,
  normalize,
  type Observation,
  observeAll,
} from "./ctx-eval/harness.js";
import { RELEVANCE_CASES, type RelevanceCase } from "./ctx-eval/relevance-cases.js";

const BASELINE = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./ctx-eval/__baseline__/report.json", import.meta.url)), "utf8")) as EvalReport;

/**
 * `original` is the scorer before #352. The next three change exactly one variable each. `withoutNames` is what #406
 * shipped; `combined` is what ships now and adds only the proper-name exception.
 */
const VARIANTS = {
  original: { aliases: false, minRelevance: false, distinctNames: false, excerptBytes: 2048 },
  aliases: { aliases: true, minRelevance: false, distinctNames: false, excerptBytes: 2048 },
  minRelevance: { aliases: false, minRelevance: true, distinctNames: false, excerptBytes: 2048 },
  excerpt1024: { aliases: false, minRelevance: false, distinctNames: false, excerptBytes: 1024 },
  withoutNames: { aliases: true, minRelevance: true, distinctNames: false, excerptBytes: 2048 },
  combined: undefined,
} satisfies Record<string, Partial<MemoryRetrievalRules> | undefined>;
type Variant = keyof typeof VARIANTS;
const NAMES = Object.keys(VARIANTS) as Variant[];

const ALL: readonly EvalCase[] = [...CTX_EVAL_CASES, ...RELEVANCE_CASES];
const answers = (c: EvalCase) => ("semantic" in c ? answersFor(c, (c as RelevanceCase).semantic) : answersFor(c));

/** What a host that embeds excerpts (Lyceum, `contextCandidates`) would deliver within the case's budget, framing excluded. */
function excerptDelivery(o: Observation, c: EvalCase) {
  const picked = selectContext(o.ranked.map((e, i) => ({
    id: e.id, source: "memory" as const, required: false, priority: -i, content: o.excerpts[e.id]!,
  })), o.budget.optionalLimit);
  const evidence = Object.entries((c as Partial<RelevanceCase>).evidence ?? {});
  return {
    included: picked.included.map((i) => i.id),
    budgetExcluded: picked.excluded.map((i) => i.id),
    bytes: picked.optionalBytes,
    ...(evidence.length ? { evidenceVisible: evidence.filter(([id, text]) => picked.included.some((i) => i.id === id && i.content.includes(text))).map(([id]) => id) } : {}),
  };
}

const seen = {} as Record<Variant, Observation[]>;
const reports = {} as Record<Variant, { fixed: EvalReport; extra: EvalReport }>;
const row = (variant: Variant, id: string): CaseResult =>
  [...reports[variant].fixed.cases, ...reports[variant].extra.cases].find((r) => r.id === id)!;
const delivery = (variant: Variant, id: string) => {
  const i = ALL.findIndex((c) => c.id === id);
  return excerptDelivery(seen[variant][i]!, ALL[i]!);
};
const passing = (variant: Variant, set: "fixed" | "extra") => reports[variant][set].cases.filter((r) => r.status === "pass").map((r) => r.id);

// macOS spawns helpers for filesystem operations. Give each independent evaluation
// its own timeout so adding a variant cannot exhaust the budget for the others.
for (const name of NAMES) {
  beforeAll(async () => {
    const n = CTX_EVAL_CASES.length;
    seen[name] = await observeAll(ALL, VARIANTS[name]);
    reports[name] = {
      fixed: normalize(buildReport(CTX_EVAL_CASES, seen[name].slice(0, n), null)),
      extra: normalize(buildReport(RELEVANCE_CASES, seen[name].slice(n), null, answers)),
    };
  }, 300_000);
}

const summary = (r: EvalReport) => {
  const { pass, cases, metrics, noRelevantMisRetrieval, forbiddenHits, outcomes, optionalBytes } = r.aggregate.all;
  return { pass, cases, metrics, noRelevantMisRetrieval, forbiddenHits, relevantOutcomes: outcomes, optionalBytes };
};
const view = (variant: Variant, id: string) => {
  const r = row(variant, id);
  return {
    status: r.status,
    ranked: r.ranked.map((e) => `${e.id}=${e.score} ${Object.entries(e.terms).map(([f, t]) => `${f}:${t.join(",")}`).join(" ")}`),
    afterBudget: r.included,
    outcomes: r.outcomes,
    metrics: r.metrics,
    optionalBytes: `${r.optionalBytes}/${r.optionalLimit}`,
    excerptDelivery: delivery(variant, id),
  };
};

/** The calling agent's simulated second query, listed apart from every first-query number. */
function followUps() {
  return RELEVANCE_CASES.filter((c) => c.followUp).map((c) => {
    const { scratch, cwd } = materialize(c);
    try {
      const first = resolve({ cwd, query: c.query, explain: true });
      const hint = first.excluded!.find((e) => e.origin?.kind === "memory")!;
      const hits = search({ cwd, query: c.followUp! }).matches;
      const read = hits.map((h) => get({ cwd, handle: h.handle }));
      return {
        case: c.id,
        firstQuery: { found: row("combined", c.id).ranked.length, source: `${hint.origin!.scope}:${hint.origin!.root}`, reason: hint.reason },
        followUpQuery: c.followUp,
        followUpFound: hits.map((h) => h.file),
        readable: read.every((r) => r.found),
      };
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
}

describe("#352 on the fixed #359 cases", () => {
  it("keeps the #359 cases, K, weights, sources and budgets", () => {
    for (const name of NAMES) {
      const { meta } = reports[name].fixed;
      expect(meta, name).toEqual({ ...normalize(BASELINE).meta, fixtureVersion: CTX_EVAL_FIXTURE_VERSION });
    }
    // The committed baseline is the scorer before #352, so `original` must reproduce it exactly.
    expect(compareReports(BASELINE, reports.original.fixed)).toEqual({ blocking: [], diffs: [], regressions: [], fixed: [] });
    expect(K).toBe(5);
    expect(MEMORY_RETRIEVAL_DEFAULTS).not.toHaveProperty("rules");
  });

  it("changes one variable per step", () => {
    for (const name of ["aliases", "minRelevance", "excerpt1024"] as const) {
      const changed = Object.entries(VARIANTS[name]).filter(([k, v]) => VARIANTS.original[k as keyof typeof VARIANTS.original] !== v);
      expect(changed, name).toHaveLength(1);
    }
    const added = Object.entries(MEMORY_RETRIEVAL_RULES).filter(([k, v]) => VARIANTS.withoutNames[k as keyof typeof VARIANTS.withoutNames] !== v);
    expect(added).toEqual([["distinctNames", true]]);
  });

  it("changes nothing on the fixed cases by adding the proper-name exception", () => {
    for (const c of CTX_EVAL_CASES) expect(view("combined", c.id), c.id).toEqual(view("withoutNames", c.id));
  });

  it("finds the synonym in the top five, through the alias alone", () => {
    const target = "project:memory/auth-flow.md";
    expect(NAMES.filter((v) => row(v, "synonym-miss").ranked.some((e) => e.id === target))).toEqual(["aliases", "withoutNames", "combined"]);
    expect(row("original", "synonym-miss").outcomes[target]).toBe("not_matched");
  });

  it("returns nothing for no-relevant-memory, through the minimum alone", () => {
    expect(NAMES.filter((v) => row(v, "no-relevant-memory").ranked.length === 0)).toEqual(["minRelevance", "withoutNames", "combined"]);
  });

  it("labels a miss and a budget exclusion differently", () => {
    expect(Object.values(row("combined", "optional-budget-exclusion").outcomes)).toContain("budget_excluded");
    expect(row("combined", "body-only-one-word-lowercase").outcomes["project:memory/misc.md"]).toBe("low_confidence");
    expect(row("combined", "semantic-gap").outcomes["project:memory/latency.md"]).toBe("not_matched");
    // Dropped by #352's own rules: low_confidence. Dropped by the #346 rule in every variant: not_matched.
    const deposit = "project:memory/deposit-refund.md";
    expect(NAMES.filter((v) => row(v, "generic-zh-en-deposit").outcomes[deposit] === "low_confidence")).toEqual(["minRelevance", "withoutNames", "combined"]);
    for (const v of NAMES) expect(row(v, "generic-zh-deposit-1").outcomes[deposit], v).toBe("not_matched");
    // The label never appears where the minimum is off, nor on anything that was ranked.
    for (const v of NAMES) {
      for (const r of [...reports[v].fixed.cases, ...reports[v].extra.cases]) {
        const low = Object.entries(r.outcomes).filter(([, o]) => o === "low_confidence").map(([id]) => id);
        if (VARIANTS[v]?.minRelevance === false) expect(low, `${v} ${r.id}`).toEqual([]);
        expect(low.filter((id) => r.ranked.some((e) => e.id === id)), `${v} ${r.id}`).toEqual([]);
      }
    }
  });

  it("lowers no recall, before or after the budget, on any single case", () => {
    for (const name of NAMES) {
      for (const before of reports.original.fixed.cases) {
        const after = row(name, before.id);
        for (const metric of ["recallAt5", "postBudgetRecall"] as const) {
          if (before.metrics[metric] === "n/a") expect(after.metrics[metric]).toBe("n/a");
          else expect(after.metrics[metric], `${name} ${before.id} ${metric}`).toBeGreaterThanOrEqual(before.metrics[metric]);
        }
      }
      expect(compareReports(reports.original.fixed, reports[name].fixed).blocking, name).toEqual([]);
      expect(compareReports(BASELINE, reports[name].fixed).blocking, name).toEqual([]);
    }
  });

  it("keeps the Chinese, identifier, budget and conflict cases as they were", () => {
    for (const id of ["zh-en-terms", "camelcase-identifier", "stopword-346-retry-control", "optional-budget-exclusion", "same-name-cross-source", "same-name-cross-scope", "conflict-both-sides"]) {
      expect(view("combined", id), id).toEqual(view("original", id));
    }
    expect(row("combined", "conflict-both-sides").included).toEqual(expect.arrayContaining(["project:memory/osprey-timeout-a.md", "project:memory/osprey-timeout-b.md"]));
  });

  it("returns nothing unauthorized or stale in any variant", () => {
    for (const name of NAMES) {
      for (const set of ["fixed", "extra"] as const) {
        expect(reports[name][set].aggregate.all.forbiddenHits, `${name} ${set}`).toMatchObject({ unauthorized: 0, stale: 0 });
      }
    }
  });

  it("drops the deposit note and keeps the tagged reward note (AC9)", () => {
    expect(row("combined", "generic-zh-deposit-1").ranked).toEqual([]);
    expect(row("combined", "generic-zh-deposit-2").ranked).toEqual([]);
    expect(row("combined", "generic-zh-reward-positive").ranked.map((e) => e.id)).toEqual(["project:memory/driver-reward.md"]);
  });
});

describe("#352 on the extra cases", () => {
  it("improves the alias and generic-word cases, and loses exactly one case", () => {
    const [before, after] = [passing("original", "extra"), passing("combined", "extra")];
    expect(after.filter((id) => !before.includes(id))).toEqual([
      "alias-zh-login", "rare-name-large-corpus", "common-name-large-corpus", "sentence-start-word", "generic-zh-en-deposit",
    ]);
    expect(before.filter((id) => !after.includes(id))).toEqual(["body-only-one-word-lowercase"]);
  });

  it("finds a rare proper name on the first query and brings in nothing else", () => {
    const [before, after] = [passing("withoutNames", "extra"), passing("combined", "extra")];
    expect(after.filter((id) => !before.includes(id))).toEqual(["body-only-one-word", "rare-name-large-corpus"]);
    expect(before.filter((id) => !after.includes(id))).toEqual([]);
    for (const id of ["body-only-one-word", "rare-name-large-corpus"]) {
      expect(view("combined", id).ranked, id).toEqual(["project:memory/misc.md=1 content:falcon"]);
    }
  });

  it("shows why the excerpt stays at 2 KiB: 1 KiB fits both sides of a conflict but cuts off later evidence", () => {
    expect(delivery("original", "excerpt-conflict-budget").evidenceVisible).toHaveLength(1);
    expect(delivery("excerpt1024", "excerpt-conflict-budget").evidenceVisible).toHaveLength(2);
    expect(delivery("original", "excerpt-late-evidence").evidenceVisible).toHaveLength(1);
    expect(delivery("excerpt1024", "excerpt-late-evidence").evidenceVisible).toHaveLength(0);
    // Handles are not affected: the standalone brief offers both sides of the conflict at either length.
    for (const v of ["original", "excerpt1024", "combined"] as const) expect(row(v, "excerpt-conflict-budget").metrics.postBudgetRecall, v).toBe(1);
  });

  it("tells the agent where and why nothing was found, and a second query finds the note (AC5)", () => {
    const rows = followUps();
    expect(rows.map((r) => r.case)).toEqual(["body-only-one-word-lowercase", "semantic-gap"]);
    for (const r of rows) {
      expect(r.firstQuery, r.case).toEqual({ found: 0, source: "project:memory", reason: "no_match" });
      expect(r.followUpFound, r.case).toHaveLength(1);
      expect(r.readable, r.case).toBe(true);
    }
  });
});

it("matches the committed per-case comparison", async () => {
  const cases = (set: "fixed" | "extra", list: readonly EvalCase[]) => list.map((c) => {
    const original = view("original", c.id);
    return {
      id: c.id,
      query: c.query,
      relevant: row("original", c.id).answers.relevant,
      ...(set === "fixed" ? { baseline359: BASELINE.cases.find((r) => r.id === c.id)!.ranked.map((e) => `${e.id}=${e.score}`) } : {}),
      original,
      ...Object.fromEntries(NAMES.slice(1).map((v) => {
        const now = view(v, c.id);
        return [v, JSON.stringify(now) === JSON.stringify(original) ? "same as original" : now];
      })),
    };
  });
  const out = {
    meta: { ...reports.original.fixed.meta, baseline359Commit: BASELINE.meta.commit, variants: { ...VARIANTS, combined: "shipped defaults" } },
    summary: Object.fromEntries(NAMES.map((v) => [v, { fixed: summary(reports[v].fixed), extra: summary(reports[v].extra) }])),
    fixedCases: cases("fixed", CTX_EVAL_CASES),
    extraCases: cases("extra", RELEVANCE_CASES),
    followUps: { note: "Simulated second queries, written by hand. Not part of any first-query number above.", rows: followUps() },
  };
  await expect(`${JSON.stringify(out, null, 2)}\n`).toMatchFileSnapshot("./ctx-eval/__baseline__/352-relevance.json");
});
