import { expect, it } from "vitest";
import { parseTaskIntent } from "../src/intent-contract.js";
import { contextCall } from "../src/context-calls.js";
import { assessSkills, dailySkills, expectation } from "../src/skill-assessment.js";
import { freezeIntentExpectation } from "../src/intent-expectation.js";

const version = "a".repeat(64);
const candidates = ["implementation", "regression-test", "change-review"].map(name =>
  ({ name, version, scope: "builtin", authorized: true }));
function fixture(action = "write-product", paths = ["Makefile", "src/build.ts"], request = "更新Makefile與src/build.ts，不改測試，整合後跑 npm test", confirmed = false) {
  const deny = action === "write-test" ? [] : ["write-test" as const];
  const trust = { revision: 1, at: 4, readOnly: false, deny, sources: [{ id: "ticket", text: request, version: "v1" }] };
  const pathIds = action.startsWith("write") ? paths.map((_, i) => String(i)) : [];
  const role = "developer";
  const phase = "work";
  const reference = { revision: 1, unitId: "here", pathIds };
  const unit = { id: "here", role, phase, action, pathIds, sourceId: "ticket",
    capabilities: [{ name: "trace", state: confirmed ? "confirmed" : "unconfirmed", at: 3, sourceId: "ticket" }] };
  const intent = { request, clarifications: [], assumptions: [], sources: ["ticket"], allow: paths,
    exclude: ["測試/**"], criteria: [{ id: "A", expected: "done" }],
    contract: { version: 1, revision: 1, readOnly: false, deny,
      sources: [{ id: "ticket", quote: request, version: "v1" }],
      paths: [...paths, "測試/**"].map((value, i) =>
        ({ value, id: String(i), sourceId: "ticket", kind: i === paths.length ? "glob" : "literal" })),
      units: [unit, { ...unit, id: "other", role: "owner", action: "write-product", pathIds: ["0"] }] } };
  const root = parseTaskIntent("## Intent\n" + JSON.stringify(intent), trust);
  if (root.kind !== "root") throw Error("invalid fixture");
  const binding = { ...reference, role, phase, readOnly: false, runId: "r", instanceId: "developer--2",
    taskId: "t", at: 5, fingerprint: root.fingerprint };
  return { root, binding, reference, candidates, runtime: "codex", scope: "approved" as const };
}
function row(name = "", user = "body") {
  return contextCall({ call: "c", round: 1, attempt: 1, agent: "developer--2", runtime: "codex",
    model: null, phase: "during", started: true, request: { system: "", user },
    sources: name ? [{ id: "skill:" + name, scope: "builtin", version, selected: true, kind: "skill",
      text: "body", required: false }] : [], lookups: { coverage: "reported", events: [], gaps: [] } });
}
const end = { closed: true, through: 2 };
it.each([
  ["更新Makefile與src/build.ts", ["Makefile", "src/build.ts"]],
  ["更新Makefile和Dockerfile", ["Makefile", "Dockerfile"]],
  ["在.github/workflows/ci.yml補步驟", [".github/workflows/ci.yml"]],
])("uses admitted paths for %s", (request, paths) => {
  const plan = freezeIntentExpectation(fixture("write-product", paths, request));
  expect(plan.groups).toContainEqual(expect.objectContaining({ mode: "required", ids: ["skill:implementation"] }));
});
it("keeps the independent labels under misdispatch, substitution, omission and equivalent delivery", () => {
  const input = fixture();
  const plan = freezeIntentExpectation({ ...input, reference: { ...input.reference, unitId: "other" },
    candidates: [...candidates, { name: "alt", action: "write-product", scope: "project", authorized: true, version }] });
  expect(plan.intent?.dispatch).toBe("invalid");
  expect(expectation.parse(plan)).toEqual(plan);
  expect(Object.isFrozen(plan.groups[0]?.ids)).toBe(true);
  const call = row("regression-test");
  const results = assessSkills(call, plan, end);
  expect(results).toContainEqual(expect.objectContaining({ result: "missed", mode: "required" }));
  expect(results).toContainEqual(expect.objectContaining({ result: "wrong_load", ids: ["skill:regression-test"] }));
  const alternate = row("alt");
  alternate.sources[0]!.scope = "project";
  expect(assessSkills(alternate, plan, end).some(g => g.result === "satisfied")).toBe(true);
  alternate.sources[0]!.version = "b".repeat(64);
  expect(assessSkills(alternate, plan, end).some(g => g.result === "satisfied")).toBe(false);
  call.skill_expectation = plan;
  call.skill_assessment = results;
  const report = dailySkills([{ id: "r", rows: [call, call], unreadable: 0 }]);
  expect(report.missed.errors).toBe(1);
  expect(report.wrong_load.errors).toBe(1);
});
it("does not borrow product work for verification or confuse writing tests with running them", () => {
  const verify = freezeIntentExpectation(fixture("verify", ["a"], "Only run checks. Owner edits a. Do not write tests."));
  expect(verify.groups.filter(g => g.mode === "forbidden").flatMap(g => g.ids))
    .toEqual(expect.arrayContaining(["skill:implementation", "skill:regression-test"]));
  const write = freezeIntentExpectation(fixture("write-test", ["a"], "Add regression tests in a"));
  expect(write.groups.find(g => g.mode === "required")?.ids).toEqual(["skill:regression-test"]);
});
it("does not infer write permission from a pending scope or excluded Chinese paths", () => {
  const input = fixture("write-test", ["測試/b.ts"], "修改 src/a.ts，並新增測試/b.ts");
  for (const scope of ["pending", "rejected"] as const) {
    const plan = freezeIntentExpectation({ ...input, scope });
    expect(plan.groups.find(g => g.ids.includes("skill:regression-test"))?.mode).toBe("unknown");
  }
});
it("distinguishes unconfirmed, unverified and unauthorized candidates", () => {
  const plan = freezeIntentExpectation({ ...fixture(), candidates: [
    { ...candidates[0]!, name: "trace", capability: "trace", scope: "project" },
    { ...candidates[0]!, name: "novel", scope: "host" },
    { ...candidates[0]!, authorized: false },
  ] });
  for (const [name, mode] of [["trace", "deferred"], ["novel", "unknown"], ["implementation", "forbidden"]])
    expect(plan.groups.find(g => g.ids.includes("skill:" + name))?.mode).toBe(mode);
});
it("waits for phase close, observes lookup completion and preserves unknown coverage", () => {
  const plan = freezeIntentExpectation(fixture());
  const call = row("implementation", "");
  const finding = (closed: boolean) => assessSkills(call, plan, { ...end, closed }).find(g => g.mode === "required");
  expect(finding(false)?.result).toBe("unknown");
  expect(finding(true)).toMatchObject({ actual: "selected", result: "missed" });
  call.runtime_lookups.coverage = "opaque";
  expect(finding(true)?.result).toBe("unknown");
  call.runtime_lookups.coverage = "reported";
  call.runtime_lookups.events.push({ item: null, thread: null, turn: 1, tool: null, started: 1, completed: 3,
    state: "resolved", next_request: "unknown", sources: [{ id: "skill:implementation", kind: "skill",
      scope: "builtin", version, returned: "full", authorized: true }] });
  expect(finding(true)?.result).toBe("missed");
  call.runtime_lookups.events[0]!.completed = 2;
  expect(finding(true)?.result).toBe("satisfied");
});

