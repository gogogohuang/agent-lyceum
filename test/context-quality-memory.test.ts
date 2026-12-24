import { describe, expect, it } from "vitest";
import { MEMORY_CASES, MEMORY_FIXTURE_VERSION } from "./context-quality/memory-fixtures.js";
import { buildMemoryReport, evaluateMemoryCase } from "./context-quality/memory-harness.js";
import { MEMORY_RETRIEVAL_DEFAULTS } from "../src/memory-retrieval.js";

const settings = { topK: MEMORY_RETRIEVAL_DEFAULTS.topK, weights: { ...MEMORY_RETRIEVAL_DEFAULTS.weights } };
const byId = (id: string) => MEMORY_CASES.find((c) => c.id === id)!;

describe("context quality: memory retrieval + selector", () => {
  it("has at least 7 uniquely named cases", () => {
    expect(MEMORY_CASES.length).toBeGreaterThanOrEqual(7);
    expect(new Set(MEMORY_CASES.map((c) => c.id)).size).toBe(MEMORY_CASES.length);
  });

  it("keeps every required id included and excludes forbidden ids", () => {
    for (const c of MEMORY_CASES) {
      const r = evaluateMemoryCase(c, settings);
      for (const id of c.required) expect(r.included, `${c.id}: required ${id}`).toContain(id);
      expect(r.violations, `${c.id}: violations`).toEqual([]);
    }
  });

  it("does not admit the hand-labelled shared-project memory to the lead", () => {
    const c = byId("general-relevant");
    const id = "shared-project:cache-eviction-shared.md";
    expect(c.forbidden).toContain(id);
    const r = evaluateMemoryCase(c, settings);
    expect(r.perId[id]).toBe("not_admitted");
    expect(r.ranked).not.toContain(id);
    expect(r.included).not.toContain(id);
  });

  it("excludes the superseded memory from both ranking and selection", () => {
    const c = byId("superseded-memory");
    const r = evaluateMemoryCase(c, settings);
    for (const id of c.forbidden) {
      expect(r.ranked).not.toContain(id);
      expect(r.included).not.toContain(id);
    }
    expect(c.forbidden.length).toBeGreaterThan(0);
  });

  it("separates retrieval misses from selector budget exclusion", () => {
    // login/authentication is a built-in alias since #352; a synonym outside that list still misses.
    expect(evaluateMemoryCase(byId("synonym-miss"), settings).perId["project:auth-flow.md"]).toBe("included");
    const miss = evaluateMemoryCase({ ...byId("synonym-miss"), query: "Fix the credential prompt" }, settings);
    expect(miss.perId["project:auth-flow.md"]).toBe("not_ranked");
    const budget = evaluateMemoryCase(byId("optional-budget-exclusion"), settings);
    expect(Object.values(budget.perId)).toContain("selector_budget");
    expect(budget.excluded.length).toBeGreaterThan(0);
  });

  it("keeps an oversized required item and does not charge it to the optional budget", () => {
    const c = byId("required-over-budget");
    const r = evaluateMemoryCase(c, settings);
    expect(r.requiredBytes).toBeGreaterThan(c.budget!);
    expect(r.included).toContain("task:big");
    expect(r.optionalBytes).toBeLessThanOrEqual(c.budget!);
  });

  it("discloses cross-scope conflicts with scopes and does not resolve them", () => {
    const report = buildMemoryReport(MEMORY_CASES, settings);
    const row = report.cases.find((x) => x.id === "cross-scope-conflict")!;
    expect(row.conflicts).toEqual([
      [
        { id: "global:retry-policy.md", scope: "global" },
        { id: "project:retry-policy.md", scope: "project" },
      ],
    ]);
  });

  it("reports a misretrieval rate of 1 for the checked-in cases", () => {
    const report = buildMemoryReport(MEMORY_CASES, settings);
    expect(report.aggregate.noRelevantMisRetrieval).toHaveProperty("rate", 1);
  });

  it("reports an n/a misretrieval rate when every case has relevant memories", () => {
    const report = buildMemoryReport([byId("general-relevant")], settings);
    expect(report.aggregate.noRelevantMisRetrieval).toHaveProperty("rate", "n/a");
  });

  it("reports a misretrieval rate of 0 when an eligible case retrieves nothing", () => {
    const report = buildMemoryReport([{ ...byId("no-relevant-memory"), memories: [] }], settings);
    expect(report.aggregate.noRelevantMisRetrieval).toHaveProperty("rate", 0);
  });

  it("divides affected cases by all eligible cases", () => {
    const noRelevant = byId("no-relevant-memory");
    const empty = { ...noRelevant, id: "no-relevant-empty", memories: [] };
    const report = buildMemoryReport([noRelevant, empty, byId("general-relevant")], settings);
    expect(report.aggregate.noRelevantMisRetrieval).toHaveProperty("rate", 0.5);
  });

  it("is deterministic across two evaluations", () => {
    expect(buildMemoryReport(MEMORY_CASES, settings)).toEqual(buildMemoryReport(MEMORY_CASES, settings));
  });

  it("matches the committed baseline", async () => {
    const report = buildMemoryReport(MEMORY_CASES, settings);
    expect(report.fixtureVersion).toBe(MEMORY_FIXTURE_VERSION);
    await expect(`${JSON.stringify(report, null, 2)}\n`).toMatchFileSnapshot("./context-quality/__baseline__/memory.json");
  });
});
