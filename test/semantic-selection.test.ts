import { appendContextCall, assessIntentTasks, closeIntentCall, contextCall, readContextCalls } from "../src/context-calls.js";
import { dailySkills } from "../src/skill-assessment.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { semanticRuntimeSkills } from "../src/runtime-skills.js";
import type { SemanticInvoker, SemanticRequest, SemanticSnapshot } from "../src/semantic-contract.js";
import * as skills from "../src/skills.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-selection-"));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  vi.stubEnv("AGENT_LYCEUM_HOME", path.join(home, "isolated"));
  vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(home, "config"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});
function put(root: string, name: string, description: string, policy = "", body = "PRIVATE") {
  const dir = path.join(home, root, "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(file, `---\ndescription: ${description}\n${policy}---\n${body}\n`);
  return file;
}
function input(runtime = "codex") {
  return {
    runtime,
    project: "p",
    home: path.join(home, "data"),
    role: "developer",
    task: "write-test",
    roots: [
      {
        scope: "project" as const,
        origin: "project" as const,
        anchor: home,
        dir: path.join(home, "project/skills"),
        project: "p",
      },
    ],
    loaded: new Set<string>(),
    budget: 16384,
  };
}
function unit(
  runtime: SemanticSnapshot["runtime"] = "codex",
  id = "a",
): Omit<SemanticSnapshot, "candidates"> {
  return {
    version: 1,
    revision: 1,
    cutoff: 7,
    runId: "r",
    instanceId: "dev-1",
    taskId: "task",
    unitId: id,
    role: "developer",
    phase: "edit",
    runtime,
    sources: [
      {
        kind: "request",
        id: "ticket",
        version: "v1",
        at: 6,
        text: "更新 src/build.ts 的產品輸出",
      },
    ],
  };
}
const reason = { basis: "sufficient evidence", cites: ["s0"] };
function mock(choose: (r: SemanticRequest) => string, seen: SemanticRequest[] = []): SemanticInvoker {
  return async (r) => {
    seen.push(r);
    const id = r.purpose === "select" ? choose(r) : "";
    const answer =
      r.purpose === "evaluate"
        ? {
            purpose: r.purpose,
            outcome: "unknown",
            groups: [],
            ...reason,
            basis: "EVAL ONLY",
          }
        : {
            purpose: r.purpose,
            outcome: id.startsWith("c") ? "selected" : id,
            selected: id.startsWith("c") ? [id] : [],
            deferred: [],
            ...reason,
          };
    return {
      callId: String(seen.length),
      model: "gpt-6.3-astra",
      usage: null,
      answer,
    };
  };
}
it("uses only selection and keeps project precedence without opening unchosen bodies or probing other hosts", async () => {
  put("project", "x", "custom");
  put(".agents", "x", "shadow");
  put(".agents", "y", "another");
  put(".claude", "z", "foreign");
  const reads = vi.spyOn(skills, "resolveSkills");
  const dirs = vi.spyOn(fs, "opendirSync");
  const seen: SemanticRequest[] = [];
  const out = await semanticRuntimeSkills(
    input(),
    [unit()],
    mock((r) => {
      expect(reads.mock.calls).toHaveLength(0);
      expect(r.candidates.map((c) => c.description)).toEqual(["custom", "another"]);
      return "c0";
    }, seen),
  );
  expect(out.sources.map((s) => [s.id, s.scope])).toEqual([["skill:x", "project"]]);
  expect(out.sources[0]?.version).toMatch(/^[0-9a-f]{64}$/);
  expect(out.results[0]?.binding?.candidates.map((c) => c.version)).toEqual([null, null]);
  expect(reads.mock.calls.map((c) => c[0])).toEqual([["x"]]);
  expect(dirs.mock.calls.flat().join()).not.toMatch(/\.claude|defaults/);
  expect(seen.map((r) => r.purpose)).toEqual(["evaluate", "select"]);
  expect(JSON.stringify(seen)).not.toMatch(/PRIVATE|EVAL ONLY|write-test/);
});

const portable = "lyceum: {portable: true}\n";
it("reselects from scratch on fallback and return in both directions", async () => {
  put(".agents", "x", "alpha", portable, "one");
  put(".claude", "x", "beta", portable, "two");
  for (const runtime of ["codex", "claude-code", "codex", "claude-code"] as const) {
    const out = await semanticRuntimeSkills(
      input(runtime),
      [unit(runtime)],
      mock(() => "c0"),
    );
    expect(out.stages.map((s) => s.stage)).toEqual(["local"]);
    expect(out.sources.map((s) => s.text?.includes(runtime === "codex" ? "one" : "two"))).toEqual([true]);
    expect(out.sources[0]?.text).not.toContain(runtime === "codex" ? "two" : "one");
  }
});
it.each(["codex", "claude-code"] as const)(
  "expands on insufficient for portable candidates from %s",
  async (runtime) => {
    const other = runtime === "codex" ? ".claude" : ".agents";
    put(other, "x", "foreign", portable);
    put(other, "y", "private");
    put(other, "z", "unauthorized", "lyceum: {projects: [other]}\n");
    const seen: SemanticRequest[] = [];
    const out = await semanticRuntimeSkills(
      input(runtime),
      [unit(runtime)],
      mock((r) => (r.candidates.length ? "c0" : "insufficient"), seen),
    );
    expect(out.stages.map((s) => s.stage)).toEqual(["local", "portable"]);
    expect(out.results.map((r) => r.receipts.length)).toEqual([2, 2]);
    expect(out.sources.map((s) => s.scope)).toEqual(["portable"]);
    expect(out.roots.flatMap((r) => r.portableNames ?? [])).toEqual(["x"]);
    expect(JSON.stringify(seen)).not.toMatch(/private|unauthorized/);
  },
);
it("rechecks portable dependencies after selection, granting no access on failure", async () => {
  put(".claude", "x", "remote", portable, "execute scripts/check");
  const out = await semanticRuntimeSkills(
    input(),
    [unit()],
    mock((r) => (r.candidates.length ? "c0" : "insufficient")),
  );
  expect(out.notes).toContain("unverified dependency: x");
  expect(out.roots.flatMap((r) => r.portableNames ?? [])).toEqual([]);
  expect(out.sources).toEqual([]);
});
it("expands until builtin on insufficient and skips identical empty inventories", async () => {
  const out = await semanticRuntimeSkills(
    input(),
    [unit()],
    mock((r) => (r.candidates.length ? "c1" : "insufficient")),
  );
  expect(out.stages.map((s) => s.stage)).toEqual(["local", "builtin"]);
  expect(out.sources.map((s) => s.scope)).toEqual(["builtin"]);
  expect(out.results.at(-1)?.binding?.candidates[1]?.version).toBe(out.sources[0]?.version);
});
it("exhausts distinct inventories on no_match without reading bodies or bypassing shadowing", async () => {
  put(".agents", "implementation", "local");
  put(".claude", "x", "foreign", portable);
  const reads = vi.spyOn(skills, "resolveSkills");
  const out = await semanticRuntimeSkills(
    { ...input(), explicit: ["implementation"] },
    [unit()],
    mock(() => "no_match"),
  );
  expect(out.stages.map((s) => s.stage)).toEqual(["local", "portable", "builtin"]);
  expect(out.results.map((r) => r.gap)).toEqual([null, null, null]);
  expect(out.results.at(-1)?.binding?.candidates.filter((c) => c.name === "implementation")).toMatchObject([
    { scope: "host" },
  ]);
  expect(out.notes).toContain("required skill unavailable: implementation");
  expect(out.sources).toEqual([]);
  expect(reads).not.toHaveBeenCalled();
});

it.each(["codex", "claude-code"] as const)("fills a local gap from the other runtime on no_match from %s", async (runtime) => {
  put(runtime === "codex" ? ".claude" : ".agents", "x", "foreign", portable);
  const out = await semanticRuntimeSkills(
    input(runtime),
    [unit(runtime)],
    mock((r) => r.candidates.length ? "c0" : "no_match"),
  );
  expect(out.stages.map((s) => s.stage)).toEqual(["local", "portable"]);
  expect(out.sources.map((s) => s.scope)).toEqual(["portable"]);
});

it("reselects both capabilities together after a partial local match", async () => {
  put(".agents", "x", "local");
  put(".claude", "y", "foreign", portable, "second method");
  const reads = vi.spyOn(skills, "resolveSkills");
  const out = await semanticRuntimeSkills(input(), [unit()], async (r) => {
    expect(reads).not.toHaveBeenCalled();
    const partial = r.candidates.length === 1;
    return {
      model: "gpt-6.3-astra",
      callId: r.purpose + r.candidates.length,
      usage: null,
      answer: r.purpose === "evaluate"
        ? { purpose: r.purpose, outcome: "unknown", groups: [], ...reason }
        : { purpose: r.purpose, outcome: partial ? "insufficient" : "selected",
            selected: partial ? [] : ["c0", "c1"], deferred: [], ...reason },
    };
  });
  expect(out.stages.map((s) => s.stage)).toEqual(["local", "portable"]);
  expect(out.results.map((r) => r.receipts.length)).toEqual([2, 2]);
  expect(out.sources.map((s) => s.id)).toEqual(["skill:x", "skill:y"]);
});

it.each(["deferred", "unknown", "c999"])("stops on %s without fallback", async (decision) => {
  put(".agents", "implementation", "local");
  put(".claude", "x", "foreign", portable);
  const out = await semanticRuntimeSkills(
    { ...input(), explicit: ["implementation"] },
    [unit()],
    mock(() => decision),
  );
  expect(out.results.map((r) => r.gap)).toEqual([decision === "c999" ? "select" : null]);
  expect(out.notes).toContain("required skill unavailable: implementation");
  expect(out.sources).toEqual([]);
  expect(out.stages.map((s) => s.stage)).toEqual(["local"]);
});
it("keeps parallel instances separate and deduplicates choices in a shared prompt", async () => {
  put(".agents", "x", "alpha", "", "one");
  put(".agents", "y", "beta", "", "two");
  const [a, b] = await Promise.all([
    semanticRuntimeSkills(
      input(),
      [unit(), unit("codex", "b")],
      mock(() => "c0"),
    ),
    semanticRuntimeSkills(
      input(),
      [{ ...unit(), instanceId: "dev-2" }],
      mock(() => "c1"),
    ),
  ]);
  expect(a.results.map((r) => r.binding?.unitId)).toEqual(["a", "b"]);
  expect(a.sources.map((s) => s.id)).toEqual(["skill:x"]);
  expect(b.sources.map((s) => s.id)).toEqual(["skill:y"]);
  expect(b.results[0]?.binding?.instanceId).toBe("dev-2");
});
it("does not count budget omissions as delivered or predeclared methods as already injected", async () => {
  put(".agents", "x", "alpha");
  const env = { ...input(), explicit: ["x"], preloaded: ["x"] };
  const out = await semanticRuntimeSkills(
    { ...env, budget: 1 },
    [unit()],
    mock(() => "c0"),
  );
  expect(out.sources).toEqual([]);
  expect(out.results[0]?.selection?.selected).toEqual(["c0"]);
  expect(out.notes).toContain("budget: x");
  expect(out.notes).toContain("required skill unavailable: x");
  const full = await semanticRuntimeSkills(
    env,
    [unit()],
    mock(() => "c0"),
  );
  expect(full.sources[0]?.required).toBe(true);
});
it("enforces reviewer, project and no-diff gates before exposing descriptions", async () => {
  put(".agents", "x", "hidden", "lyceum: {reviewers: [inspector], needs: [diff]}\n");
  put(".agents", "y", "denied");
  put(".agents", "z", "other", "lyceum: {projects: [other], reviewers: [inspector]}\n");
  const seen: SemanticRequest[] = [];
  const out = await semanticRuntimeSkills(
    { ...input(), reviewer: "inspector", gate: { noDiff: true } },
    [unit()],
    mock(() => "no_match", seen),
  );
  const review = [{ id: "c0", description: expect.stringMatching(/^Review code changes/) }];
  expect(seen.map((r) => r.candidates)).toEqual([[], [], review, review]);
  expect(out.stages.map((s) => s.stage)).toEqual(["local", "builtin"]);
  expect(out.sources).toEqual([]);
});
it("rejects changed metadata before delivery", async () => {
  put(".agents", "x", "first");
  const out = await semanticRuntimeSkills(
    input(),
    [unit()],
    mock(() => {
      put(".agents", "x", "changed");
      return "c0";
    }),
  );
  expect(out.notes).toContain("unavailable: x");
  expect(out.sources).toEqual([]);
});
it("rejects incorrect runtime, mixed instance and future evidence without calls", async () => {
  const invoke = vi.fn(mock(() => "c0"));
  for (const units of [
    [unit("claude-code")],
    [unit(), { ...unit(), instanceId: "another" }],
    [{ ...unit(), cutoff: 1 }],
  ]) {
    const out = await semanticRuntimeSkills(input(), units, invoke);
    expect(out.sources).toEqual([]);
  }
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps the raw request fixed through all expansions, even across an async mutation", async () => {
  put(".agents", "a", "alpha");
  put(".claude", "b", "beta", portable);
  const raw = unit();
  const seen: SemanticRequest[] = [];
  const out = await semanticRuntimeSkills(
    input(),
    [raw],
    mock((r) => {
      raw.sources[0]!.text = "future evidence";
      return r.candidates.length <= 2 ? "insufficient" : "c0";
    }, seen),
  );
  expect(out.stages.map((s) => s.stage)).toEqual(["local", "portable", "builtin"]);
  expect(out.results.map((s) => s.binding?.candidates.length)).toEqual([1, 2, 5]);
  expect(seen.map((r) => r.sources[0]?.text)).toEqual(Array(6).fill(unit().sources[0]!.text));
  expect(out.sources.map((s) => s.id)).toEqual(["skill:a"]);
});
it("keeps the independent expectation on substitution, omission and deferral", async () => {
  put(".agents", "a", "edit");
  put(".agents", "b", "test");
  const results = [];
  for (const selected of [["c0"], ["c1"], []]) {
    const out = await semanticRuntimeSkills(input(), [unit()], async (r) => ({
      model: "gpt-6.3-astra",
      callId: r.purpose,
      usage: null,
      answer:
        r.purpose === "evaluate"
          ? {
              purpose: r.purpose,
              outcome: "classified",
              ...reason,
              groups: [
                { mode: "required", ids: ["c0"], need: {kind:"change",source:"s0",quote:"src/build.ts"}, requirement:{id:"r1",relation:"new",prior:null}, ...reason },
                { mode: "forbidden", ids: ["c1"], need: null, requirement:null, ...reason },
              ],
            }
          : {
              purpose: r.purpose,
              outcome: selected.length ? "selected" : "deferred",
              selected,
              deferred: selected.length ? [] : ["c0"],
              ...reason,
            },
    }));
    expect(out.sources.map((s) => s.id)).toEqual(selected.map((id) => (id === "c0" ? "skill:a" : "skill:b")));
    results.push(out.results[0]!);
  }
  expect(results[0]?.evaluation?.groups[0]?.mode).toBe("required");
  for (const row of results) {
    expect(row.evaluation).toEqual(results[0]?.evaluation);
    expect(row.binding).toEqual(results[0]?.binding);
  }
});
it("does not expand discovery on invalid evaluation", async () => {
  put(".agents", "x", "alpha");
  const out = await semanticRuntimeSkills(input(), [unit()], async (r) => ({
    model: "gpt-6.3-astra",
    callId: r.purpose,
    usage: null,
    answer: null,
  }));
  expect(out.results.map((r) => r.gap)).toEqual(["evaluate"]);
  expect(out.results[0]?.receipts).toHaveLength(1);
  expect(out.sources).toEqual([]);
});

it("keeps previous candidate descriptions fixed and rejects drift before injection", async () => {
  put(".agents", "x", "original");
  put(".claude", "y", "second", portable);
  const seen: SemanticRequest[] = [];
  const out = await semanticRuntimeSkills(
    input(),
    [unit()],
    mock((r) => {
      put(".agents", "x", "replacement");
      return r.candidates.length === 1 ? "insufficient" : "c0";
    }, seen),
  );
  expect(seen.map((r) => r.candidates[0]?.description)).toEqual(Array(4).fill("original"));
  expect(out.sources).toEqual([]);
  expect(out.notes).toContain("unavailable: x");
});

it("reserves budget for explicitly named choices before optional ones", async () => {
  put(".agents", "a", "first", "", "first");
  put(".agents", "b", "second", "", "second");
  const env = { ...input(), explicit: ["b"] };
  const only = await semanticRuntimeSkills(
    env,
    [unit()],
    mock(() => "c1"),
  );
  const budget = Buffer.byteLength(only.sources[0]!.text!) + 2;
  const out = await semanticRuntimeSkills({ ...env, budget }, [unit()], async (r) => ({
    model: "gpt-6.3-astra",
    callId: r.purpose,
    usage: null,
    answer:
      r.purpose === "evaluate"
        ? { purpose: r.purpose, outcome: "unknown", groups: [], ...reason }
        : { purpose: r.purpose, outcome: "selected", selected: ["c0", "c1"], deferred: [], ...reason },
  }));
  expect(out.sources.map((s) => s.id)).toEqual(["skill:b"]);
  expect(out.notes).toContain("budget: a");
});

it("passes only grounded Eval history across expansion and persisted retries", async () => {
  put(".agents", "a", "build method");
  put(".agents", "b", "optional method");
  put(".claude", "c", "other method", portable);
  const task = unit();
  task.sources[0]!.text = "Implement src/build.ts. Implement src/other.ts.";
  const requests: SemanticRequest[] = [];
  const invoke: SemanticInvoker = async (r) => {
    requests.push(r);
    const partial = r.candidates.length === 2;
    const base = { ...reason, purpose: r.purpose };
    const answer =
      r.purpose === "evaluate"
        ? {
            ...base,
            outcome: "classified",
            groups: [
              {
                ...reason,
                mode: "required",
                ids: ["c0"],
                need: {
                  kind: "change",
                  source: "s0",
                  quote: partial ? "Implement src/build.ts" : "src/build.ts",
                },
                requirement: r.history
                  ? { id: "r1", relation: "continue", prior: "r1" }
                  : { id: "r1", relation: "new", prior: null },
              },
              { ...reason, mode: "optional", ids: ["c1"], need: null, requirement: null },
              ...(partial
                ? []
                : [
                    {
                      ...reason,
                      mode: "required",
                      ids: ["c2"],
                      need: { kind: "change", source: "s0", quote: "src/other.ts" },
                      requirement: r.history?.some((h) => h.id === "r2")
                        ? { id: "r2", relation: "continue", prior: "r2" }
                        : { id: "r2", relation: "new", prior: null },
                    },
                  ]),
            ],
          }
        : {
            ...base,
            basis: "selector private",
            outcome: partial ? "insufficient" : "selected",
            selected: partial ? [] : ["c0"],
            deferred: [],
          };
    return { answer, model: "gpt-6.3-astra", usage: null, callId: "secret-" + requests.length };
  };
  const out = await semanticRuntimeSkills(input(), [task], invoke);
  expect(requests.map((r) => r.purpose)).toEqual(["evaluate", "select", "evaluate", "select"]);
  expect(requests[2]).toHaveProperty("history", [
    { id: "r1", kind: "change", source: "s0", quote: "Implement src/build.ts" },
  ]);
  const actual = contextCall({
    call: "one",
    agent: task.instanceId,
    round: 1,
    attempt: 1,
    runtime: "codex",
    model: null,
    phase: "during",
    started: true,
    sources: out.sources,
    request: { system: "", user: out.sources[0]!.text! },
    lookups: { coverage: "reported", events: [], gaps: [] },
  });
  actual.skill_plan = actual.sources.map(({ id, scope, version, sent_sha256 }) => ({
    id,
    scope,
    version,
    rendered_sha256: sent_sha256,
  }));
  assessIntentTasks(actual, [...out.plans].reverse(), false);
  appendContextCall(home, actual);
  closeIntentCall(home, actual);
  const record = { id: "r", ...readContextCalls(home) };
  expect(dailySkills([record])).toMatchObject({ missed: { errors: 1, denominator: 2 }, unknown: 0 });
  const prior = record.rows[0]!.skill_tasks!.map((t) => t.plan);
  await semanticRuntimeSkills(input(), [{ ...task, cutoff: 8 }], invoke, prior);
  expect(requests).toHaveLength(8);
  expect(requests[4]).toHaveProperty("history", [
    { id: "r1", kind: "change", source: "s0", quote: "src/build.ts" },
    { id: "r2", kind: "change", source: "s0", quote: "src/other.ts" },
  ]);
  for (const r of requests.filter((r) => r.purpose === "select")) expect(r).not.toHaveProperty("history");
  expect(JSON.stringify(requests)).not.toMatch(/selector private|secret-|sufficient evidence/);
});

it("#598 offers every inventory before settling for native work and delivers the last partial match", async () => {
  put(".agents", "x", "local");
  put(".claude", "y", "foreign", portable);
  const invoke: SemanticInvoker = async (r) => ({
    model: "gpt-6.3-astra", callId: r.purpose + r.candidates.length, usage: null,
    answer: r.purpose === "evaluate" ? { purpose: r.purpose, outcome: "unknown", groups: [], ...reason }
      : { purpose: r.purpose, outcome: "insufficient", selected: [r.candidates.at(-1)!.id], deferred: [], ...reason, basis: "missing-capability",
          missing: [{ capability: "documentation", need: "native", source: "s0" }] },
  });
  const out = await semanticRuntimeSkills(input(), [unit()], invoke, [], { budget: 16384 });
  expect(out.stages.map((s) => s.stage)).toEqual(["local", "portable", "builtin"]);
  expect(out.sources.map((s) => s.id)).toEqual(["skill:regression-test"]);
  // Without Solo state the same replies expand as before and deliver nothing.
  const team = await semanticRuntimeSkills(input(), [unit()], invoke);
  expect(team.stages.map((s) => s.stage)).toEqual(["local", "portable", "builtin"]);
  expect(team.sources).toEqual([]);
  expect(team.notes).toContain("a / builtin / insufficient");
});
