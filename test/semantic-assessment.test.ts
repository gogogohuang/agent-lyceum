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
