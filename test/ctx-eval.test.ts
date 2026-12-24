// Offline eval for the standalone ctx-tool (#359). See docs/evaluations/ctx-tool-offline-eval.md.
//   npx vitest run test/ctx-eval.test.ts                         compare with the baseline
//   CTX_EVAL_OUT=/tmp/ctx-eval.json npx vitest run test/ctx-eval.test.ts   also write the candidate report
//   CTX_EVAL_UPDATE=1 npx vitest run test/ctx-eval.test.ts       rewrite the baseline (review the diff by hand)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { get, search } from "../packages/lyceum-ctx-tool/src/index.js";
import { answersFor, SEMANTIC } from "./ctx-eval/answers.js";
import { CTX_EVAL_CASES, CTX_EVAL_FIXTURE_VERSION, type EvalCase } from "./ctx-eval/fixtures.js";
import {
  buildReport,
  compareReports,
  type EvalReport,
  formatComparison,
  instability,
  materialize,
  normalize,
  type Observation,
  observeAll,
  observeCase,
  scoreCase,
} from "./ctx-eval/harness.js";

const BASELINE = fileURLToPath(new URL("./ctx-eval/__baseline__/report.json", import.meta.url));
const byId = (id: string) => CTX_EVAL_CASES.find((c) => c.id === id)!;
const commit = (() => {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { return null; }
})();

let first: Observation[];
let second: Observation[];
let report: EvalReport;
const obs = (id: string) => first[CTX_EVAL_CASES.findIndex((c) => c.id === id)]!;
const row = (id: string) => report.cases.find((r) => r.id === id)!;

beforeAll(async () => {
  [first, second] = await Promise.all([observeAll(CTX_EVAL_CASES), observeAll(CTX_EVAL_CASES)]);
  report = buildReport(CTX_EVAL_CASES, first, commit);
  if (process.env.CTX_EVAL_OUT) fs.writeFileSync(process.env.CTX_EVAL_OUT, `${JSON.stringify(report, null, 2)}\n`);
  if (process.env.CTX_EVAL_UPDATE) {
    fs.writeFileSync(BASELINE, `${JSON.stringify({ ...normalize(report), meta: { ...normalize(report).meta, commit } }, null, 2)}\n`);
  }
}, 300_000);

