import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  appendContextCall,
  assessIntentTasks,
  closeIntentCall,
  contextCall,
  groupIntentTasks,
  readContextCalls,
} from "../src/context-calls.js";
import { sha256Of } from "../src/context-manifest.js";
import { semanticExpectation } from "../src/intent-expectation.js";
import { decideSemantics, type SemanticEvaluation, type SemanticSnapshot } from "../src/semantic-contract.js";
import { assessSkills, dailySkills, expectation } from "../src/skill-assessment.js";

const version = sha256Of("body");
const raw: SemanticSnapshot = {
  version: 1,
  revision: 1,
  cutoff: 5,
  runId: "r",
  instanceId: "developer--2",
  taskId: "t",
  unitId: "here",
  role: "developer",
  phase: "work",
  runtime: "codex",
  sources: [
    {
      id: "private-ticket",
      kind: "request",
      version: "private-version",
      at: 4,
      text: "更新 src/build.ts 的產品輸出",
    },
  ],
  candidates: ["implementation", "regression-test"].map((name) => ({
    name,
    source: "private-path",
    scope: "project",
    authorized: true,
    version,
    at: 5,
    description: "private-description " + name,
  })),
};
const reason = { basis: "private-explanation", cites: ["s0"] };
const evaluation: SemanticEvaluation = {
  purpose: "evaluate",
  outcome: "classified",
  ...reason,
  groups: [
    { mode: "required", ids: ["c0"], ...reason },
    { mode: "forbidden", ids: ["c1"], ...reason },
  ],
};
function decide(snapshot = raw, answer: unknown = evaluation, selected = ["c0"], attempt = "initial") {
  return decideSemantics(snapshot, async (request) => ({
    callId: ["private-id", attempt, snapshot.unitId, snapshot.phase, request.purpose].join("-"),
    model: "gpt-6.3-astra",
    usage: { inputTokens: 10 },
    answer:
      request.purpose === "evaluate"
        ? answer
        : {
            purpose: "select",
            outcome: selected.length ? "selected" : "no_match",
            selected,
            deferred: [],
            ...reason,
          },
  }));
}
function row(name = "", call = "call") {
  return contextCall({
    call,
    round: 1,
    attempt: 1,
    agent: raw.instanceId,
    runtime: "codex",
    model: null,
    phase: "during",
    started: true,
    request: { system: "", user: "body" },
    sources: name
      ? [
          {
            id: "skill:" + name,
            scope: "project",
            version,
            selected: true,
            kind: "skill",
            text: "body",
            required: false,
          },
        ]
      : [],
    lookups: { coverage: "reported", events: [], gaps: [] },
  });
}
const end = { closed: true, through: 2 };
const project = (rows: ReturnType<typeof row>[], id = "r") =>
  dailySkills([{ id, rows, unreadable: 0 }], groupIntentTasks);

it("holds the independent obligations fixed across mistaken execution intent, substitution and omission", async () => {
  const base = semanticExpectation(await decide());
  expect(Object.isFrozen(base.groups[0]?.ids)).toBe(true);
  expect(expectation.parse(base)).toEqual(base);
  for (const action of ["write-product", "write-test", "omit"]) {
    const result = await decide(
      raw,
      evaluation,
      action === "omit" ? [] : [action === "write-test" ? "c1" : "c0"],
    );
    const plan = semanticExpectation(result);
    expect(plan.groups).toEqual(base.groups);
    expect(plan.semantic?.binding).toEqual(base.semantic?.binding);
    const selected = result.selection!.selected[0];
    const actual = row(selected && raw.candidates[Number(selected.slice(1))]!.name);
    assessIntentTasks(actual, [plan], true);
    expect(project([actual, actual])).toMatchObject({
      missed: { denominator: 1, rate: action === "write-product" ? 0 : 1 },
      wrong_load: { denominator: 1, rate: action === "write-test" ? 1 : 0 },
    });
    expect(assessSkills(actual, plan, end).map((g) => g.result)).toEqual(
      action === "write-product"
        ? ["satisfied", "allowed"]
        : action === "write-test"
          ? ["missed", "wrong_load"]
          : ["missed", "allowed"],
    );
  }
});

