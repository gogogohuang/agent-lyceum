import { traceSkillMetric } from "../src/eval-trace.js";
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
    { mode: "required", ids: ["c0"], ...reason, need: null },
    { mode: "forbidden", ids: ["c1"], ...reason, need: null },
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
  }), "legacy");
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
    await decide(raw, { ...evaluation, groups: [{ mode: "required", ids: ["c0", "c1"], ...reason, need: null }] }),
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
        { ...reason, mode: "optional", ids: ["c0"], need: null },
        { ...reason, mode: "deferred", ids: ["c1"], need: null },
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
          { ...reason, mode: "deferred", ids: ["c0"], need: null },
          { ...reason, mode: "optional", ids: ["c1"], need: null },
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
  const equivalent = { ...evaluation, groups: [{ ...reason, mode: "required", ids: ["c0", "c1"], need: null }] };
  const first = semanticExpectation(await decide(raw, equivalent));
  const expanded = {
    ...raw,
    candidates: [...raw.candidates, { ...raw.candidates[0]!, name: "extra" }],
  };
  const next = async (snapshot: SemanticSnapshot, attempt = "expanded") => semanticExpectation(await decide(snapshot, {
    ...evaluation,
    groups: [
      { ...reason, basis: "another explanation", mode: "required", ids: ["c1", "c0"], need: null },
      { ...reason, mode: "optional", ids: ["c2"], need: null },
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

const needs = {
  change: { kind: "change", source: "s0", quote: "更新 src/build.ts" },
  test: { kind: "test", source: "s0", quote: "產品輸出" },
} as const;
const grown: SemanticSnapshot = {
  ...raw, candidates: [...raw.candidates, { ...raw.candidates[0]!, name: "extra" }],
};
type Need = { kind: string; source: string; quote: string } | null;
/** Evaluate two inventories in independent sessions, listing only required groups. */
async function expansion(first: [string[], Need][], second: [string[], Need][], basis = ["one", "another"]) {
  const plans = [];
  for (const [i, groups] of [first, second].entries()) {
    const snapshot = i ? grown : raw;
    const covered = new Set(groups.flatMap(([ids]) => ids));
    plans.push(semanticExpectation(await decide(snapshot, {
      ...evaluation, groups: [
        ...groups.map(([ids, need]) => ({ ...reason, basis: basis[i], mode: "required", ids, need })),
        ...snapshot.candidates.map((_, n) => "c" + n).filter(id => !covered.has(id))
          .map(id => ({ ...reason, mode: "optional", ids: [id], need: null })),
      ],
    }, [], "stage-" + i)));
  }
  return plans;
}
function score(plans: Awaited<ReturnType<typeof expansion>>, load = "") {
  const actual = row(load);
  assessIntentTasks(actual, plans, true);
  const { missed, unknown, unknownReasons } = project([actual]);
  const reversed = row(load);
  assessIntentTasks(reversed, [...plans].reverse(), true);
  expect(project([reversed])).toMatchObject({ missed, unknown, unknownReasons });
  return [missed.errors, missed.denominator, unknownReasons];
}

it.each([
  ["implement the change", "carry out the requested change"],
  ["實作需求", "完成這次要求的修改"],
  ["實作需求", "implement the change"],
])("scores one paraphrased requirement once (%s / %s)", async (...basis) => {
  const plans = await expansion([[["c0"], needs.change]], [[["c0", "c2"], needs.change]], basis);
  expect(score(plans, "extra")).toEqual([0, 1, {}]);
  expect(score(plans, "implementation")).toEqual([0, 1, {}]);
  expect(score(plans)).toEqual([1, 1, {}]);
  expect(JSON.stringify(plans)).not.toContain(needs.change.quote);
});

it("keeps distinct requirements separate despite equal citations, explanations and subsets", async () => {
  const { change, test } = needs;
  const same = ["same", "same"];
  const listed = await expansion([[["c0"], test]], [[["c0"], test], [["c0", "c2"], change]], same);
  expect(score(listed, "extra")).toEqual([1, 2, {}]);
  // Even identical methods, citations and explanations stay addressable.
  const twins = await expansion([[["c0"], test]], [[["c0"], test], [["c0"], change]], same);
  expect(score(twins)).toEqual([2, 2, {}]);
  const replaced = await expansion([[["c0"], test]], [[["c0", "c2"], change]], same);
  expect(score(replaced, "extra")).toEqual([1, 2, {}]);
});

it("reports missing or contradictory requirement evidence as unknown", async () => {
  const { change, test } = needs;
  const missing = { "missing requirement evidence": 1 };
  const unconfirmed = { "requirement identity unconfirmed": 1 };
  const bad = { ...change, quote: "not in the source" };
  for (const [a, b] of [[null, null], [null, change], [change, null], [bad, change]] as const) {
    const plans = await expansion([[["c0"], a]], [[["c0", "c2"], b]], ["same", "same"]);
    expect(score(plans, "extra")).toEqual([0, 1, missing]);
    // A missing method still counts once.
    expect(score(plans)).toEqual([1, 1, missing]);
  }
  for (const other of [
    { ...change, kind: "test" },
    { ...change, quote: "src/build.ts" },
    { ...change, quote: test.quote },
  ])
    expect(score(await expansion([[["c0"], change]], [[["c0", "c2"], other]]), "extra")).toEqual([0, 1, unconfirmed]);
  const moved = await expansion([[["c0", "c1"], change]], [[["c0", "c2"], change]]);
  expect(score(moved, "extra")).toEqual([0, 0, { "conflicting requirement evidence": 1 }]);
  expect(score(moved)).toEqual([1, 1, {}]);
});

it("reads back verified positions, rejects tampering and keeps older records valid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "semantic-need-"));
  try {
    const plans = await expansion([[["c0"], needs.change]], [[["c0", "c2"], needs.change]]);
    const actual = row("extra");
    assessIntentTasks(actual, plans, false);
    appendContextCall(dir, actual);
    closeIntentCall(dir, actual);
    const { rows } = readContextCalls(dir);
    expect(rows[0]?.skill_tasks?.map((t) => t.plan)).toEqual(plans);
    expect(rows[0]?.skill_tasks?.[0]?.plan.semantic?.needs?.[0]).toEqual({ kind: "change", ref: "s0", from: 0, to: 15 });
    expect(project(rows)).toMatchObject({ missed: { errors: 0, denominator: 1 }, unknown: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const change of [
    (s: any) => (s.needs[0].to -= 1),
    (s: any) => (s.needs[0].kind = "test"),
    (s: any) => s.needs.pop(),
    (s: any) => delete s.needs,
  ]) {
    const plan = structuredClone((await expansion([[["c0"], needs.change]], []))[0]!);
    expect(assessSkills(row(), plan, end)[0]?.result).toBe("missed");
    change(plan.semantic);
    expect(assessSkills(row(), plan, end)[0]?.result).toBe("unknown");
  }
  const older = semanticExpectation(await decide());
  expect(older.semantic).not.toHaveProperty("needs");
  expect(assessSkills(row(), older, end)[0]?.result).toBe("missed");
});

it("identifies a repeated evaluation by evidence rather than its explanation", async () => {
  const plan = async (basis: string, need: Need, attempt: string) => semanticExpectation(await decide(raw, {
    ...evaluation, groups: [
      { ...reason, basis, mode: "required", ids: ["c0"], need }, { ...evaluation.groups[1]!, basis },
    ],
  }, [], attempt));
  const run = async (basis: string, need: Need) => {
    const first = row("", "first"), retry = row("implementation", "retry");
    assessIntentTasks(first, [await plan("實作需求", needs.change, "first")], true);
    assessIntentTasks(retry, [await plan(basis, need, "retry")], true);
    return project([first, retry]);
  };
  expect(await run("implement it", needs.change)).toMatchObject({
    missed: { errors: 0, denominator: 1 }, unknown: 0, semanticUsage: { length: 4 },
  });
  expect(await run("實作需求", needs.test)).toMatchObject({
    missed: { denominator: 0 }, unknownReasons: { "conflicting expectations": 1 },
  });
});

it("settles an unclear middle inventory when the last one restates the requirement", async () => {
  const last: SemanticSnapshot = { ...raw, candidates: [...grown.candidates, { ...raw.candidates[0]!, name: "final" }] };
  const stage = async (snapshot: SemanticSnapshot, ids: string[], need: Need) => semanticExpectation(await decide(snapshot, {
    ...evaluation, groups: [
      { ...reason, basis: ids.join(), mode: "required", ids, need },
      ...snapshot.candidates.map((_, n) => "c" + n).filter(id => !ids.includes(id))
        .map(id => ({ ...reason, mode: "optional", ids: [id], need: null })),
    ],
  }, [], snapshot.candidates.length + ids.join()));
  const run = async (middle: Need) => score([
    await stage(raw, ["c0"], needs.change), await stage(grown, ["c0", "c2"], middle),
    await stage(last, ["c0", "c2", "c3"], needs.change),
  ], "final");
  expect(await run(needs.change)).toEqual([0, 1, {}]);
  expect(await run(null)).toEqual([0, 1, { "missing requirement evidence": 1 }]);
  // An unverified first stage must not bridge two different verified needs.
  const bridged = [
    await stage(raw, ["c0"], null), await stage(grown, ["c0"], needs.change), await stage(last, ["c0"], needs.test),
  ];
  expect(score(bridged)).toEqual([0, 0, { "conflicting requirement evidence": 1 }]);
});

it.each<[string, Need, Need, string]>([
  ["overlapping citation", needs.change, { ...needs.change, quote: "src/build.ts" }, "requirement identity unconfirmed"],
  ["missing citation", needs.change, null, "missing requirement evidence"],
])("does not treat a replaced method as a second requirement (%s)", async (_name, full, weak, reason) => {
  // Either inventory may carry the weaker evidence. score() also reverses the plan order.
  for (const [before, after] of [[full, weak], [weak, full]] as const)
    // Matching or differing explanations must not affect the result.
    for (const basis of [["same", "same"], ["one", "another"]]) {
      // c0 is required first, then only optional once c2 is available.
      const plans = await expansion([[["c0"], before]], [[["c2"], after]], basis);
      expect(score(plans, "extra")).toEqual([0, 1, { [reason]: 1 }]);
      // Nothing delivered is still one miss, never zero or two.
      expect(score(plans)).toEqual([1, 1, { [reason]: 1 }]);
    }
});

it("keeps verified distinct requirements separate across disjoint methods", async () => {
  const { change, test } = needs;
  for (const [before, after] of [[test, change], [change, test]] as const) {
    const plans = await expansion([[["c0"], before]], [[["c2"], after]], ["same", "same"]);
    expect(score(plans, "extra")).toEqual([1, 2, {}]);
    expect(score(plans, "implementation")).toEqual([1, 2, {}]);
    expect(score(plans)).toEqual([2, 2, {}]);
  }
  // An exact restatement of c0 leaves c2 as a separately listed obligation,
  // even when the evidence for c2 is weak.
  for (const weak of [{ ...change, quote: "src/build.ts" }, null]) {
    const listed = await expansion([[["c0"], change]], [[["c0"], change], [["c2"], weak]], ["same", "same"]);
    expect(score(listed, "extra")).toEqual([1, 2, {}]);
    expect(score(listed)).toEqual([2, 2, {}]);
  }
});

it.each<[string, Need]>([
  ["overlapping citation", { ...needs.change, quote: "src/build.ts" }],
  ["missing citation", null],
])("does not report a miss when the original method may satisfy its replacement (%s)", async (_name, weak) => {
  // Either inventory may carry the weaker evidence. score() also reverses the plan order.
  for (const [before, after] of [[needs.change, weak], [weak, needs.change]] as const)
    for (const basis of [["same", "same"], ["one", "another"]]) {
      // c0 is required first, then only optional once c2 is required.
      const plans = await expansion([[["c0"], before]], [[["c2"], after]], basis);
      const original = score(plans, "implementation");
      expect(original).toEqual([0, 0, expect.any(Object)]);
      expect(original[2]).not.toEqual({});
      // Delivering the replacement settles it, and delivering nothing is still one miss.
      expect(score(plans, "extra")).toEqual([0, 1, expect.any(Object)]);
      expect(score(plans)).toEqual([1, 1, expect.any(Object)]);
    }
});

it("still reports a missed replacement when the original obligation is verifiably separate", async () => {
  const { change, test } = needs;
  for (const basis of [["same", "same"], ["one", "another"]]) {
    for (const [before, after] of [[change, test], [test, change]] as const) {
      const distinct = await expansion([[["c0"], before]], [[["c2"], after]], basis);
      expect(score(distinct, "implementation")).toEqual([1, 2, {}]);
    }
    // Restating c0 exactly accounts for the original, so its delivery cannot excuse c2.
    for (const weak of [{ ...change, quote: "src/build.ts" }, null]) {
      const restated = await expansion([[["c0"], change]], [[["c0"], change], [["c2"], weak]], basis);
      expect(score(restated, "implementation")).toEqual([1, 2, {}]);
    }
  }
});

const build = "Implement src/build.ts";
const other = "Implement src/other.ts";
const work: SemanticSnapshot = {
  ...grown,
  sources: [{ ...raw.sources[0]!, text: build + ". " + other + "." }],
};
function obligation(
  method: string,
  quote: string,
  id: string,
  relation = "new",
  prior: string | null = null,
) {
  return {
    ...reason,
    mode: "required",
    ids: [method],
    need: { kind: "change", source: "s0", quote },
    requirement: { id, relation, prior },
  };
}
type Plan = ReturnType<typeof semanticExpectation>;
let serial = 0;
async function judge(required: ReturnType<typeof obligation>[], prior: Plan[] = [], snapshot = work, otherMode = "optional") {
  const groups = [
    ...required,
    ...snapshot.candidates.flatMap((_, i) =>
      required.some((g) => g.ids.includes("c" + i))
        ? []
        : [{ ...reason, mode: otherMode, ids: ["c" + i], need: null, requirement: null }],
    ),
  ];
  const requests: unknown[] = [];
  const result = await decideSemantics(
    snapshot,
    async (r) => {
      requests.push(r);
      return {
        model: "gpt-6.3-astra",
        usage: null,
        callId: "event-" + ++serial,
        answer:
          r.purpose === "evaluate"
            ? otherMode === "no_match"
              ? { ...evaluation, outcome: "no_match", groups: [] }
              : { ...evaluation, groups }
            : { ...reason, purpose: "select", outcome: "no_match", selected: [], deferred: [] },
      };
    },
    prior,
  );
  expect(result.gap).toBeNull();
  expect(requests[1]).not.toHaveProperty("history");
  return { plan: semanticExpectation(result), request: requests[0] };
}
const initial = () => judge([obligation("c0", build, "r1")], [], { ...work, candidates: raw.candidates });

it("counts same-kind independent work with shorter continuation evidence in either plan order", async () => {
  const first = (await initial()).plan;
  const { plan, request } = await judge(
    [
      { ...obligation("c0", "src/build.ts", "r1", "continue", "r1"), basis: "another explanation" },
      obligation("c2", other, "r2"),
    ],
    [first],
  );
  expect(request).toHaveProperty("history", [{ id: "r1", kind: "change", source: "s0", quote: build }]);
  expect(JSON.stringify([first, plan])).not.toContain("src/build.ts");
  for (const plans of [
    [first, plan],
    [plan, first],
  ]) {
    for (const methods of [[], ["implementation"], ["extra"], ["implementation", "extra"]]) {
      const actual = row();
      actual.sources = methods.flatMap((name) => row(name).sources);
      assessIntentTasks(actual, plans, true);
      expect(project([actual])).toMatchObject({
        missed: { errors: 2 - methods.length, denominator: 2 },
        unknown: 0,
      });
    }
  }
});

it("joins disjoint methods across retry calls and credits a timed lookup", async () => {
  const first = (await initial()).plan;
  const next = (
    await judge([obligation("c2", "src/build.ts", "r1", "continue", "r1")], [first], { ...work, cutoff: 7 })
  ).plan;
  const a = row("", "a"),
    b = row("", "b");
  assessIntentTasks(a, [first], true);
  assessIntentTasks(b, [next], true);
  expect(project([a, b]).missed).toMatchObject({ denominator: 1, errors: 1 });
  b.runtime_lookups.events.push({
    item: null,
    thread: null,
    turn: 1,
    tool: null,
    started: 1,
    completed: 2,
    state: "resolved",
    next_request: "unknown",
    sources: [
      { id: "skill:extra", version, scope: "project", kind: "skill", authorized: true, returned: "full" },
    ],
  });
  assessIntentTasks(b, [next], true);
  const runDir = mkdtempSync(join(tmpdir(), "trace-lookup-"));
  try {
    for (const call of [a, b]) {
      appendContextCall(runDir, call);
      closeIntentCall(runDir, call);
    }
    const metric = traceSkillMetric([{ id: "r", runDir }], "missed");
    expect(metric).toMatchObject({ numerator: 0, denominator: 1 });
    expect(metric.items.find(i => i.denominator)).toMatchObject({
      receipts: expect.arrayContaining([expect.objectContaining({
        modelUse: "unknown", boundary: expect.objectContaining({ through: 2 }),
        reads: [expect.objectContaining({ started: 1, completed: 2, authorized: true, version, returned: "full" })],
      })]),
    });
  } finally {
    rmSync(runDir, { recursive: true });
  }
  expect(project([b, a, b])).toMatchObject({ missed: { denominator: 1, errors: 0 }, unknown: 0 });
  expect(project([b])).toMatchObject({ missed: { denominator: 0 }, unknown: 1 });
});

it("refines a same-stage parent into two children and preserves a prior miss on later replacement", async () => {
  const first = (await initial()).plan;
  const split = await judge(
    [obligation("c0", build, "r2", "split", "r1"), obligation("c2", other, "r3", "split", "r1")],
    [first],
  );
  expect(score([first, split.plan], "implementation")).toEqual([1, 2, {}]);
  const replacement = { ...obligation("c2", other, "r2", "replace", "r1"), cites: ["s0", "s1"] };
  const later = await judge([replacement], [first], {
    ...work,
    cutoff: 8,
    sources: [
      ...work.sources,
      { kind: "evidence", id: "fact", version: "1", text: "Change approved", at: 7 },
    ],
  });
  expect(later.request).toMatchObject({ history: [{ id: "r1", newEvidence: ["s1"] }] });
  const before = row("", "before"), after = row("extra", "after");
  assessIntentTasks(before, [first], true);
  assessIntentTasks(after, [later.plan], true);
  expect(project([after, before]).missed).toMatchObject({ errors: 1, denominator: 2 });
  expect(score([first, later.plan], "extra")).toEqual([1, 2, {}]);
});

it("keeps uncertain and illegal edges unknown without suppressing a separate proven miss", async () => {
  const first = (await initial()).plan;
  for (const edge of [
    obligation("c0", build, "r1", "continue", "r9"),
    obligation("c0", build, "r2", "continue", "r1"),
    obligation("c0", build, "r1"),
    obligation("c0", build, "r2", "uncertain"),
    obligation("c0", build, "r2", "replace", "r1"),
    obligation("c0", build, "r2", "split", "r1"),
    obligation("c0", "fabricated", "r1", "continue", "r1"),
  ]) {
    const { plan } = await judge([edge, obligation("c2", other, "r3")], [first]);
    expect(score([first, plan], "implementation")).toEqual([1, 2, { "requirement identity unconfirmed": 1 }]);
  }
});

it("never projects another authority, future record, damaged proof or legacy evidence", async () => {
  const { plan } = await initial();
  const malformed = structuredClone(plan);
  malformed.semantic!.lifecycle!.edges[0]!.id = "r9";
  const legacy = semanticExpectation(await decide());
  for (const delta of [
    { authority: sha256Of("different scope") },
    { instanceId: "peer" },
    { taskId: "other" },
    { unitId: "other" },
    { phase: "verify" },
    { revision: 2 },
    { runtime: "claude-code" as const },
    { runId: "other" },
    { role: "lead" },
    { cutoff: 4, candidates: work.candidates.map((c) => ({ ...c, at: 4 })) },
    ...[{ version: "changed" }, { id: "other" }, { text: build }].map((change) => ({
      sources: [{ ...work.sources[0]!, ...change }],
    })),
  ]) {
    const { request } = await judge([obligation("c0", build, "r1")], [plan], { ...work, ...delta });
    expect(request).not.toHaveProperty("history");
  }
  expect((await judge([obligation("c0", build, "r1")], [malformed, legacy])).request).not.toHaveProperty(
    "history",
  );
});

const children = [
  obligation("c0", build, "r2", "split", "r1"),
  obligation("c2", other, "r3", "split", "r1"),
];
function attempt(call: string, plans: Plan[], mask: number) {
  const actual = row("", call);
  actual.sources = ["implementation", "extra"].flatMap((name, i) =>
    mask & (1 << i) ? row(name).sources : [],
  );
  assessIntentTasks(actual, plans, true);
  return actual;
}

const splitGrid = [5, 7].flatMap((cutoff) =>
  [0, 1].flatMap((previous) =>
    [0, 1, 2, 3].flatMap((current) =>
      [false, true].map((repeated) => ({ cutoff, previous, current, repeated })),
    ),
  ),
);
it.each(splitGrid)("splitGrid $cutoff prior=$previous current=$current replay=$repeated", async ({
  cutoff, previous, current, repeated,
}) => {
  const first = (await initial()).plan;
  const split = (await judge(children, [first], { ...work, cutoff })).plan;
  const a = attempt("a", [first], previous);
  const b = attempt("b", repeated ? [split, split] : [split], current);
  const rows = repeated ? [b, a, a, b] : [a, b];
  const errors = [2, 1, 1, 0][previous | current];
  const result = project(rows);
  expect(result).toMatchObject({ missed: { errors, denominator: 2 }, unknown: 0 });
  expect(result.semanticUsage).toHaveLength(4);
  if (previous && !(current & 1)) {
    expect(result.cases.flatMap(c => c.findings)).toContainEqual(expect.objectContaining({
      ids: ["skill:implementation"], result: "satisfied", evidenceCall: "a",
    }));
  }
});

const changed: SemanticSnapshot = {
  ...work, cutoff: 9,
  sources: [...work.sources, { kind: "evidence", id: "update", version: "2", text: "Added work", at: 8 }],
};
it.each([false, true])("preserves the original evidence through continue before split (changed=%s)", async (added) => {
  const first = (await initial()).plan;
  const middle = (await judge([obligation("c0", "src/build.ts", "r1", "continue", "r1")],
    [first], added ? changed : { ...work, cutoff: 7 })).plan;
  const split = (await judge(children, [first, middle], { ...(added ? changed : work), cutoff: 10 })).plan;
  const rows = [attempt("a", [first], 0), attempt("b", [middle], 0), attempt("c", [split], 3)];
  expect(project(rows.reverse())).toMatchObject({
    missed: added ? { errors: 1, denominator: 3 } : { errors: 0, denominator: 2 }, unknown: 0,
  });
});

it("does not transfer an old delivery through a changed method source", async () => {
  const first = (await initial()).plan;
  const split = (await judge(children, [first], {
    ...work, candidates: work.candidates.map(c => ({ ...c, source: "different" })),
  })).plan;
  expect(project([attempt("a", [first], 1), attempt("b", [split], 2)])).toMatchObject({
    missed: { errors: 1, denominator: 2 }, unknown: 0,
  });
});

it("keeps an earlier miss when added evidence introduces two delivered children", async () => {
  const first = (await initial()).plan;
  const split = (await judge(children, [first], changed)).plan;
  expect(project([attempt("a", [first], 0), attempt("b", [split], 3)])).toMatchObject({
    missed: { errors: 1, denominator: 3 }, unknown: 0,
  });
});

it.each([2, 3])("uses the prior call boundary for a replayed split lookup completed at %i", async completed => {
  const first = (await initial()).plan;
  const split = (await judge(children, [first], { ...work, cutoff: 7 })).plan;
  const a = row("", "a");
  const lookup = {
    item: null, thread: null, turn: 1, tool: null, started: 1, completed,
    state: "resolved", next_request: "unknown",
    sources: [{ id: "skill:implementation", version, scope: "project", kind: "skill", authorized: true, returned: "full" }],
  } as const;
  a.runtime_lookups.events.push({ ...lookup, sources: [...lookup.sources] });
  a.skill_tasks = [{ plan: first, ...end, assessment: assessSkills(a, first, end) }];
  const b = attempt("b", [split], 2);
  expect(project([b, a, a])).toMatchObject({
    missed: { errors: completed > end.through ? 1 : 0, denominator: 2 }, unknown: 0,
  });
});

it.each([false, true])("keeps missing negative coverage explicit (verified hit=%s)", async hit => {
  const plan = (await judge([obligation("c0", build, "r1"), obligation("c1", other, "r2")],
    [], { ...work, candidates: raw.candidates })).plan;
  const a = row(hit ? "implementation" : "");
  a.runtime_lookups.coverage = "opaque";
  assessIntentTasks(a, [plan], true);
  expect(project([a])).toMatchObject({
    missed: { errors: 0, denominator: Number(hit) }, unknown: 2 - Number(hit),
  });
});

it.each([1, 2])("projects only the actual delivered alternative of a parent group (mask=%i)", async mask => {
  const parent = { ...obligation("c0", build, "r1"), ids: ["c0", "c2"] };
  const first = (await judge([parent])).plan;
  const split = (await judge(children, [first], { ...work, cutoff: 7 })).plan;
  const a = attempt("a", [first], mask);
  const b = attempt("b", [split], 0);
  const retry = attempt("retry", [split], mask);
  for (const rows of [[a, b], [retry, b, a]]) {
    const result = project(rows);
    expect(result).toMatchObject({ missed: { errors: 1, denominator: 2 }, unknown: 0 });
    expect(result.cases.flatMap(c => c.findings).find(f => f.result === "missed")?.ids)
      .toEqual([mask === 1 ? "skill:extra" : "skill:implementation"]);
  }
});

it("keeps a confirmed hit when a continuation has missing lookup coverage", async () => {
  const first = (await initial()).plan;
  const again = (await judge([obligation("c2", "src/build.ts", "r1", "continue", "r1")], [first])).plan;
  const b = row("", "b");
  b.runtime_lookups.coverage = "opaque";
  assessIntentTasks(b, [again], true);
  expect(project([b, attempt("a", [first], 1)]).missed).toMatchObject({ errors: 0, denominator: 1 });
});

it("carries prior delivery through continue, then freezes each child before later change", async () => {
  const first = (await initial()).plan;
  const middle = (await judge([obligation("c2", build, "r1", "continue", "r1")], [first])).plan;
  const split = (await judge(children, [first, middle], { ...work, cutoff: 7 })).plan;
  const replacement = { ...obligation("c0", build, "r4", "replace", "r3"), cites: ["s0", "s1"] };
  const later = (await judge([replacement], [first, middle, split], changed)).plan;
  const rows = [attempt("a", [first], 1), attempt("b", [middle], 0), attempt("c", [split], 0)];
  expect(project([...rows, attempt("d", [later], 1)])).toMatchObject({
    missed: { errors: 1, denominator: 3 }, unknown: 0,
  });
});

it("keeps a closed phase separate from two new requirements on the same sources", async () => {
  const first = (await initial()).plan;
  const next = (await judge([obligation("c0", build, "r1"), obligation("c2", other, "r2")],
    [first], { ...work, phase: "verify" })).plan;
  expect(project([attempt("b", [next], 3), attempt("a", [first], 0)])).toMatchObject({
    missed: { errors: 1, denominator: 3 }, unknown: 0,
  });
});

it("rejects a split atomically if one child has no ground", async () => {
  const first = (await initial()).plan;
  const bad = (await judge([children[0]!, obligation("c2", "absent", "r3", "split", "r1")], [first])).plan;
  expect(project([attempt("a", [first], 0), attempt("b", [bad], 3)])).toMatchObject({
    missed: { errors: 1, denominator: 1 }, unknown: 2,
  });
});

it("preserves distinct IDs for independent grounds sharing one method", async () => {
  const plan = (await judge([obligation("c0", build, "r90"), obligation("c0", other, "r92")])).plan;
  expect(score([plan])).toEqual([2, 2, {}]);
  expect(score([plan], "implementation")).toEqual([0, 2, {}]);
});

it("does not resolve an explicitly open continuation from an earlier hit", async () => {
  const first = (await initial()).plan;
  const next = (await judge([obligation("c0", build, "r1", "continue", "r1")], [first])).plan;
  const b = row("", "b");
  assessIntentTasks(b, [next], false);
  const result = project([attempt("a", [first], 1), b]);
  expect(result.missed.denominator).toBe(0);
  expect(result.unknownReasons["phase not closed"]).toBeGreaterThan(0);
});

// Round 9, revision 4. Both builtins reached the same request. The execution
// selector in judge() deliberately picks nothing. Only independent needs count.
async function mixedPlans(mode: string, change: Partial<SemanticSnapshot> = {}, includeCheck = false) {
  return Promise.all(["src", "skills", "test", ...(includeCheck ? ["check"] : [])].map(async unitId => {
    const snapshot: SemanticSnapshot = {
      ...raw, revision: 4, phase: "edit", unitId, taskId: "host-4-" + unitId,
      authority: sha256Of(unitId), ...(mode === "forbidden" ? {} : { sharedAuthority: sha256Of("root") }),
      sources: work.sources,
      candidates: raw.candidates.map(c => ({ ...c, scope: "builtin" })),
      ...(unitId === "test" ? change : {}),
    };
    if (unitId === "check") return (await judge([], [], { ...snapshot, phase: "verify" }, "no_match")).plan;
    const groups = [obligation(unitId === "test" ? "c1" : "c0", build, "r1")];
    if (unitId === "src") groups.push(obligation("c0", other, "r2"));
    return (await judge(groups, [], snapshot, mode)).plan;
  }));
}
function mixedCall(plans: Plan[], closed = true, call = "mixed") {
  const actual = row("implementation", call);
  actual.round = 9;
  actual.sources.push(...row("regression-test").sources);
  for (const s of actual.sources) s.scope = "builtin";
  actual.skill_plan = actual.sources.map(s => ({ id: s.id, scope: s.scope, version, rendered_sha256: s.sent_sha256! }));
  assessIntentTasks(actual, plans, closed);
  return actual;
}

it("projects the closed round 9 mixed call without three spurious wrong loads", async () => {
  const plans = await mixedPlans("forbidden");
  for (const closed of [true, false]) {
    const actual = mixedCall(plans, closed);
    expect(actual.skill_tasks!.flatMap(t => t.assessment).filter(f => f.result === "wrong_load")).toHaveLength(3);
    expect(project([actual])).toMatchObject({
      wrong_load: { errors: 0 }, unknown: closed ? 3 : 7,
      unknownReasons: { "legacy forbidden: prohibition or unrelated shared skill": 3 },
    });
  }
});

it("attributes unrelated full deliveries to independent siblings only in the same closed call", async () => {
  const plans = await mixedPlans("unrelated");
  const result = project([mixedCall(plans)]);
  expect(result).toMatchObject({ wrong_load: { errors: 0 }, missed: { errors: 0, denominator: 4 }, unknown: 0 });
  expect(result.cases.flatMap(c => c.findings).filter(f => f.mode === "unrelated"))
    .toEqual(Array(3).fill(expect.objectContaining({ result: "allowed", shared: true })));
  expect(project([mixedCall(plans, false)]).unknown).toBe(7);
  expect(project([mixedCall(plans.slice(0, 2)), mixedCall(plans.slice(2), true, "other")]).wrong_load.errors).toBe(3);
  for (const mode of ["prohibited", "deferred"]) {
    expect(project([mixedCall(await mixedPlans(mode))]).wrong_load.errors).toBe(3);
  }
  for (const change of [{ sharedAuthority: sha256Of("other") }, { cutoff: 6 }, { revision: 5 }]) {
    expect(project([mixedCall(await mixedPlans("unrelated", change))]).wrong_load.errors).toBe(3);
  }
  for (const mismatch of [{ version: sha256Of("other") }, { source: "other" }, { scope: "host" }]) {
    const candidates = raw.candidates.map((c, i) => ({ ...c, scope: "builtin", ...(i ? mismatch : {}) }));
    expect(project([mixedCall(await mixedPlans("unrelated", { candidates }))]).wrong_load.errors).toBe(2);
  }
  const missing = mixedCall(plans);
  missing.sources.pop();
  assessIntentTasks(missing, plans, true);
  expect(project([missing]).missed.errors).toBe(1);
  const damaged = mixedCall(plans);
  damaged.skill_plan![1]!.rendered_sha256 = sha256Of("changed");
  assessIntentTasks(damaged, plans, true);
  expect(project([damaged]).unknown).toBeGreaterThan(0);
});

it("attributes a no_match sibling only when independent owners share its call", async () => {
  const plans = await mixedPlans("unrelated", {}, true);
  const result = project([mixedCall(plans)]);
  expect(result).toMatchObject({ wrong_load: { errors: 0 }, unknown: 0 });
  const check = result.cases.find(c => c.semantic?.binding?.unitId === "check");
  expect(check?.findings).toEqual(Array(2).fill(expect.objectContaining({
    mode: "unrelated", result: "allowed", shared: true,
  })));
  expect(project([mixedCall(plans.slice(-1))]).wrong_load.errors).toBe(2);
});

it("keeps #519 shared loads uncertain in portable snapshots and reports a missing phase receipt", async () => {
  const { makeEnv, write } = await import("./helpers.js");
  const { collectSnapshot, compareSnapshots } = await import("../src/eval-portable.js");
  const env = makeEnv();
  try {
    const p = env.project();
    const dir = join(p.paths.runs, "r");
    write(join(dir, "state.json"), JSON.stringify({ run_id: "r", wakes: [], ended_at: "2026-01-01" }));
    const call = mixedCall(await mixedPlans("forbidden"));
    appendContextCall(dir, call);
    const collect = () => collectSnapshot(p, "1.0.0", { entries: [], corrupt: false });
    const open = collect();
    expect(open.summary.unknownReasons["phase not closed"]).toBe(4);
    closeIntentCall(dir, call);
    const closed = collect();
    expect(closed.summary.unknownReasons).toEqual({ "legacy forbidden: prohibition or unrelated shared skill": 3 });
    expect(closed.summary.wrong_load.rate).toBeNull();
    const trace = traceSkillMetric([{ id: "r", runDir: dir }], "wrong_load");
    expect(trace.unknownReasons).toEqual(closed.summary.unknownReasons);
    expect(trace.items.map(i => i.sample)).toEqual(expect.arrayContaining(closed.samples));
    expect(new Set(trace.items.map(i => i.id)).size).toBe(7);
    expect(compareSnapshots(open, closed).pairs).toHaveLength(7);
  } finally {
    env.cleanup();
  }
});

it.each(["unrelated", "prohibited", "deferred"])("traces %s from the scored cohort to the frozen unit and request", async mode => {
  const runDir = mkdtempSync(join(tmpdir(), "eval-trace-"));
  try {
    const runs = [{ id: "r", runDir }];
    const actual = mixedCall(await mixedPlans(mode), true, "private-call");
    appendContextCall(runDir, actual);
    const open = traceSkillMetric(runs, "missed");
    expect(open.denominator).toBe(0);
    expect(open.items.some(i => i.reasons.includes("phase not closed"))).toBe(true);
    closeIntentCall(runDir, actual);
    const before = readdirSync(runDir).map(file => readFileSync(join(runDir, file), "utf8"));
    const metric = traceSkillMetric(runs, "wrong_load");
    const shared = mode === "unrelated";
    expect(metric).toMatchObject({ numerator: shared ? 0 : 3, denominator: 3, unknown: 0 });
    expect(metric.items.filter(i => i.exclusion === "outside metric")).toHaveLength(4);
    const item = metric.items.find(i => i.denominator)!;
    const single = traceSkillMetric(runs, "wrong_load", item.id);
    expect(single.items).toEqual([item]);
    expect(item).toMatchObject({
      sample: { mode, result: shared ? "allowed" : "wrong_load" },
      revision: 4, phase: "edit", rules: 1,
      sharedUnits: shared ? expect.arrayContaining([expect.any(String)]) : [],
      expectation: {
        sources: expect.arrayContaining([expect.objectContaining({ ref: "s0", cited: true })]),
        receipts: expect.arrayContaining([expect.objectContaining({ purpose: "evaluate" })]),
      },
      receipts: [{ round: 9, request: actual.request_sha256, modelUse: "unknown",
        boundary: { closed: true }, sent: [expect.objectContaining({ version, sent: "full", sha256: expect.any(String) })] }],
    });
    expect(JSON.stringify(metric)).not.toMatch(/private-call|private-ticket|implementation|regression-test|developer--2/);
    expect(readdirSync(runDir).map(file => readFileSync(join(runDir, file), "utf8"))).toEqual(before);
  } finally {
    rmSync(runDir, { recursive: true });
  }
});

it("traces mismatched versions and missing evidence without inferring expectations", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "eval-version-"));
  try {
    const runs = [{ id: "r", runDir }, { id: "absent" }];
    const actual = mixedCall(await mixedPlans("unrelated"));
    actual.sources[0]!.version = sha256Of("wrong");
    appendContextCall(runDir, actual);
    closeIntentCall(runDir, actual);
    appendContextCall(runDir, row("implementation", "unbound"));
    const metric = traceSkillMetric(runs, "coverage");
    expect(metric.denominator).toBe(9);
    expect(metric.unknown).toBeGreaterThan(2);
    expect(metric.items.flatMap(i => i.reasons)).toEqual(expect.arrayContaining(["missing expectations", "missing records"]));
    expect(metric.items).toContainEqual(expect.objectContaining({
      sample: expect.objectContaining({ result: "unknown" }),
      receipts: [expect.objectContaining({ sent: [expect.objectContaining({ version: sha256Of("wrong"), versionComparison: "different" })] })],
    }));
  } finally {
    rmSync(runDir, { recursive: true });
  }
});
