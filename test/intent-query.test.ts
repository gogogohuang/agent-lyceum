import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  appendContextCall,
  assessIntentTasks,
  closeIntentCall,
  contextCall,
  type ContextCall,
} from "../src/context-calls.js";
import { buildContextAudit, formatContextAudit } from "../src/eval-context.js";
import type { EvalRun } from "../src/eval-metrics.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());
const version = "a".repeat(64);
function plan(
  taskId: string,
  mode: "required" | "forbidden" = "required",
): NonNullable<ContextCall["skill_expectation"]> {
  return {
    version: 1,
    at: "2026-12-27T00:00:00Z",
    role: "worker",
    groups: [{ basis: "method", mode, ids: ["skill:method"] }],
    intent: {
      rules: 1,
      fingerprint: version,
      revision: 1,
      cutoff: 2,
      runId: "r",
      instanceId: "worker",
      taskId,
      unitId: taskId,
      phase: "edit",
      runtime: "codex",
      dispatch: "valid",
      scope: "approved",
      action: "write-product",
      sourceId: "ticket",
      sourceVersion: "1",
      pathIds: ["src"],
      deny: [],
      readOnly: false,
      capabilities: [],
      candidates: [{ name: "method", scope: "project", version, authorized: true }],
    },
  };
}
function wake(call: string, plans = [plan("a")], loaded = false, name = "method", scope = "project") {
  const row = contextCall({
    call,
    round: 1,
    agent: "worker",
    attempt: 1,
    phase: "during",
    runtime: "codex",
    model: null,
    sources: loaded
      ? [
          {
            id: "skill:" + name,
            kind: "skill",
            scope,
            version,
            selected: true,
            text: "body",
            required: false,
          },
        ]
      : [],
    request: { system: "", user: "body" },
    started: true,
    lookups: { events: [], coverage: "reported", gaps: [] },
  });
  assessIntentTasks(row, plans, false);
  return row;
}
function fixture() {
  env = makeEnv();
  const project = env.project();
  const runDir = path.join(project.paths.runs, "r");
  fs.mkdirSync(runDir, { recursive: true });
  const run: EvalRun = {
    id: "r",
    clean: true,
    rounds: 1,
    outputTokens: 0,
    wakes: 1,
    failedWakes: 0,
    playbook: "unknown",
    runDir,
    wakeRounds: [{ round: 1, interrupted: false }],
  };
  function add(row: ContextCall, close = true) {
    appendContextCall(runDir, row);
    if (close) closeIntentCall(runDir, row);
  }
  const audit = () => buildContextAudit(project, [run, run]);
  return { add, runDir, audit, query: () => audit().automaticSkills! };
}
it("reads two task outcomes from one real call and its boundary", () => {
  const { add, query } = fixture();
  add(wake("c", [plan("a"), plan("b", "forbidden")], true));
  const report = query();
  expect(report.cases.map((c) => c.gap)).toEqual([undefined, undefined]);
  expect(report.missed).toEqual({ errors: 0, denominator: 1, rate: 0 });
  expect(report.wrong_load).toEqual({ errors: 1, denominator: 1, rate: 1 });
});

it("deduplicates single-task mirrors and replayed receipts across attempts without erasing wrong loads", () => {
  const { add, query } = fixture();
  const first = wake("first");
  add(first);
  add(first);
  add(wake("next", [plan("a")], true));
  add(wake("bad", [plan("b", "forbidden")], true), false);
  add(wake("later", [plan("b", "forbidden")]));
  const report = query();
  expect(report.cases).toHaveLength(2);
  expect(report.cases[0]?.calls?.map((c) => c.call)).toEqual(["first", "next"]);
  expect(report.cases[1]?.calls?.map((c) => c.closed)).toEqual([false, true]);
  expect(report.missed).toEqual({ errors: 0, denominator: 1, rate: 0 });
  expect(report.wrong_load).toEqual({ errors: 1, denominator: 1, rate: 1 });
});

