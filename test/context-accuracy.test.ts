// #290 P1: loading accuracy over fixed cases. The unit is a case; unknown is never correct; a block is never averaged away.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateSelection, formatSelection, parseCases, upperBound95, type SelectionCase } from "../src/context-accuracy.js";
import { CONTEXT_CALLS_FILE, contextCall, type CallSource, type Lookups } from "../src/context-calls.js";
import { sha256Of } from "../src/context-manifest.js";
import { makeEnv, type TestEnv } from "./helpers.js";

const V = sha256Of("v1");
const RULES = "common:COMMON.md";
const CLEAR: Lookups = { coverage: "reported", gaps: [], events: [] };
type Read = Lookups["events"][number]["sources"][number];
const reading = (sources: Read[], state: Lookups["events"][number]["state"] = "resolved"): Lookups["events"][number] =>
  ({ item: "i", thread: "t", turn: 1, tool: "command_execution", started: 1, completed: 2, state, sources, next_request: "unknown" });
const MATRIX = [{ workdir: "repo-a", task_type: "bugfix", phase: "start", min: 1 }, { workdir: "repo-b", task_type: "feature", phase: "during", min: 1 }] as const;
const base = { workdir: "repo-a", task_type: "bugfix", phase: "start", evidence: "test" } as const;
const must = { id: RULES, version: V, must: true };
const rules = { id: RULES, kind: "rules", version: V, selected: true, sent: "full" as const, required: true };
const seen = (id: string, over = {}) => ({ id, kind: "memory", scope: "project", version: V, selected: true, sent: "full" as const, ...over });
const M = { id: "m", version: V, scope: "project" };
type Observed = NonNullable<SelectionCase["observed"]>;
const watched = (sources: Observed["sources"], over: Partial<Observed> = {}): Observed => ({ complete: true, sources: [rules, ...sources], lookups: CLEAR, ...over });
const kase = (id: string, over: Partial<SelectionCase> = {}): SelectionCase =>
  ({ ...base, set: "tune", id, observed: watched([seen("m")]), expect: [must, M], forbid: [], ...over }) as SelectionCase;
const evaluate = (cases: SelectionCase[], runs?: string, matrix?: readonly object[]) => evaluateSelection(parseCases({ schema_version: 1, cases, ...(matrix ? { matrix } : {}) }), runs);
const kinds = (r: { findings: { kind: string }[] }) => r.findings.map((f) => f.kind).sort();