it("counts equivalent alternatives once, distinguishes partial, lookup, metadata and unsent", async () => {
  const plan = semanticExpectation(
    await decide(raw, { ...evaluation, groups: [{ mode: "required", ids: ["c0", "c1"], ...reason }] }),
  );
  const actual = row("regression-test");
  const grade = () => assessSkills(actual, plan, end);
  expect(grade()).toMatchObject([{ result: "satisfied", actual: "full" }]);
  actual.sources[0]!.sent = "partial";
  expect(grade()).toMatchObject([{ result: "missed", actual: "partial" }]);
  actual.sources[0]!.sent = "none";
  actual.sources[0]!.sent_sha256 = null;
  expect(grade()).toMatchObject([{ result: "missed", actual: "selected" }]);
  actual.sources = [];
  expect(grade()).toMatchObject([{ result: "missed", actual: "metadata" }]);
  actual.runtime_lookups.events.push({
    item: null,
    thread: null,
    turn: 1,
    tool: null,
    started: 1,
    completed: 2,
    state: "resolved",
    next_request: "unknown",
    sources: [
      {
        id: "skill:implementation",
        version,
        scope: "project",
        kind: "skill",
        authorized: true,
        returned: "full",
      },
    ],
  });
  expect(grade()).toMatchObject([{ result: "satisfied" }]);
  expect(assessSkills(actual, plan, { ...end, through: 1 })).toMatchObject([{ result: "missed" }]);
  actual.runtime_lookups.events[0]!.started = null;
  expect(grade()).toMatchObject([{ result: "unknown" }]);
});

it("allows optional and deferred absence, and catches no-match injection", async () => {
  const plan = semanticExpectation(
    await decide(raw, {
      ...evaluation,
      groups: [
        { ...reason, mode: "optional", ids: ["c0"] },
        { ...reason, mode: "deferred", ids: ["c1"] },
      ],
    }),
  );
  expect(assessSkills(row(), plan, end).map((g) => g.result)).toEqual(["allowed", "allowed"]);
  const none = semanticExpectation(await decide(raw, { ...evaluation, outcome: "no_match", groups: [] }));
  expect(assessSkills(row("implementation"), none, end)[0]?.result).toBe("wrong_load");
  const empty = semanticExpectation(
    await decide({ ...raw, candidates: [] }, { ...evaluation, outcome: "no_match", groups: [] }, []),
  );
  const actual = row();
  assessIntentTasks(actual, [empty], true);
  expect(project([actual])).toMatchObject({ unknown: 0, missed: { rate: null }, wrong_load: { rate: null } });
});

it("requires a pinned body for an unopened method and rejects version, scope or instance drift", async () => {
  const plan = semanticExpectation(
    await decide({ ...raw, candidates: raw.candidates.map((c) => ({ ...c, version: null })) }),
  );
  const actual = row("implementation");
  const grade = () => assessSkills(actual, plan, end)[0]?.result;
  expect(grade()).toBe("unknown");
  actual.skill_plan = [{ id: "skill:implementation", scope: "project", version, rendered_sha256: version }];
  expect(grade()).toBe("satisfied");
  actual.skill_plan[0]!.rendered_sha256 = sha256Of("other");
  expect(grade()).toBe("unknown");
  actual.skill_plan[0]!.rendered_sha256 = version;
  actual.sources[0]!.version = sha256Of("other");
  expect(grade()).toBe("unknown");
  actual.sources[0]!.version = version;
  actual.sources[0]!.scope = "host";
  expect(grade()).toBe("unknown");
  actual.sources[0]!.scope = "project";
  actual.agent = "developer--3";
  expect(grade()).toBe("unknown");
});

it("fails closed for damaged provenance, future evidence, missing receipts and opaque reads", async () => {
  const result = await decide();
  const b = result.binding!;
  for (const input of [
    { ...result, receipts: [] },
    { ...result, receipts: [result.receipts[0]!, result.receipts[0]!] },
    { ...result, binding: { ...b, sources: [{ ...b.sources[0]!, version: "" }] } },
    { ...result, receipts: [result.receipts[1]!] },
    { ...result, binding: { ...b, cutoff: 3 } },
    { ...result, binding: { ...b, unitId: "" } },
    { ...result, binding: { ...b, candidates: b.candidates.slice(1) } },
    { ...result, evaluation: { ...evaluation, cites: ["s9"] } },
    { ...result, evaluation: null },
  ])
    expect(assessSkills(row(), semanticExpectation(input), end)[0]?.result).toBe("unknown");
  const plan = structuredClone(semanticExpectation(result));
  const actual = row();
  actual.runtime_lookups.coverage = "opaque";
  expect(assessSkills(actual, plan, end)[0]?.result).toBe("unknown");
  plan.groups[0]!.mode = "optional";
  expect(assessSkills(row("implementation"), plan, end)[0]?.result).toBe("unknown");
});