it("retains each review task, instance, revision, cutoff, phase and fallback runtime", () => {
  const { add, query } = fixture();
  add(wake("base"));
  const changes = [
    { instanceId: "worker--2" },
    { revision: 2 },
    { cutoff: 3 },
    { phase: "verify" },
    { runtime: "claude-code" },
    { fingerprint: "f".repeat(64) },
  ];
  for (const [index, change] of changes.entries()) {
    const p = plan("a");
    Object.assign(p.intent!, change);
    const row = wake(String(index), [p]);
    row.agent = p.intent!.instanceId;
    row.runtime = p.intent!.runtime;
    add(row);
  }
  const review = wake("review", [plan("c"), plan("d")]);
  review.purpose = "review";
  add(review);
  const report = query();
  expect(report.missed).toEqual({ errors: 9, denominator: 9, rate: 1 });
  expect(report.cases.map((c) => c.intent)).toEqual([
    plan("a").intent,
    ...changes.map((c) => ({ ...plan("a").intent, ...c })),
    plan("c").intent,
    plan("d").intent,
  ]);
});

it("keeps unresolved, damaged, mismatched and conflicting evidence unknown", () => {
  const { add, query, runDir } = fixture();
  add(wake("open"), false);
  const opaque = wake("opaque", [plan("b")]);
  opaque.runtime_lookups.coverage = "opaque";
  add(opaque);
  const mismatch = wake("mismatch", [plan("c")]);
  mismatch.agent = "worker--2";
  add(mismatch);
  add(wake("conflict", [plan("d")]));
  add(wake("conflict", [plan("d")], true));
  add(wake("e1", [plan("e")]));
  add(wake("e2", [plan("e", "forbidden")]));
  fs.appendFileSync(path.join(runDir, "context-calls.jsonl"), "{\n");
  const report = query();
  expect(report.unknownReasons).toEqual({
    "unreadable record": 1,
    "phase not closed": 1,
    "lookup coverage not reported": 1,
    "intent binding mismatch": 1,
    "conflicting call records": 1,
    "conflicting expectations": 1,
  });
  expect(report.unknown).toBe(6);
  expect(report.missed.rate).toBeNull();
  expect(report.wrong_load.rate).toBeNull();
});

it("uses only the joined receipt and retains lookup timing and source version", () => {
  const { add, query, runDir } = fixture();
  const row = wake("lookup");
  row.runtime_lookups.events.push({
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
        id: "skill:method",
        kind: "skill",
        scope: "project",
        version,
        returned: "full",
        authorized: true,
      },
    ],
  });
  assessIntentTasks(row, [plan("a")], true);
  add(row, false);
  fs.writeFileSync(path.join(runDir, "intent-boundaries.jsonl"), "broken\n");
  expect(query().unknown).toBe(1);
  closeIntentCall(runDir, row);
  expect(query().cases[0]?.calls?.[0]).toMatchObject({
    closed: true,
    through: 2,
    lookups: [{ started: 1, completed: 2, sources: [{ version }] }],
    assessment: [{ result: "satisfied" }],
  });
});

it("keeps a legacy call readable beside one structured call", () => {
  const { add, query } = fixture();
  const legacy = wake("old");
  delete legacy.skill_tasks;
  delete legacy.skill_expectation!.intent;
  legacy.skill_assessment![0]!.result = "missed";
  add(legacy, false);
  add(wake("new"));
  expect(query().missed.denominator).toBe(2);
});

vi.mock("../src/dispatcher.js", () => ({ runTeam: vi.fn() }));
vi.mock("../src/sandbox-invocation.js", () => ({
  invokeWithSandboxChecks: vi.fn(),
}));
it("queries twice without changing the fixture, dispatching or invoking a model and counts one usage sample", async () => {
  const { runTeam } = await import("../src/dispatcher.js");
  const { invokeWithSandboxChecks } = await import("../src/sandbox-invocation.js");
  const { audit, runDir, add } = fixture();
  const row = wake("first/1", [plan("a"), plan("b")]);
  add(row);
  add(row);
  const event = JSON.stringify({
    event: "session_result",
    agent: "worker",
    attempt: "first",
    runtime: "codex",
    model: "test",
    calls: 1,
    ok: true,
    accounting: "attempt",
    usage: {
      inputTokens: 30,
      cacheReadTokens: 10,
      cacheWriteTokens: 0,
      outputTokens: 3,
    },
  });
  fs.writeFileSync(path.join(runDir, "log.jsonl"), event + "\n" + event + "\n");
  function snapshot() {
    return fs
      .readdirSync(env.root, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => {
        const file = path.join(env.root, name);
        const stat = fs.statSync(file);
        return [name, stat.mtimeMs, stat.isFile() ? fs.readFileSync(file, "base64") : null];
      });
  }
  const before = snapshot();
  const report = audit();
  expect(audit()).toEqual(report);
  expect(formatContextAudit(report)).toContain("missed 2/2");
  expect(report.sessions?.[0]?.history.timeline.map((r) => r.usage.inputTokens)).toEqual([30]);
  expect(snapshot()).toEqual(before);
  expect(runTeam).not.toHaveBeenCalled();
  expect(invokeWithSandboxChecks).not.toHaveBeenCalled();
});

