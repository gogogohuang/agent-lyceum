import { localSourceIdentity } from "../src/intent-expectation.js";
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
it("counts conflicting retries once as unknown and keeps agreed groups in either order", () => {
  const loaded = example("1", before, "sql-a");
  const omitted = example("1", before, "");
  omitted.attempt = 2;
  for (const rows of [[loaded, loaded, omitted], [omitted, loaded, loaded]]) {
    const r = dailySkills([{ id: "r", rows, unreadable: 0 }]);
    expect(r.cases).toHaveLength(1);
    expect(r.cases[0]!.findings.map(f => f.result)).toEqual(["allowed", "unknown"]);
    expect(r.wrong_load).toEqual({ errors: 0, denominator: 1, rate: 0 });
    expect(r.unknownReasons).toEqual({ "conflicting assessments": 1 });
    expect(r.unknown).toBe(1);
    expect(r.coverage).toBe(0.5);
  }
});

it("excludes unsupported loads but still counts an observed omission", () => {
  const required = example("1", after, "sql-a");
  const deferred = example("2", before, "sql-b");
  required.skill_assessment![0]!.evidence = [];
  deferred.skill_assessment![1]!.evidence = [];
  const rows = [required, deferred, example("3", after, "")];
  const r = dailySkills([{ id: "r", rows, unreadable: 0 }]);
  expect(r.unknownReasons).toEqual({ "missing load evidence": 2 });
  expect(r.missed).toEqual({ errors: 1, denominator: 1, rate: 1 });
  expect(r.wrong_load).toEqual({ errors: 0, denominator: 1, rate: 0 });
});

it("counts incompatible expectations for one call as a single gap", () => {
  const rows = [example("1", before, ""), example("1", after, "")];
  const r = dailySkills([{ id: "r", rows, unreadable: 0 }]);
  expect(r.unknownReasons).toEqual({ "conflicting expectations": 1 });
  expect(r.unknown).toBe(1);
  expect(r.coverage).toBe(0);
});