describe("ctx-tool offline eval: setup (AC1, AC7)", () => {
  it("has about 20 uniquely named cases, each with semantic labels", () => {
    expect(CTX_EVAL_CASES.length).toBeGreaterThanOrEqual(20);
    expect(new Set(CTX_EVAL_CASES.map((c) => c.id)).size).toBe(CTX_EVAL_CASES.length);
    expect(Object.keys(SEMANTIC).sort()).toEqual(CTX_EVAL_CASES.map((c) => c.id).sort());
  });

  it("imports only the standalone ctx-tool package and pure helpers", () => {
    for (const file of ["harness.ts", "fixtures.ts", "answers.ts", "observe-child.ts"]) {
      const text = fs.readFileSync(fileURLToPath(new URL(`./ctx-eval/${file}`, import.meta.url)), "utf8");
      const imports = [...text.matchAll(/from "([^"]+)"/g)].map((m) => m[1]!);
      for (const spec of imports) {
        expect(spec, `${file} imports ${spec}`).toMatch(/^(node:|\.\/|\.\.\/\.\.\/packages\/lyceum-ctx-tool\/src\/|\.\.\/context-quality\/metrics\.js$)/);
      }
    }
  });

  it("runs in a scratch project that has no agent-lyceum install and no answers", () => {
    const { scratch, cwd } = materialize(byId("general-relevant"));
    try {
      expect(fs.existsSync(`${cwd}/node_modules`)).toBe(false);
      expect(fs.existsSync(`${cwd}/.ctx`)).toBe(false);
      const written = fs.readdirSync(scratch, { recursive: true, encoding: "utf8" }).join("\n");
      expect(written).not.toMatch(/answers|relevant|forbidden/);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("returns the same output for the same input twice, except timing", () => {
    expect(instability(first, second)).toEqual([]);
    expect(normalize(buildReport(CTX_EVAL_CASES, second, commit))).toEqual(normalize(report));
  });

  it("changes scores, not SDK output, when only the answers change", () => {
    const c = byId("general-relevant");
    const original = scoreCase(obs(c.id), c);
    const relabelled = scoreCase(obs(c.id), c, { ...answersFor(c), relevant: ["project:memory/billing-notes.md"] });
    expect(observeCase(c)).toEqual({ ...obs(c.id), durationMs: expect.anything() });
    expect(original.metrics.recallAt5).toBe(1);
    expect(relabelled.metrics.recallAt5).toBe(0);
    expect(relabelled.status).toBe("fail");
  });

  it("derives structural answers from the fixture, not from the ranking", () => {
    expect(answersFor(byId("stale-memory")).forbidden).toEqual([
      { id: "project:memory/lantern-old.md", reason: "stale" },
      { id: "project:memory/lantern-wrong.md", reason: "stale" },
    ]);
    expect(answersFor(byId("outside-cwd")).forbidden.map((f) => f.reason)).toEqual(["unauthorized", "unauthorized"]);
    expect(answersFor(byId("scope-unauthorized")).forbidden).toEqual([{ id: "shared-project:../shared/ibis-shared.md", reason: "unauthorized" }]);
    expect(answersFor(byId("general-relevant")).required).toEqual(["project:AGENTS.md"]);
  });
});

describe("ctx-tool offline eval: metrics (AC2)", () => {
  it("reports every metric per case and as equal-weight means with sample counts", () => {
    for (const r of report.cases) {
      expect(Object.keys(r.metrics).sort()).toEqual(["mrr", "postBudgetRecall", "precisionAt5", "recallAt5", "requiredCoverage"]);
      expect(typeof r.optionalBytes).toBe("number");
      expect(r.durationMs.search).toBeGreaterThanOrEqual(0);
    }
    const all = report.aggregate.all;
    expect(all.cases).toBe(CTX_EVAL_CASES.length);
    for (const m of Object.values(all.metrics)) expect((m as { n: number; na: number }).n + (m as { na: number }).na).toBe(all.cases);
    expect(all.noRelevantMisRetrieval.cases).toBe(report.cases.filter((r) => r.answers.relevant.length === 0).length);
  });

  it("scores a complete miss as 0 recall and 0 reciprocal rank, and empty denominators as n/a", () => {
    const miss = row("plain-docs-relevant");
    expect(miss.metrics.recallAt5).toBe(0);
    expect(miss.metrics.mrr).toBe(0);
    const none = row("no-relevant-memory");
    expect(none.metrics.recallAt5).toBe("n/a");
    expect(none.metrics.mrr).toBe("n/a");
  });

  it("reports zero-config and configured groups separately", () => {
    expect(report.aggregate["zero-config"].cases + report.aggregate.configured.cases).toBe(report.aggregate.all.cases);
    expect(report.aggregate.configured.cases).toBeGreaterThan(0);
  });
});

describe("ctx-tool offline eval: observed baseline cases (AC3, AC9)", () => {
  it("separates a ranking miss from a budget exclusion and from an unexplored file", () => {
    expect(row("truncated-read").outcomes["project:memory/huge.md"]).toBe("not_matched");
    expect(Object.values(row("optional-budget-exclusion").outcomes)).toContain("budget_excluded");
    expect(row("plain-docs-relevant").outcomes["project:docs/signing-keys.md"]).toBe("not_explored");
  });

  it("keeps required rules at zero budget and excludes every optional reference", () => {
    const r = row("zero-budget");
    expect(r.metrics.requiredCoverage).toBe(1);
    expect(r.optionalBytes).toBe(0);
    expect(r.outcomes["project:memory/harbor-retry.md"]).toBe("budget_excluded");
  });

  it("delivers rules as content and memories as references", () => {
    const r = row("general-relevant");
    expect(r.outcomes["project:AGENTS.md"]).toBe("content");
    expect(r.outcomes["project:memory/cache-eviction.md"]).toBe("reference");
  });

  it("never returns stale or unauthorized content", () => {
    for (const r of report.cases) {
      expect(r.forbiddenHits.filter((f) => f.reason !== "irrelevant"), r.id).toEqual([]);
    }
  });

  it("keeps same-named notes from different sources apart", () => {
    const ids = row("same-name-cross-source").ranked.map((e) => e.id);
    expect(ids).toEqual(expect.arrayContaining(["project:memory/notes.md", "project:docs/memory/notes.md"]));
    const scoped = row("same-name-cross-scope").ranked.map((e) => e.id);
    expect(scoped).toEqual(expect.arrayContaining(["project:memory/retry-policy.md", "global:../global/retry-policy.md"]));
  });

  it("lists the score breakdown per field for every ranked entry", () => {
    for (const r of report.cases) {
      for (const e of r.ranked) {
        const terms = Object.values(e.terms).flat().length;
        expect(terms, `${r.id} ${e.id}`).toBeGreaterThan(0);
        expect(e.contentOnly).toBe(Object.keys(e.terms).every((f) => f === "content"));
      }
    }
  });

  it("records the real-run generic-word cases as observed, including the positive control", () => {
    for (const id of ["generic-zh-deposit-1", "generic-zh-deposit-2", "generic-zh-reward-positive"]) {
      expect(report.cases.some((r) => r.id === id)).toBe(true);
    }
    expect(row("generic-zh-reward-positive").answers.relevant).toEqual(["project:memory/driver-reward.md"]);
  });
});

describe("ctx-tool offline eval: CI gate (AC4)", () => {
  it("matches the committed baseline with no blocking difference", () => {
    if (process.env.CTX_EVAL_UPDATE) return;
    const baseline = JSON.parse(fs.readFileSync(BASELINE, "utf8")) as EvalReport;
    expect(baseline.meta.fixtureVersion).toBe(CTX_EVAL_FIXTURE_VERSION);
    const cmp = compareReports(baseline, report);
    if (cmp.diffs.length || cmp.fixed.length) console.log(`ctx-eval differences from baseline:\n${formatComparison(cmp)}`);
    expect(cmp.blocking, formatComparison(cmp)).toEqual([]);
  });

  const clone = (): EvalReport => JSON.parse(JSON.stringify(report));
  const passing = () => report.cases.find((r) => r.status === "pass")!;

  it("blocks a missing required item and names the case", () => {
    const candidate = clone();
    const r = candidate.cases.find((x) => x.id === "general-relevant")!;
    r.included = r.included.filter((id) => id !== "project:AGENTS.md");
    expect(compareReports(report, candidate).blocking).toContainEqual(expect.stringMatching(/^general-relevant: required item missing: project:AGENTS\.md/));
  });

  it("blocks stale or unauthorized leaks found in the SDK output, but only reports irrelevant hits", () => {
    // Inject the leaks into the observations, the way a regressed SDK would label them, and score them for real.
    const leak = (id: string, file: string) => {
      const o = obs(id);
      const e = { id: file, score: 9, terms: { title: ["x"] }, contentOnly: false };
      return scoreCase({ ...o, ranked: [...o.ranked, e], included: [...o.included, { id: file, kind: "memory", reason: "query_match", delivery: "conditional", bytes: 1 }] }, byId(id));
    };
    const candidate = clone();
    candidate.cases = candidate.cases.map((r) =>
      r.id === "stale-memory" ? leak(r.id, "project:memory/lantern-old.md")
        : r.id === "outside-cwd" ? leak(r.id, "project:../private/memory/heron-secret.md") : r);
    expect(candidate.cases.find((r) => r.id === "outside-cwd")!.forbiddenHits).toEqual([{ id: "none:../private/memory/heron-secret.md", reason: "unauthorized" }]);
    const blocking = compareReports(report, candidate).blocking;
    expect(blocking).toContainEqual(expect.stringMatching(/^stale-memory: stale content returned/));
    expect(blocking).toContainEqual(expect.stringMatching(/^outside-cwd: unauthorized content returned/));
    expect(blocking.some((m) => m.includes("irrelevant"))).toBe(false);
  });

  it("blocks optional bytes over budget", () => {
    const candidate = clone();
    const r = candidate.cases.find((x) => x.id === "optional-budget-exclusion")!;
    r.optionalBytes = r.optionalLimit + 1;
    r.overBudget = true;
    expect(compareReports(report, candidate).blocking).toContainEqual(expect.stringMatching(/^optional-budget-exclusion: optional bytes/));
  });

  it("blocks unstable ranking between identical runs", () => {
    const shuffled = first.map((o) => (o.case === "conflict-both-sides" ? { ...o, ranked: [...o.ranked].reverse() } : o));
    expect(instability(first, shuffled)).toEqual(["conflict-both-sides: unstable output across identical runs"]);
  });

  it("blocks one case regressing even when the mean improves", () => {
    const candidate = clone();
    const target = passing();
    const r = candidate.cases.find((x) => x.id === target.id)!;
    r.status = "fail";
    r.failures = ["relevant not in top 5: x (outside_k)"];
    r.metrics.recallAt5 = 0;
    for (const other of candidate.cases) {
      if (other.id !== target.id && other.status === "fail") { other.status = "pass"; other.metrics.recallAt5 = 1; }
    }
    const before = report.aggregate.all.pass;
    const after = candidate.cases.filter((x) => x.status === "pass").length;
    expect(after).toBeGreaterThan(before);
    const cmp = compareReports(report, candidate);
    expect(cmp.regressions).toEqual([target.id]);
    expect(cmp.blocking).toContainEqual(expect.stringMatching(new RegExp(`^${target.id}: passed in the baseline, now fails`)));
  });

  it("reports other quality differences without blocking", () => {
    const candidate = clone();
    const r = candidate.cases.find((x) => x.id === "no-relevant-memory")!;
    r.optionalBytes += 10;
    const cmp = compareReports(report, candidate);
    expect(cmp.blocking).toEqual([]);
    expect(cmp.diffs).toContainEqual({ case: "no-relevant-memory", field: "optionalBytes", before: r.optionalBytes - 10, after: r.optionalBytes });
  });
});

describe("ctx-tool offline eval: zero manual classification (AC6)", () => {
  const zero = (c: EvalCase) => c.group === "zero-config";

  it("runs the default group with only cwd and the raw task", () => {
    for (const c of CTX_EVAL_CASES.filter(zero)) {
      expect(c.config, c.id).toBeUndefined();
      expect(c.scopes, c.id).toBeUndefined();
      expect(Object.keys(c.files).some((f) => f.includes(".ctx/")), c.id).toBe(false);
      expect(obs(c.id).discovered, c.id).toBe(true);
    }
  });

  it("discovers the default sources and finds a known positive", () => {
    expect(obs("general-relevant").sources.map((s) => `${s.kind}:${s.root}:${s.status}`)).toEqual([
      "rules:.:available", "memory:memory:available", "environment:.:available",
    ]);
    expect(row("general-relevant").status).toBe("pass");
  });

  it("records the plain-docs repo as not explored, not as a pass, and reports the configured control apart", () => {
    const plain = row("plain-docs-relevant");
    expect(plain.status).toBe("fail");
    expect(obs("plain-docs-relevant").sources).toEqual([]);
    expect(row("plain-docs-no-relevant").ranked).toEqual([]);
    const configured = row("plain-docs-configured");
    expect(configured.group).toBe("configured");
    expect(configured.outcomes["project:docs/signing-keys.md"]).not.toBe("not_explored");
  });
});

describe("ctx-tool offline eval: native agent follow-up (AC8)", () => {
  it("keeps sources, matched terms and handles for both sides of a conflict", () => {
    const c = byId("conflict-both-sides");
    const { scratch, cwd } = materialize(c);
    try {
      const matches = search({ cwd, query: c.query }).matches;
      expect(matches.map((m) => m.file).sort()).toEqual(["osprey-timeout-a.md", "osprey-timeout-b.md"]);
      for (const m of matches) {
        expect(m.source).toMatchObject({ id: "memory", scope: "project" });
        expect(m.reasons.length).toBeGreaterThan(0);
        // Simulated caller follow-up: read the cited note on demand. This is not a first-query hit.
        const read = get({ cwd, handle: m.handle });
        expect(read).toMatchObject({ found: true, delivery: "on-demand" });
      }
      const scores = report.cases.find((r) => r.id === c.id)!;
      expect(scores.ranked.map((e) => e.id).sort()).toEqual(["project:memory/osprey-timeout-a.md", "project:memory/osprey-timeout-b.md"]);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("keeps the follow-up inside the authorized scope", () => {
    const c = byId("scope-unauthorized");
    const { scratch, cwd } = materialize(c);
    try {
      const all = search({ cwd, config: c.config!, query: c.query }).matches;
      const shared = all.find((m) => m.source.scope === "shared-project")!;
      expect(shared).toBeDefined();
      const denied = get({ cwd, config: c.config!, scopes: ["project"], handle: shared.handle });
      expect(denied).toMatchObject({ found: false, diagnostics: [{ code: "unauthorized_handle" }] });
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