it("persists only projections, groups retries per unit, keeps earlier violations and reads without writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "semantic-assessment-"));
  try {
    const early = semanticExpectation(
      await decide(raw, {
        ...evaluation,
        groups: [
          { ...reason, mode: "deferred", ids: ["c0"] },
          { ...reason, mode: "optional", ids: ["c1"] },
        ],
      }),
    );
    const late = semanticExpectation(await decide({ ...raw, phase: "trace", cutoff: 6 }));
    const other = semanticExpectation(await decide({ ...raw, unitId: "second", phase: "trace", cutoff: 6 }));
    for (const call of ["early", "late", "retry"]) {
      const actual = row("implementation", call);
      assessIntentTasks(actual, call === "early" ? [early] : [late, other], false);
      appendContextCall(dir, actual);
      closeIntentCall(dir, actual);
    }
    const files = () =>
      readdirSync(dir)
        .sort()
        .map((file) => readFileSync(join(dir, file), "utf8"));
    const before = files();
    expect(JSON.stringify(before)).not.toMatch(/private-|src\/build|產品輸出|body/);
    const { rows, unreadable } = readContextCalls(dir);
    expect(unreadable).toBe(0);
    const report = project([...rows, ...rows]);
    expect(report.cases).toHaveLength(3);
    expect(report.semanticUsage).toHaveLength(6);
    expect(report).toMatchObject({
      missed: { errors: 0, denominator: 2 },
      wrong_load: { errors: 1, denominator: 3 },
      unknown: 0,
    });
    expect(project(rows, "other").missed.rate).toBeNull();
    expect(dailySkills([{ id: "r", rows, unreadable }])).toEqual(report);
    expect(files()).toEqual(before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not reuse a phase receipt after replacing the evaluation or charge disputed calls twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "semantic-replay-"));
  try {
    const actual = row();
    const a = semanticExpectation(await decide());
    assessIntentTasks(actual, [a], false);
    closeIntentCall(dir, actual);
    const b = semanticExpectation(await decide({ ...raw, revision: 2 }));
    assessIntentTasks(actual, [b], false);
    appendContextCall(dir, actual);
    const read = readContextCalls(dir);
    expect(read.rows[0]?.skill_tasks?.[0]?.closed).toBe(false);
    expect(project(read.rows).missed.rate).toBeNull();
    const retry = row("", "retry");
    assessIntentTasks(retry, [a], true);
    expect(project([...read.rows, retry])).toMatchObject({
      disputedSemanticCalls: 2,
      semanticUsage: [],
      missed: { rate: null },
      wrong_load: { rate: null },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps failed evaluation usage and legacy records distinct", async () => {
  const missing = semanticExpectation(await decide(raw, null));
  const actual = row();
  assessIntentTasks(actual, [missing], true);
  const legacy = row("", "legacy");
  legacy.skill_expectation = {
    version: 1,
    at: legacy.at,
    role: "developer",
    groups: [{ ids: ["skill:other"], mode: "optional", basis: "legacy" }],
  };
  legacy.skill_assessment = assessSkills(legacy, legacy.skill_expectation);
  const result = project([actual, legacy]);
  expect(result.semanticUsage).toMatchObject([{ purpose: "evaluate", usage: { inputTokens: 10 } }]);
  expect(result.cases.map((c) => c.origin).sort()).toEqual(["legacy", "unverified"]);
  expect(result.unknown).toBe(1);
});

it("counts an equivalent group once across expansion, including opaque evidence, but separates other events", async () => {
  const equivalent = { ...evaluation, groups: [{ ...reason, mode: "required", ids: ["c0", "c1"] }] };
  const first = semanticExpectation(await decide(raw, equivalent));
  const expanded = {
    ...raw,
    candidates: [...raw.candidates, { ...raw.candidates[0]!, name: "extra" }],
  };
  const next = async (snapshot: SemanticSnapshot, attempt = "expanded") => semanticExpectation(await decide(snapshot, {
    ...evaluation,
    groups: [
      { ...reason, basis: "another explanation", mode: "required", ids: ["c1", "c0"] },
      { ...reason, mode: "optional", ids: ["c2"] },
    ],
  }, ["c0"], attempt));
  const second = await next(expanded);
  const actual = row("implementation");
  assessIntentTasks(actual, [first, second], true);
  expect(project([actual])).toMatchObject({ missed: { denominator: 1, errors: 0 }, coverage: 1 });
  actual.runtime_lookups.coverage = "opaque";
  expect(project([actual])).toMatchObject({
    missed: { denominator: 0 }, unknown: 2, coverage: 0,
    unknownReasons: { "lookup coverage not reported": 2 },
  });
  const empty = row();
  assessIntentTasks(empty, [first, second], true);
  const retry = row("implementation", "retry");
  const repeated = await next(expanded, "retry");
  assessIntentTasks(retry, [repeated], true);
  expect(project([empty, retry]).semanticUsage).toHaveLength(6);
  expect(project([empty, retry]).missed).toMatchObject({ denominator: 1, errors: 0 });
  const original = row("implementation");
  assessIntentTasks(original, [first], true);
  const separate = row("", "separate");
  assessIntentTasks(separate, [second], true);
  expect(project([original, separate]).missed).toMatchObject({ denominator: 2, errors: 1 });
  for (const change of [
    { revision: 2 }, { cutoff: 6 }, { unitId: "other" }, { phase: "other" },
    { candidates: expanded.candidates.map(c => ({ ...c, version: sha256Of("new") })) },
  ]) {
    const call = row();
    assessIntentTasks(call, [first, await next({ ...expanded, ...change })], true);
    expect(project([call]).missed).toMatchObject({ denominator: 2, errors: 2 });
  }
});