it("rejects unbound calls, unknown timing, absent source versions and oversized snapshots", () => {
  const input = fixture();
  const plan = freezeIntentExpectation(input);
  const call = row();
  call.runtime_lookups.events.push({ item: null, thread: null, turn: 1, tool: null, started: 1, completed: null,
    state: "resolved", next_request: "unknown", sources: [{ id: "skill:implementation", kind: "skill",
      scope: "builtin", version, returned: "full", authorized: true }] });
  call.skill_expectation = plan;
  call.skill_assessment = assessSkills(call, plan, end);
  expect(call.skill_assessment.find(g => g.mode === "required")?.result).toBe("unknown");
  expect(dailySkills([{ id: "another", rows: [call], unreadable: 0 }]).cases[0]?.gap).toBe("intent binding mismatch");
  const changed = { ...row("implementation"), runtime: "claude-code" };
  expect(assessSkills(changed, plan, end).every(g => g.result === "unknown")).toBe(true);
  for (const candidates of [[{ ...input.candidates[0]!, version: null }], Array(257).fill(input.candidates[0])])
    expect(freezeIntentExpectation({ ...input, candidates }).groups[0]?.mode).toBe("unknown");
});

it("freezes the authorized metadata without retaining task text or changing later evidence", () => {
  const input = fixture();
  const method = { name: "probe", scope: "project", version, authorized: true, capability: "trace" };
  const plan = freezeIntentExpectation({ ...input, candidates: [method] });
  method.authorized = false;
  expect(plan.intent?.candidates[0]?.authorized).toBe(true);
  expect(JSON.stringify(plan)).not.toContain(input.root.intent.request);
  const call = row("probe");
  call.sources[0]!.scope = "project";
  expect(assessSkills(call, plan, end)[0]?.result).toBe("wrong_load");
  expect(assessSkills(row(), plan, end)[0]?.result).toBe("allowed");
});

it("uses fresh facts for a later phase without rewriting the earlier result", () => {
  const method = { name: "probe", scope: "project", version, authorized: true, capability: "trace" };
  const before = freezeIntentExpectation({ ...fixture(), candidates: [method] });
  const after = freezeIntentExpectation({
    ...fixture("read", ["a"], "Trace confirmed", true), candidates: [method],
  });
  const call = row("probe");
  call.sources[0]!.scope = "project";
  expect(assessSkills(call, before, end)[0]?.result).toBe("wrong_load");
  expect(assessSkills(call, after, end)[0]?.result).toBe("satisfied");
  expect(assessSkills(row(), after, end)[0]?.result).toBe("missed");
  expect(before.groups[0]?.mode).toBe("deferred");
});

it("does not discard unrelated known obligations for ambiguous custom metadata", () => {
  const input = fixture();
  const custom = { name: "same", version, authorized: true };
  const plan = freezeIntentExpectation({ ...input, candidates: [
    ...candidates, { ...custom, scope: "host" }, { ...custom, scope: "project" },
  ] });
  expect(plan.groups.find(g => g.ids.includes("skill:same"))?.mode).toBe("unknown");
  expect(assessSkills(row(), plan, end).some(g => g.result === "missed")).toBe(true);
});