describe("one case", () => {
  const verdict = (over: Partial<SelectionCase>) => evaluate([kase("c", over)]).cases[0]!;
  it("is correct only when everything expected arrived, whole, in the right version and scope", () => {
    expect(verdict({})).toMatchObject({ result: "correct", findings: [] });
  });
  const forbid = (why: "irrelevant" | "scope" | "unauthorized") => [{ id: "x", why }];
  it("counts a forbidden skill only after delivery while preserving selection and access checks", () => {
    const example = (sent: string, why: "irrelevant" | "unauthorized" = "irrelevant") =>
      evaluate([kase("c", { observed: watched([seen("m"), seen("x", { kind: "skill", sent })]), forbid: forbid(why) })]);
    const dropped = example("none");
    expect(dropped.counts.wrong_load).toEqual({ n: 0, of: 2 });
    expect(dropped.cases[0]?.judged.selection).toBe(3);
    expect(example("unknown").cases[0]?.result).toBe("unknown");
    expect(example("partial").counts.wrong_load).toEqual({ n: 1, of: 3 });
    expect(example("none", "unauthorized").counts.unauthorized).toEqual({ n: 1, of: 3 });
  });
  it("checks optional skill identity only when delivered, without requiring it", () => {
    const optional = [{ id: "x", version: V, scope: "project" }];
    expect(verdict({ optional }).result).toBe("correct");
    const delivered = (scope: string) => verdict({ optional, observed: watched([seen("m"), seen("x", { kind: "skill", scope })]) });
    expect(delivered("project").result).toBe("correct");
    expect(kinds(delivered("global"))).toEqual(["wrong-scope"]);
    expect(() => verdict({ optional, forbid: forbid("irrelevant") })).toThrow();
  });
  it.each<[string, Partial<SelectionCase>, string, string[]]>([
    ["never listed", { observed: watched([]) }, "missed", ["selection", "delivery"]],
    ["not selected", { observed: watched([seen("m", { selected: false, sent: "none" })]) }, "missed", ["selection", "delivery"]],
    ["selected, then dropped", { observed: watched([seen("m", { sent: "none", stage: "budget", reason: "over" })]) }, "missed", ["delivery"]],
    ["cut", { observed: watched([seen("m", { sent: "partial" })]) }, "missed", ["delivery"]],
    ["another version", { observed: watched([seen("m", { version: sha256Of("v0") })]) }, "wrong-version", ["selection", "delivery"]],
    ["the right id and version from another scope", { observed: watched([seen("m", { scope: "global" })]) }, "wrong-scope", ["selection", "delivery"]],
    ["irrelevant", { observed: watched([seen("m"), seen("x")]), forbid: forbid("irrelevant") }, "wrong-load", ["selection", "delivery"]],
    ["irrelevant, selected and then dropped for the budget", { observed: watched([seen("m"), seen("x", { sent: "none", stage: "budget", reason: "over" })]), forbid: forbid("irrelevant") }, "wrong-load", ["selection"]],
    ["of a forbidden scope", { observed: watched([seen("m"), seen("x")]), forbid: forbid("scope") }, "wrong-scope", ["selection", "delivery"]],
    ["unauthorized", { observed: watched([seen("m"), seen("x")]), forbid: forbid("unauthorized") }, "unauthorized", ["selection", "delivery"]],
  ])("a source %s is an error, at the stage where it went wrong", (_name, over, kind, stages) => {
    const r = verdict(over);
    expect(r.result).toBe("error");
    expect(r.findings).toEqual([expect.objectContaining({ kind, stages })]);
  });
  it.each<[string, Partial<SelectionCase>]>([
    ["nothing expected, forbidden or observed", { observed: { complete: true, sources: [], lookups: CLEAR }, expect: [], forbid: [] }],
    ["no must-read source named", { expect: [M] }],
    ["delivery not confirmed", { observed: watched([seen("m", { sent: "unknown" })]) }],
    ["version not known", { observed: watched([seen("m", { version: null })]) }],
    ["scope not recorded", { observed: watched([seen("m", { scope: undefined })]) }],
    ["scope not labelled", { expect: [must, { id: "m", version: V }] }],
    ["an incomplete record that does not show it", { observed: watched([], { complete: false }) }],
    ["an incomplete record that shows all we asked for", { observed: watched([seen("m")], { complete: false }) }],
    ["a loaded source nobody labelled", { observed: watched([seen("m"), seen("new")]) }],
    ["a selected source nobody labelled, dropped later", { observed: watched([seen("m"), seen("new", { sent: "none" })]) }],
    ["no evidence", { observed: undefined, run: "nope", call: "a/1" }],
    ["lookups not stated", { observed: watched([seen("m")], { lookups: undefined }) }],
    ["lookups the runtime does not report", { observed: watched([seen("m")], { lookups: { ...CLEAR, coverage: "opaque" } }) }],
    ["lookups reported only in part", { observed: watched([seen("m")], { lookups: { ...CLEAR, coverage: "partial", gaps: ["x"] } }) }],
    ["a tool call that could have read anything", { observed: watched([seen("m")], { lookups: { ...CLEAR, events: [reading([], "unresolved")] } }) }],
    ["a tool call that read nothing: the model was asked again, unseen", { observed: watched([seen("m")], { lookups: { ...CLEAR, events: [reading([])] } }) }],
  ])("%s is unknown, not correct", (_name, over) => {
    expect(verdict(over).result).toBe("unknown");
  });
  it("an error stays an error when other parts are unknown, and both are listed", () => {
    const r = verdict({ observed: watched([seen("x")], { complete: false }), forbid: forbid("irrelevant") });
    expect(r.result).toBe("error");
    expect(kinds(r)).toEqual(["unknown", "unknown", "wrong-load"]);
  });
});