it("keeps all affected tasks unknown when a replay adds a second binding", () => {
  const { add, query } = fixture();
  add(wake("same"));
  add(wake("same", [plan("a"), plan("b")]));
  expect(query().unknownReasons).toEqual({ "conflicting call records": 2 });
});

it("keeps standalone scoring aligned with the query even on duplicate task entries", async () => {
  const { dailySkills } = await import("../src/skill-assessment.js");
  const { readContextCalls } = await import("../src/context-calls.js");
  const { add, runDir, query } = fixture();
  const row = wake("a", [plan("a"), plan("a"), plan("b")]);
  add(row);
  add(row);
  add(wake("b", [plan("a")], true));
  const records = [{ id: "r", ...readContextCalls(runDir) }];
  expect(dailySkills(records)).toEqual(query());
  expect(query().missed).toEqual({ errors: 1, denominator: 2, rate: 0.5 });
});

it("round trips independent expectations from a parsed contract with two units", async () => {
  const { parseTaskIntent } = await import("../src/intent-contract.js");
  const { freezeIntentExpectation } = await import("../src/intent-expectation.js");
  const { add, query } = fixture();
  const request = "更新Makefile與Dockerfile，禁止改測試";
  const deny = ["write-test" as const];
  const allow = ["Makefile", "Dockerfile"];
  const paths = allow.map((value, i) => ({ value, id: String(i), sourceId: "ticket", kind: "literal" }));
  const units = paths.map((p) => ({
    id: "u" + p.id,
    role: "worker",
    phase: "edit",
    action: "write-product",
    pathIds: [p.id],
    sourceId: "ticket",
    capabilities: [],
  }));
  const contract = {
    version: 1,
    revision: 1,
    readOnly: false,
    deny,
    paths,
    units,
    sources: [{ id: "ticket", version: "v1", quote: request }],
  };
  const intent = {
    request,
    clarifications: [],
    assumptions: [],
    sources: ["ticket"],
    allow,
    exclude: [],
    criteria: [{ id: "A", expected: "updated" }],
    contract,
  };
  const root = parseTaskIntent("## Intent\n" + JSON.stringify(intent), {
    revision: 1,
    at: 1,
    readOnly: false,
    deny,
    sources: [{ id: "ticket", text: request, version: "v1" }],
  });
  if (root.kind !== "root") throw Error("invalid contract");
  const plans = units.map((unit) => {
    const reference = { revision: 1, unitId: unit.id, pathIds: unit.pathIds };
    const binding = {
      ...reference,
      role: unit.role,
      phase: unit.phase,
      readOnly: false,
      runId: "r",
      instanceId: "worker",
      taskId: "task-" + unit.id,
      at: 2,
      fingerprint: root.fingerprint,
    };
    return freezeIntentExpectation({
      root,
      binding,
      reference,
      runtime: "codex",
      scope: "approved",
      candidates: ["implementation", "regression-test"].map((name) => ({
        name,
        scope: "builtin",
        version,
        authorized: true,
      })),
    });
  });
  const row = wake("real", plans, true, "regression-test", "builtin");
  add(row);
  const report = query();
  expect(report.cases.map((c) => c.expected)).toEqual(plans.map((p) => p.groups));
  expect(report.missed).toEqual({ errors: 2, denominator: 2, rate: 1 });
  expect(report.wrong_load).toEqual({ errors: 2, denominator: 2, rate: 1 });
  expect(JSON.stringify(report)).not.toContain(request);
});
