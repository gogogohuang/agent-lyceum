import { it, expect } from "vitest";
import { predictSkills, assessSkills, dailySkills } from "../src/skill-assessment.js";
import { contextCall } from "../src/context-calls.js";
const catalogue = [
  { name: "sql-a", summary: "SQL" },
  { name: "sql-b", summary: "SQL" },
  { name: "layout", summary: "改版" },
];
const before = predictSkills("developer", "改善登入頁效能", catalogue);
const after = predictSkills("developer", "追蹤確認慢查詢", catalogue);
function example(call: string, plan: typeof before, skill: string, opaque = false) {
  const row = contextCall({
    call,
    round: 1,
    agent: "developer",
    attempt: 1,
    phase: "during",
    runtime: "codex",
    model: null,
    sources: skill
      ? [
          {
            id: "skill:" + skill,
            kind: "skill",
            scope: "project",
            version: "e".repeat(64),
            selected: true,
            text: "body",
            required: false,
          },
        ]
      : [],
    request: { system: "", user: "body" },
    started: true,
    lookups: { events: [], coverage: opaque ? "opaque" : "reported", gaps: [] },
  });
  row.skill_expectation = plan;
  row.skill_assessment = assessSkills(row, plan);
  return row;
}
it("keeps expectations fixed under omission, substitution and early injection", () => {
  const original = JSON.stringify(before);
  const early = example("1", before, "sql-a");
  const rows = [
    early,
    early,
    example("2", before, ""),
    example("3", after, ""),
    example("4", after, "sql-b"),
    example("5", after, "", true),
  ];
  const r = dailySkills([{ id: "r", rows, unreadable: 0 }]);
  expect(JSON.stringify(before)).toBe(original);
  expect(r.cases).toHaveLength(5);
  expect(r.wrong_load).toEqual({ errors: 1, denominator: 4, rate: 0.25 });
  expect(r.missed).toEqual({ errors: 1, denominator: 2, rate: 0.5 });
  expect(r.unknown).toBeGreaterThan(0);
});
it("never treats unseen cases as an error-free population", () => {
  const r = dailySkills([{ id: "r", rows: [], unreadable: 0 }]);
  expect(r.wrong_load.rate).toBeNull();
  expect(r.missed.rate).toBeNull();
  expect(r.unknown).toBe(1);
});

it.each(["改善登入頁效能，沒有慢查詢", "Improve login performance, no slow queries"])("does not penalize deferral with negative evidence: %s", evidence => {
  const plan = predictSkills("developer", evidence, catalogue);
  expect(plan.groups.find(g => g.ids.includes("skill:sql-a"))?.mode).toBe("deferred");
  expect(dailySkills([{id:"r",rows:[example("1",plan,"")],unreadable:0}]).missed.denominator).toBe(0);
});

const modeOf = (plan: typeof before, skill: string) => plan.groups.find(g => g.ids.includes("skill:" + skill))?.mode;
const report = (plan: typeof before, skill: string) => dailySkills([{id:"r",rows:[example("1",plan,skill)],unreadable:0}]);

it.each([
  "改善登入頁效能，追蹤後沒有發現慢查詢",
  "Improve login performance; the trace completed without slow queries",
])("defers SQL when slow queries are ruled out: %s", evidence => {
  const plan = predictSkills("developer", evidence, catalogue);
  expect(modeOf(plan, "sql-a")).toBe("deferred");
  expect(report(plan, "").missed).toEqual({errors:0,denominator:0,rate:null});
  expect(report(plan, "sql-a").wrong_load).toEqual({errors:1,denominator:2,rate:0.5});
});

it("still requires SQL when a later clause reports slow queries", () => {
  const plan = predictSkills("developer", "改善登入頁效能，沒有快取命中，但追蹤發現慢查詢", catalogue);
  expect(modeOf(plan, "sql-a")).toBe("required");
  expect(report(plan, "").missed).toEqual({errors:1,denominator:1,rate:1});
});

it.each([
  "改善登入頁效能，不要改版",
  "Improve login performance; do not redesign the page",
])("forbids redesign skills when redesign is prohibited: %s", evidence => {
  const plan = predictSkills("developer", evidence, catalogue);
  expect(modeOf(plan, "layout")).toBe("forbidden");
  expect(report(plan, "layout").wrong_load).toEqual({errors:1,denominator:2,rate:0.5});
});

it.each([
  "改善登入頁效能，並改版頁面",
  "Improve login performance and redesign the page",
  "改善登入頁效能，不要改版首頁，但要重新設計登入頁",
  "改善登入頁效能，評估要不要改版",
  "改善登入頁效能，不得不改版",
])("allows redesign skills when redesign is not ruled out: %s", evidence => {
  const plan = predictSkills("developer", evidence, catalogue);
  expect(modeOf(plan, "layout")).toBe("optional");
  expect(report(plan, "layout").wrong_load).toEqual({errors:0,denominator:1,rate:0});
});

it("recognizes a database latency diagnosis independent of selection", () => {
  const plan = predictSkills("developer", "Diagnose database query latency", catalogue);
  expect(plan.groups.find(g => g.ids.includes("skill:sql-a"))?.mode).toBe("required");
  const report = dailySkills([{id:"r",rows:[example("1",plan,"sql-a"),example("2",plan,"")],unreadable:0}]);
  expect(report.missed).toEqual({errors:1,denominator:2,rate:0.5});
  expect(report.wrong_load.errors).toBe(0);
});