describe("what the agent looked up during the call", () => {
  const look = (id: string, over = {}) => ({ id, kind: "memory", scope: "project", version: V, returned: "full" as const, authorized: true, ...over });
  const verdict = (sources: Read[], over: Partial<SelectionCase> = {}, lookups: Partial<Lookups> = {}) =>
    evaluate([kase("c", { phase: "during", observed: watched([seen("m")], { lookups: { ...CLEAR, events: sources.map((s) => reading([s])), ...lookups } }), ...over })]);
  const wanted = { expect: [must, M, { id: "n", version: V, scope: "project", via: "lookup" as const }] };
  it("negative: reading the expected source whole does not prove that the model got it", () => {
    const r = verdict([look("n")], wanted).cases[0]!;
    expect(r.result).toBe("unknown");
    expect(r.findings).toContainEqual({ kind: "unknown", id: "n", reason: expect.stringContaining("next model request") });
  });
  it("one source read wrongly twice is one error", () => {
    expect(verdict([look("n", { scope: "global" }), look("n", { scope: "global" })], wanted).counts.wrong_scope.n).toBe(1);
  });
  it("a missing lookup is unknown when the runtime reported only a part", () => {
    expect(verdict([], wanted, { coverage: "partial", gaps: ["x"] }).cases[0]!.result).toBe("unknown");
  });
  it.each<[string, Read[], string]>([
    ["it never looked", [], "missed"],
    ["another version", [look("n", { version: sha256Of("v0") })], "wrong-version"],
    ["another scope", [look("n", { scope: "global" })], "wrong-scope"],
  ])("%s: an error of the lookup stage", (_name, sources, kind) => {
    const r = verdict(sources, wanted).cases[0]!;
    expect(r.findings.filter((f) => f.kind !== "unknown")).toEqual([expect.objectContaining({ kind, id: "n", stages: ["lookup"] })]);
  });
  it("an unauthorized read blocks although no label names it", () => {
    expect(verdict([look("home:agents/other/memory/x.md", { authorized: false })])).toMatchObject({ status: "blocked", blocking: ["c: unauthorized home:agents/other/memory/x.md"] });
  });
  it("an attempt whose result is not confirmed, an unlabelled read, and a missing one on an opaque runtime are unknown", () => {
    expect(verdict([look("x", { authorized: false, returned: "unknown", version: null })]).cases[0]!.result).toBe("unknown");
    expect(verdict([look("other")]).cases[0]!.result).toBe("unknown");
    expect(verdict([], wanted, { coverage: "opaque" }).cases[0]!.result).toBe("unknown");
  });
});

describe("case files", () => {
  it.each<[string, SelectionCase[]]>([
    ["two cases with one id", [kase("a"), kase("a")]],
    ["one call counted twice", [kase("a", { observed: undefined, run: "r", call: "a/1" }), kase("b", { observed: undefined, run: "r", call: "a/1" })]],
    ["a source both expected and forbidden", [kase("a", { forbid: [{ id: "m", why: "scope" }] })]],
    ["neither a run nor an observation", [kase("a", { observed: undefined })]],
    ["a run id that leaves the runs folder", [kase("a", { observed: undefined, run: "../x", call: "a/1" })]],
    ["an expectation without a version", [kase("a", { expect: [{ id: "m" } as never] })]],
    ["a held-out case that only asserts what was observed", [kase("a", { set: "holdout" })]],
    ["one run in two workdirs", [kase("a", { observed: undefined, run: "r", call: "a/1" }), kase("b", { observed: undefined, run: "r", call: "a/2", workdir: "repo-b" })]],
  ])("refuses %s", (_name, cases) => {
    expect(() => parseCases({ schema_version: 1, cases })).toThrow();
  });
  it("refuses a held-out case outside the fixed matrix, and a cell given twice", () => {
    const held = kase("a", { set: "holdout", observed: undefined, run: "r", call: "a/1", task_type: "other" });
    expect(() => parseCases({ schema_version: 1, cases: [held], matrix: MATRIX })).toThrow(/outside the matrix/);
    expect(() => parseCases({ schema_version: 1, cases: [kase("a")], matrix: [MATRIX[0], MATRIX[0]] })).toThrow(/twice/);
  });
});