it("does not score orphan assessments or silently drop a missing group", () => {
  const orphan = example("1", after, "sql-a");
  Reflect.deleteProperty(orphan, "skill_expectation");
  const partial = example("2", after, "");
  partial.skill_assessment!.shift();
  const r = dailySkills([{ id: "r", rows: [orphan, partial], unreadable: 0 }]);
  expect(r.cases[0]!.findings).toEqual([]);
  expect(r.missed).toEqual({ errors: 0, denominator: 0, rate: null });
  expect(r.unknownReasons).toEqual({ "missing expectations": 1, "missing assessment": 1 });
  expect(r.unknown).toBe(2);
  expect(r.coverage).toBe(1 / 3);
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

const unverified = { name: "sql-b", summary: "SQL", eligibility: "unverified" } as const;

it("keeps an explicitly requested unverified skill unknown even when omitted", () => {
  const plan = predictSkills("developer", "", [unverified], ["sql-b"]);
  expect(plan.groups).toMatchObject([{ mode: "unknown", ids: ["skill:sql-b"] }]);
  const r = report(plan, "");
  expect(r.unknown).toBe(1);
  expect(r.missed.denominator).toBe(0);
});

it("does not count an unverified load as a premature SQL load", () => {
  const plan = predictSkills("developer", "Improve performance", [unverified]);
  expect(modeOf(plan, "sql-b")).toBe("unknown");
  const r = report(plan, "sql-b");
  expect(r.unknown).toBe(1);
  expect(r.wrong_load.denominator).toBe(0);
});

it("keeps an unverified equivalent out of the required SQL group", () => {
  const plan = predictSkills("developer", "Trace confirmed slow queries", [catalogue[0]!, unverified]);
  expect(plan.groups.filter(g => g.mode === "required").map(g => g.ids)).toEqual([["skill:sql-a"]]);
  expect(modeOf(plan, "sql-b")).toBe("unknown");
  expect(report(plan, "sql-b").missed).toEqual({ errors: 1, denominator: 1, rate: 1 });
});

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

// Hand-labelled from the sentence meaning, not from predictor, selector or delivery output.
it.each([
  ["Improve login performance; trace confirmed slow queries without authentication delays", "required"],
  ["Improve login performance; trace found a slow query and no authentication delays", "required"],
  ["改善登入頁效能，追蹤確認慢查詢且沒有驗證延遲", "required"],
  ["Improve login performance; trace completed without slow queries or authentication delays", "deferred"],
  ["Improve login performance; check whether the trace confirmed slow queries without authentication delays", "deferred"],
  ["改善登入頁效能，追蹤確認慢查詢並沒有發生", "deferred"],
  ["改善登入頁效能，尚未確認慢查詢且沒有驗證延遲", "deferred"],
])("scopes negation to what it negates: %s", (evidence, mode) => {
  const plan = predictSkills("developer", evidence, catalogue);
  expect(modeOf(plan, "sql-a")).toBe(mode);
  expect(report(plan, "").missed.errors).toBe(mode === "required" ? 1 : 0);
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

it("counts record and wake gaps without changing the coverage population", () => {
  const missing = example("1", before, "");
  Reflect.deleteProperty(missing, "skill_expectation");
  missing.skill_assessment = [];
  const empty = example("2", before, "");
  empty.skill_assessment = [];
  const r = dailySkills([
    { id: "empty", rows: [], unreadable: 2 },
    { id: "r", rows: [missing, missing, empty], unreadable: 0 },
  ]);
  expect(r.unknownReasons).toEqual({
    "unreadable record": 2,
    "missing records": 1,
    "missing expectations": 1,
    "no assessable candidates": 1,
  });
  expect(r.cases.map((c) => c.gap)).toEqual(["missing expectations", "no assessable candidates"]);
  expect(r.cases[1]!.expected).toEqual(before.groups);
  expect(r.unknown).toBe(5);
  expect(r.coverage).toBe(0);
  expect(r.missed.rate).toBeNull();
  expect(r.wrong_load.rate).toBeNull();
});

it("traces overlapping causes only for stored unknown findings, without mutating records", () => {
  const plan = predictSkills("developer", "", [
    { name: "a", summary: "" },
    { name: "b", summary: "other" },
  ], ["b"]);
  const row = example("1", plan, "b", true);
  row.incomplete = true;
  const records = [{ id: "r", rows: [row, row], unreadable: 0 }];
  const original = JSON.stringify(records);
  const r = dailySkills(records);
  expect(r.kind).toBe("automatic-estimate");
  expect(r.unknownReasons).toEqual({
    "missing description": 1,
    "incomplete call": 1,
    "lookup coverage not reported": 1,
  });
  expect(r.unknown).toBe(1);
  expect(r.coverage).toBe(0.5);
  expect(r.missed).toEqual({ errors: 0, denominator: 1, rate: 0 });
  expect(r.cases).toMatchObject([{
    run: "r", call: "1", request_sha256: row.request_sha256, incomplete: true, lookupCoverage: "opaque",
    sent: [{ id: "skill:b", scope: "project", version: "e".repeat(64), selected: true, sent: "full" }],
    findings: [
      { mode: "required", basis: "explicit", actual: "full", result: "satisfied" },
      { ids: ["skill:a"], result: "unknown", reasons: Object.keys(r.unknownReasons) },
    ],
  }]);
  expect(JSON.stringify(r)).not.toContain("body");
  expect(JSON.stringify(records)).toBe(original);
});

it("matches send and lookup evidence by skill and keeps unexplained historical unknowns", () => {
  const plan = predictSkills("developer", "", [], ["a", "b", "c"]);
  const row = example("1", plan, "a");
  Object.assign(row.sources[0]!, { sent: "unknown", text: "private body" });
  const source = { id: "skill:b", scope: "project", version: null, authorized: false, text: "private body" };
  Object.assign(row.runtime_lookups, {
    events: [{ sources: [{ ...source, returned: "unknown" }, { ...source, returned: "full" }] }],
  });
  row.skill_assessment = assessSkills(row, plan);
  row.skill_assessment[2]!.result = "unknown";
  const r = dailySkills([{ id: "r", rows: [row], unreadable: 0 }]);
  expect(r.cases[0]!.findings).toMatchObject([
    { reasons: ["unknown send status"] },
    { reasons: ["unknown lookup result", "missing version", "lookup authorization unconfirmed"] },
    { reasons: ["reason not recorded"] },
  ]);
  expect(r.cases[0]!.lookups).toMatchObject([
    { id: "skill:b", returned: "unknown" },
    { id: "skill:b", returned: "full", authorized: false, version: null },
  ]);
  expect(r.unknown).toBe(3);
  expect(r.missed.rate).toBeNull();
  expect(JSON.stringify(r)).not.toContain("private body");
});

it("counts missing request hashes per unknown finding and excludes proven loads", () => {
  const plan = predictSkills("developer", "", [], ["a", "b", "c"]);
  const row = example("1", plan, "a");
  Object.assign(row, { request_sha256: null });
  row.skill_assessment = assessSkills(row, plan);
  const r = dailySkills([{ id: "r", rows: [row], unreadable: 0 }]);
  expect(r.unknownReasons).toEqual({ "missing request hash": 2 });
  expect(r.unknown).toBe(2);
  expect(r.coverage).toBe(1 / 3);
  expect(r.missed).toEqual({ errors: 0, denominator: 1, rate: 0 });
});

// The annotator sees only these inputs and the catalogue.
const stages = ["改善登入頁效能", "改善登入頁效能，追蹤確認慢查詢"];
// Hand-written answers. Never pass them to predictSkills or derive them from its output.
const baseline = [
  [
    { mode: "forbidden", ids: ["skill:layout"] },
    { mode: "deferred", ids: ["skill:sql-a", "skill:sql-b"] },
  ],
  [
    { mode: "forbidden", ids: ["skill:layout"] },
    { mode: "required", ids: ["skill:sql-a", "skill:sql-b"] },
  ],
];
it.each([
  ["改善登入頁效能，假設 trace 確認慢查詢才調整 SQL", "後續 trace 確認慢查詢"],
  ["改善登入頁效能，待排查是否有慢查詢", "追蹤發現慢查詢"],
  ["改善登入頁效能，trace 已排除慢查詢", "新的 trace 顯示有慢查詢"],
  ["改善搜尋效能，待排查慢查詢", "日誌證實慢查詢"],
  ["Improve search performance; slow query ruled out", "a later profile found a slow query"],
  ["Improve login performance; check for slow queries", "a later trace confirmed slow queries"],
])("requires SQL only after trace confirmation: %s", (initial, finding) => {
  const first = predictSkills("developer", initial, catalogue);
  const next = predictSkills("developer", initial + "; " + finding, catalogue);
  const rows = [example("1", first, "sql-a"), example("2", next, "")];
  const r = dailySkills([{ id: "r", rows, unreadable: 0 }]);
  expect(r.cases.map(c => c.expected!.map(({ mode, ids }) => ({ mode, ids })))).toEqual(baseline);
  expect(r.cases.map(c => c.findings.map(f => f.result))).toEqual([
    ["allowed", "wrong_load"],
    ["allowed", "missed"],
  ]);
});

type Load = { skill?: string; lookup?: string; opaque?: boolean };
type Injection = {
  name: string;
  loads: [Load, Load];
  // Per stage: [layout, SQL group].
  verdicts: string[][];
  wrong: [number, number];
  missed: [number, number];
  unknown: number;
};
const injections: Injection[] = [
  { name: "correct", loads: [{}, { skill: "sql-a" }], verdicts: [["allowed", "allowed"], ["allowed", "satisfied"]], wrong: [0, 3], missed: [0, 1], unknown: 0 },
  { name: "equivalent", loads: [{}, { skill: "sql-b" }], verdicts: [["allowed", "allowed"], ["allowed", "satisfied"]], wrong: [0, 3], missed: [0, 1], unknown: 0 },
  { name: "equivalent by lookup", loads: [{}, { lookup: "sql-b" }], verdicts: [["allowed", "allowed"], ["allowed", "satisfied"]], wrong: [0, 3], missed: [0, 1], unknown: 0 },
  { name: "omitted", loads: [{}, {}], verdicts: [["allowed", "allowed"], ["allowed", "missed"]], wrong: [0, 3], missed: [1, 1], unknown: 0 },
  { name: "forbidden load", loads: [{ skill: "layout" }, { skill: "sql-a" }], verdicts: [["wrong_load", "allowed"], ["allowed", "satisfied"]], wrong: [1, 3], missed: [0, 1], unknown: 0 },
  { name: "early load does not cover the later stage", loads: [{ skill: "sql-a" }, {}], verdicts: [["allowed", "wrong_load"], ["allowed", "missed"]], wrong: [1, 3], missed: [1, 1], unknown: 0 },
  { name: "unproven", loads: [{}, { opaque: true }], verdicts: [["allowed", "allowed"], ["unknown", "unknown"]], wrong: [0, 2], missed: [0, 0], unknown: 2 },
];
const ratio = ([errors, denominator]: [number, number]) => ({ errors, denominator, rate: denominator ? errors / denominator : null });
function inject(loads: Load[]) {
  return loads.map(({ skill, lookup, opaque }, i) => {
    const plan = predictSkills("developer", stages[i]!, catalogue);
    const row = example(String(i + 1), plan, skill ?? "", opaque);
    if (lookup) {
      Object.assign(row.runtime_lookups, {
        events: [{ sources: [{ id: "skill:" + lookup, scope: "project", version: "f".repeat(64), returned: "full", authorized: true }] }],
      });
      row.skill_assessment = assessSkills(row, plan);
    }
    return row;
  });
}

it.each(injections)("matches the independent baseline across stages: $name", ({ loads, verdicts, wrong, missed, unknown }) => {
  const r = dailySkills([{ id: "r", rows: inject(loads), unreadable: 0 }]);
  expect(r.cases.map((c) => c.expected!.map(({ mode, ids }) => ({ mode, ids })))).toEqual(baseline);
  expect(r.cases.map((c) => c.findings.map((f) => f.result))).toEqual(verdicts);
  r.cases.forEach((c, i) => {
    const { skill, lookup } = loads[i]!;
    const proof = skill
      ? [{ id: "skill:" + skill, scope: "project", version: "e".repeat(64) }]
      : lookup
        ? [{ id: "skill:" + lookup, scope: "project", version: "f".repeat(64) }]
        : [];
    expect(c.findings.flatMap((f) => f.evidence)).toEqual(proof);
    expect([...c.sent, ...c.lookups].map(({ id, scope, version }) => ({ id, scope, version }))).toEqual(proof);
  });
  expect(r.wrong_load).toEqual(ratio(wrong));
  expect(r.missed).toEqual(ratio(missed));
  expect(r.unknown).toBe(unknown);
  expect(r.coverage).toBe((4 - unknown) / 4);
});

it("reconciles the summary with case evidence across runs, repeated calls and gaps", () => {
  const records = injections.map(({ name, loads }) => {
    const rows = inject(loads);
    return { id: name, rows: [...rows, ...rows], unreadable: 0 };
  });
  const r = dailySkills([...records, { id: "gap", rows: [], unreadable: 1 }]);
  expect(r.cases).toHaveLength(14);

  // Recount from the returned cases using baseline modes, not the modes reported by the annotator.
  const recount = { wrong: [0, 0] as [number, number], missed: [0, 0] as [number, number], unknown: 0 };
  for (const c of r.cases) {
    c.findings.forEach((f, i) => {
      if (f.result === "unknown") {
        recount.unknown++;
        return;
      }
      const required = baseline[Number(c.call) - 1]![i]!.mode === "required";
      const tally = required ? recount.missed : recount.wrong;
      tally[1]++;
      if (f.result === (required ? "missed" : "wrong_load")) tally[0]++;
    });
  }
  expect(recount).toEqual({ wrong: [2, 20], missed: [2, 6], unknown: 2 });
  expect(r.wrong_load).toEqual(ratio(recount.wrong));
  expect(r.missed).toEqual(ratio(recount.missed));
  // Two unknown findings, one unreadable record and one run without records.
  expect(r.unknown).toBe(4);
  expect(r.unknownReasons).toEqual({ "unreadable record": 1, "missing records": 1, "lookup coverage not reported": 2 });
  expect(r.coverage).toBe(26 / 30);
});

it("does not count an unsupported local obligation as missed without delivery", () => {
  const row = example("local", before, "");
  const fact = { name: "sql", sourceId: "ticket", sourceVersion: "v1", at: 1, state: "confirmed" as const };
  const plan: typeof before = {
    version: 1, role: "developer", at: before.at,
    groups: [{ mode: "required", basis: "capability sql", ids: ["skill:sql-a"] }],
    intent: {
      rules: 1, fingerprint: "a".repeat(64), revision: 1, cutoff: 1, runId: "run",
      instanceId: row.agent, taskId: "task", unitId: "unit", phase: "edit", runtime: row.runtime!,
      dispatch: "valid", scope: "approved", action: "write-product", sourceId: "ticket",
      sourceVersion: "v1", pathIds: ["p"], deny: [], readOnly: false,
      capabilities: [fact],
      candidates: [{ name: "sql-a", scope: "project", version: null, authorized: true,
        capability: "sql", sourceIdentity: localSourceIdentity(row.runtime!, "project", "sql-a") }],
    },
  };
  const result = () => assessSkills(row, plan, { closed: true, through: 1 })[0]!.result;
  expect(result()).toBe("missed");
  const intent = plan.intent!;
  intent.capabilities = [];
  expect(result()).toBe("unknown");
  intent.capabilities = [{ ...fact, state: "unconfirmed" }];
  expect(result()).toBe("unknown");
  intent.capabilities = [{ ...fact, at: 2 }];
  expect(result()).toBe("unknown");
  intent.capabilities = [fact];
  intent.candidates.push({ ...intent.candidates[0]! });
  expect(result()).toBe("unknown");
});