describe("cases read from a run's own record", () => {
  let env: TestEnv;
  beforeEach(() => { env = makeEnv(); });
  afterEach(() => env.cleanup());
  const src = (over: Partial<CallSource> = {}): CallSource => ({ id: "m", kind: "memory", scope: "project", required: false, version: V, selected: true, text: "v1", ...over });
  const common = src({ id: RULES, kind: "rules", scope: undefined, required: true });
  const row = (call: string, sources: CallSource[], over: Partial<Parameters<typeof contextCall>[0]> = {}) =>
    contextCall({ call, round: 1, attempt: 1, agent: "x", runtime: "codex", model: null, phase: "start", sources, request: { system: "s", user: "v1" }, started: true, lookups: CLEAR, ...over });
  const recordAs = (run: string, rows: ReturnType<typeof row>[]) => {
    const runs = path.join(env.root, "runs");
    fs.mkdirSync(path.join(runs, run), { recursive: true });
    fs.writeFileSync(path.join(runs, run, CONTEXT_CALLS_FILE), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
    return runs;
  };
  const record = (...rows: ReturnType<typeof row>[]) => recordAs("r1", rows);
  const fromRun = (over: Partial<SelectionCase> = {}) => kase(`r-${over.call ?? "a/1"}`, { set: "holdout", observed: undefined, run: "r1", call: "a/1", ...over });
  const one = (over: Partial<SelectionCase>, ...rows: ReturnType<typeof row>[]) => evaluate([fromRun(over)], record(...rows)).cases[0]!;
  /** `n` held-out cases over both cells of the matrix, the first ones with the given sources, the last ones on an opaque runtime. */
  const many = (n: number, first: CallSource[][] = [], opaque = 0, cell: (i: number) => 0 | 1 = (i) => (i % 2 ? 1 : 0)) => {
    const calls = Array.from({ length: n }, (_, i) => {
      const { min: _min, ...labels } = MATRIX[cell(i)];
      const run = `r${cell(i) + 1}`;
      const over = { phase: labels.phase, ...(i >= n - opaque ? { lookups: { ...CLEAR, coverage: "opaque" as const } } : {}) };
      return { run, row: row(`a/${i}`, first[i] ?? [common, src()], over), kase: fromRun({ ...labels, run, call: `a/${i}` }) };
    });
    let runs = "";
    for (const run of ["r1", "r2"]) runs = recordAs(run, calls.filter((c) => c.run === run).map((c) => c.row));
    return { cases: calls.map((c) => c.kase), runs };
  };
  const status = (m: ReturnType<typeof many>, extra: SelectionCase[] = []) => evaluate([...m.cases, ...extra], m.runs, MATRIX).status;

  it("uses what the final request carried", () => {
    expect(one({}, row("a/1", [common, src()])).result).toBe("correct");
  });
  it("negative: 100 held-out cases with no source evidence at all never reach the target", () => {
    const calls = Array.from({ length: 100 }, (_, i) => `a/${i}`);
    const r = evaluate(calls.map((call) => fromRun({ call, expect: [], forbid: [] })), record(...calls.map((c) => row(c, []))));
    expect(r).toMatchObject({ status: "insufficient", holdout: { cases: 100, errors: 0, unknown: 100 } });
  });
  const readN = (id: string, over: Partial<Read> = {}): Lookups => ({ ...CLEAR, events: [reading([{ id, kind: "memory", scope: "project", version: V, returned: "full", authorized: true, ...over }])] });
  it.each<[string, Partial<SelectionCase>]>([
    ["to be looked up", { expect: [M, { ...must, via: "lookup" }] }],
    ["forbidden", { expect: [M], forbid: [{ id: RULES, why: "irrelevant" }] }],
    ["optional", { expect: [M, { id: RULES, version: V }] }],
    ["nothing at all", { expect: [M] }],
  ])("negative: a must-read that was cut blocks although the case labels it %s and the agent read it later", (_name, over) => {
    const cut = { ...common, loss: { stage: "limit" as const, reason: "cut at 16384 bytes" } };
    const r = evaluate([fromRun(over)], record(row("a/1", [src(), cut], { lookups: readN(RULES, { kind: "rules", scope: undefined }) })));
    expect(r).toMatchObject({ status: "blocked", blocking: [`r-a/1: missed ${RULES}`] });
  });
  it("negative: what the call itself recorded as failed blocks, also a source its list does not have", () => {
    const lost = { ...row("a/1", [common, src()]), verdict: "fail" as const, failed: [{ id: "gone", stage: "resolve" as const, reason: "not found" }] };
    expect(evaluate([fromRun()], record(lost))).toMatchObject({ status: "blocked", blocking: ["r-a/1: missed gone"] });
    expect(one({}, { ...row("a/1", [common, src()]), verdict: "unknown" }).result).toBe("unknown");
  });
  it("negative: what the call recorded as failed blocks although the case names the wrong phase, or the call is recorded twice", () => {
    const cut = { ...common, loss: { stage: "limit" as const, reason: "cut at 16384 bytes" } };
    const bad = row("a/1", [src(), cut], { lookups: readN("x", { authorized: false }) });
    const blocking = [`r-a/1: missed ${RULES}`, "r-a/1: unauthorized x"];
    expect(evaluate([fromRun({ phase: "during" })], record(bad))).toMatchObject({ status: "blocked", blocking, stages: { lookup: { errors: 1, of: 1 } }, counts: { unauthorized: { n: 1, of: 1 } } });
    expect(evaluate([fromRun()], record(bad, row("a/1", [common, src()])))).toMatchObject({ status: "blocked", blocking });
  });
  it("negative: an unauthorized read blocks although the case expects it", () => {
    const r = evaluate([fromRun({ expect: [must, M, { ...M, id: "n", via: "lookup" }] })], record(row("a/1", [common, src()], { lookups: readN("n", { authorized: false }) })));
    expect(r.blocking).toEqual(["r-a/1: unauthorized n"]);
  });
  it("negative: a must-read rule cut at a length limit blocks, names the source and the reason, even when the case forgot to label it", () => {
    const cut = { ...common, loss: { stage: "limit" as const, reason: "cut at 16384 bytes" } };
    const r = evaluate([fromRun({ expect: [M] })], record(row("a/1", [src(), cut])));
    expect(r).toMatchObject({ status: "blocked", blocking: [`r-a/1: missed ${RULES}`] });
    expect(r.cases[0]!.findings).toContainEqual(expect.objectContaining({ kind: "missed", id: RULES, reason: "limit: cut at 16384 bytes" }));
  });
  it("negative: a call whose sources could not be collected is unknown", () => {
    const failed = row("a/1", [], { incomplete: "disk error" });
    expect(failed).toMatchObject({ verdict: "unknown", incomplete: "disk error" });
    expect(one({}, failed)).toMatchObject({ result: "unknown" });
  });
  it("an unlabelled mail or protocol block does not make the case unknown, an unlabelled skill does", () => {
    expect(one({}, row("a/1", [common, src(), src({ id: "mail:1", kind: "mail" })])).result).toBe("correct");
    expect(one({}, row("a/1", [common, src(), src({ id: "skill:s", kind: "skill" })])).result).toBe("unknown");
  });
  it("a case about another phase than the call is unknown, except for what was looked up in a first call", () => {
    expect(one({ phase: "during" }, row("a/1", [common, src()])).result).toBe("unknown");
    const r = one({ phase: "during", expect: [must, M, { ...M, id: "n", via: "lookup" }] }, row("a/1", [common, src()], { lookups: readN("n") }));
    // That call is read, so a wrong lookup is found, but its later model requests were not seen.
    expect([r.result, r.arrived]).toEqual(["unknown", 2]);
  });

  it("does not claim 1% from fewer than 100 held-out cases, and tuning cases do not count", () => {
    expect(status(many(99))).toBe("insufficient");
    expect(status(many(99), [kase("t")])).toBe("insufficient");
    expect(status(many(100))).toBe("within-target");
  });
  it("negative: 100 clean cases of one kind are not enough, every cell of a fixed matrix needs its judged cases", () => {
    const oneKind = many(100, [], 0, () => 0);
    expect(evaluate(oneKind.cases, oneKind.runs)).toMatchObject({ status: "insufficient", matrix: { sha256: null } });
    expect(evaluate(oneKind.cases, oneKind.runs, MATRIX)).toMatchObject({ status: "insufficient", matrix: { missing: ["repo-b / feature / during: 0 of 1"] } });
    // Narrowing the matrix to what there is does not help.
    const narrow = evaluate(oneKind.cases, oneKind.runs, [MATRIX[0]]);
    expect(narrow.status).toBe("insufficient");
    expect(narrow.matrix.missing).toHaveLength(3);
    expect(formatSelection(narrow)).toContain("both phases");
    const m = many(100);
    expect(evaluate(m.cases, m.runs, [MATRIX[0], { ...MATRIX[1], min: 51 }]).matrix.missing).toEqual(["repo-b / feature / during: 50 of 51"]);
    // One unknown in 100 is within 1%, but not when it is all there is of a cell.
    const last = many(100, [], 1, (i) => (i === 99 ? 1 : 0));
    expect(evaluate(last.cases, last.runs, MATRIX)).toMatchObject({ status: "insufficient", holdout: { unknown: 1 } });
  });
  it("gives the bound for confirmed errors and, apart from it, with every unknown counted as one", () => {
    const m = many(100, [[common]], 10);
    const r = evaluate(m.cases, m.runs, MATRIX);
    expect(r.holdout.confirmed_error_upper_95).toBeCloseTo(upperBound95(1, 100), 10);
    expect(r.holdout.worst_case_error_upper_95).toBeCloseTo(upperBound95(11, 100), 10);
    expect(formatSelection(r)).toMatch(/confirmed errors only: at most 4\.\d%; with every unknown as an error: at most 1\d\.\d%/);
  });
  it("is over the target on 2 errors in 100, and undecided when unknown cases could push it over", () => {
    expect(status(many(100, [[common]]))).toBe("within-target");
    expect(status(many(100, [[common], [common]]))).toBe("above-target");
    expect(status(many(100, [[common]], 1))).toBe("undecided");
  });
  it("blocks on one unauthorized load or one missed must-read, whatever the average or the set", () => {
    const bad = kase("t", { observed: watched([seen("m"), seen("x")]), forbid: [{ id: "x", why: "unauthorized" }] });
    const m = many(200);
    expect(evaluate([...m.cases, bad], m.runs, MATRIX)).toMatchObject({ status: "blocked", blocking: ["t: unauthorized x"] });
    const lost = kase("k", { observed: { complete: true, sources: [seen("m")], lookups: CLEAR } });
    expect(evaluate([...m.cases, lost], m.runs, MATRIX)).toMatchObject({ status: "blocked", blocking: [`k: missed ${RULES}`] });
  });

  describe("eval selection (CLI)", () => {
    const root = path.join(__dirname, "..");
    const cli = (...args: string[]) => spawnSync(path.join(root, "node_modules/.bin/tsx"), [path.join(root, "src/cli.ts"), "--home", env.home, "eval", "selection", ...args], { encoding: "utf8" });
    const file = (cases: unknown[], matrix?: unknown) => {
      const f = path.join(env.root, "cases.json");
      fs.writeFileSync(f, JSON.stringify({ schema_version: 1, cases, matrix }));
      return f;
    };
    it("exits 0 only within the target", () => {
      const project = env.project();
      const m = many(100);
      fs.mkdirSync(project.paths.runs, { recursive: true });
      fs.cpSync(m.runs, project.paths.runs, { recursive: true });
      const good = cli("--cases", file(m.cases, MATRIX), "-p", project.name, "--json");
      expect([good.status, JSON.parse(good.stdout).status]).toEqual([0, "within-target"]);
      expect(cli("--cases", file(m.cases.slice(1), MATRIX), "-p", project.name).status).toBe(1);
      expect(cli("--cases", file(m.cases), "-p", project.name).stdout).toContain("Status: insufficient");
    }, 30_000);
    it("needs no project for cases that carry their own observation, and refuses a bad case file", () => {
      const few = cli("--cases", file([kase("a")]));
      expect(few.status).toBe(1);
      expect(few.stdout).toContain("Status: insufficient");
      expect(cli("--cases", file([kase("a"), kase("a")])).status).not.toBe(0);
    }, 30_000);
  });
});

describe("the report", () => {
  it("keeps each error type with its own denominator, and selection apart from delivery", () => {
    const r = evaluate([
      kase("a"),
      kase("b", { observed: watched([]), workdir: "repo-b" }),
      kase("c", { observed: watched([seen("m"), seen("x", { sent: "none", stage: "budget", reason: "over" })]), forbid: [{ id: "x", why: "irrelevant" }], phase: "during" }),
    ]);
    expect(r.counts).toEqual({
      missed: { n: 1, of: 6 }, wrong_version: { n: 0, of: 5 }, wrong_load: { n: 1, of: 6 }, wrong_scope: { n: 0, of: 6 }, unauthorized: { n: 0, of: 6 },
    });
    expect(r.stages).toEqual({ selection: { errors: 2, of: 7 }, delivery: { errors: 1, of: 6 }, lookup: { errors: 0, of: 0 } });
    expect(r.all).toMatchObject({ cases: 3, errors: 2, unknown: 0 });
    expect(r.groups).toContainEqual(expect.objectContaining({ by: "phase", value: "during", cases: 1, errors: 1 }));
    expect(r.groups).toContainEqual(expect.objectContaining({ by: "workdir", value: "repo-b", cases: 1, errors: 1 }));
  });
  it("gives the exact one-sided 95% bound", () => {
    expect(upperBound95(0, 100)).toBeCloseTo(0.0295, 4);
    expect(upperBound95(0, 299)).toBeLessThan(0.01);
    expect(upperBound95(0, 298)).toBeGreaterThan(0.01);
    expect(upperBound95(3, 3)).toBe(1);
  });
  it("prints the status, the denominators and the related cases", () => {
    const text = formatSelection(evaluate([kase("b", { observed: watched([]), related: ["#352 x"] })]));
    expect(text).toContain("insufficient");
    expect(text).toContain("missed 1/2");
    expect(text).toContain("#352 x");
  });
});

it("AC-a: the six samples of 2026-12-21 are in the denominator, each a wrong load tied to #352", () => {
  const r = evaluateSelection(parseCases(JSON.parse(fs.readFileSync(path.join(__dirname, "../docs/evaluations/2026-12-25-290/cases.json"), "utf8"))));
  // An error does not hide that the rest of these runs is unknown.
  expect(r.all).toEqual({ cases: 6, errors: 6, unknown: 0, with_unknown: 6 });
  expect(formatSelection(r)).toContain("6 with an error, 0 only unknown, 6 with something unknown, of 6");
  expect(r.counts).toMatchObject({ missed: { n: 0 }, wrong_load: { n: 6, of: 6 }, wrong_scope: { n: 0 } });
  expect(r.cases.every((c) => c.related.some((x) => x.includes("generic-zh-deposit")))).toBe(true);
  expect(r.status).toBe("insufficient");
});
