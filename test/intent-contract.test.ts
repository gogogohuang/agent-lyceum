import { expect, it } from "vitest";
import { parseIntentContract, parseTaskIntent, resolveIntentFacts } from "../src/intent-contract.js";

const request = "更新Makefile與src/build.ts，不改測試，整合後跑 npm test";
const trust = {
  revision: 1, at: 10, readOnly: false, deny: ["write-test"] as const,
  sources: [{ id: "ticket", version: "v1", text: request }],
};
const unit = {
  id: "build", sourceId: "ticket", role: "dev", phase: "edit", action: "write-product",
  pathIds: ["make", "ts"], capabilities: [{ name: "build", state: "confirmed", at: 9, sourceId: "ticket" }],
};
const legacy = {
  request, clarifications: [], assumptions: [], sources: ["ticket"], allow: ["Makefile", "src/build.ts"],
  exclude: ["測試/**"], criteria: [{ id: "A", expected: "build succeeds" }],
};
function example() {
  return structuredClone({
    ...legacy, contract: {
      version: 1, revision: 1, deny: ["write-test"], readOnly: false,
      sources: [{ id: "ticket", version: "v1", quote: request }],
      paths: ["make", "ts", "excluded"].map((id, i) => ({
        id, sourceId: "ticket", value: [...legacy.allow, ...legacy.exclude][i]!, kind: i === 2 ? "glob" : "literal",
      })),
      units: [unit, { ...unit, id: "check", role: "qa", phase: "after", action: "verify", pathIds: [], capabilities: [] }],
    },
  });
}
const dispatch = { revision: 1, unitId: "build", pathIds: ["make"] };
function fixture() {
  const root = parseIntentContract(example(), trust);
  if (root.kind !== "root") throw Error("missing root");
  const binding = {
    fingerprint: root.fingerprint, revision: 1, unitId: "build", pathIds: ["make"], at: 11,
    runId: "run", instanceId: "dev--2", taskId: "task", role: "dev", phase: "edit", readOnly: false,
  };
  return { root, binding };
}

it("distinguishes absent and legacy data from malformed or repeated Intent", () => {
  expect(parseTaskIntent("plain", trust).kind).toBe("legacy");
  expect(parseIntentContract(legacy, trust).kind).toBe("legacy");
  for (const value of [null, { ...legacy, contract: null }, { ...legacy, contrac: {} }])
    expect(parseIntentContract(value, trust).kind).toBe("invalid");
  const body = "## Intent\n" + JSON.stringify(example(), null, 2);
  expect(parseTaskIntent(body + "\n## Scope\nother", trust)).toEqual(fixture().root);
  for (const text of ["## Intent\n{", body + "\n" + body])
    expect(parseTaskIntent(text, trust).kind).toBe("invalid");
});

it("keeps Chinese-adjacent paths explicit and returns frozen, pending facts without source bodies", () => {
  const { root, binding } = fixture();
  const result = resolveIntentFacts(root, dispatch, binding);
  expect(result).toMatchObject({ kind: "facts", scope: "pending", action: "write-product",
    deny: ["write-test"], paths: [{ value: "Makefile" }], excludes: [{ value: "測試/**" }] });
  expect(JSON.stringify(result)).not.toContain(request);
  expect(Object.isFrozen(root.intent.contract.units[0])).toBe(true);
  if (result.kind === "facts") expect(Object.isFrozen(result.paths[0])).toBe(true);
});

it("rejects stale, conflicting, unbound or incomplete facts", () => {
  const mutations: Array<(c: ReturnType<typeof example>["contract"]) => void> = [
    c => { c.sources[0]!.quote = "Dockerfile"; }, c => { c.sources[0]!.version = "old"; },
    c => { c.deny = []; }, c => { c.readOnly = true; }, c => { c.units[0]!.action = "write-test"; },
    c => { c.paths.pop(); }, c => { c.paths[0]!.value = "Dockerfile"; }, c => { c.units.push(unit); },
    c => { c.paths[1]!.id = "make"; }, c => { c.units[0]!.sourceId = "other"; },
    c => { c.units[0]!.pathIds = []; }, c => { c.units[0]!.pathIds = ["excluded"]; },
    c => { c.units[0]!.capabilities[0]!.at = 11; }, c => { c.units[1]!.pathIds = ["ts"]; },
  ];
  for (const mutate of mutations) {
    const input = example();
    mutate(input.contract);
    expect(parseIntentContract(input, trust).kind).toBe("invalid");
  }
  expect(parseIntentContract(example(), { ...trust, readOnly: true }).kind).toBe("invalid");
});

it("requires a trusted current assignment and never borrows authority from another unit", () => {
  const { root, binding } = fixture();
  for (const change of [{ revision: 2 }, { unitId: "check" }, { pathIds: [] }, { pathIds: ["ts"] },
    { pathIds: ["missing"] }, { pathIds: ["make", "make"] }, { expected: "implementation" }])
    expect(resolveIntentFacts(root, { ...dispatch, ...change }, binding).kind).toBe("invalid");
  for (const change of [{ role: "qa" }, { phase: "after" }, { fingerprint: "old" }, { readOnly: true },
    { taskId: "" }, { instanceId: "" }, { runId: "" }, { at: 8 }])
    expect(resolveIntentFacts(root, dispatch, { ...binding, ...change }).kind).toBe("invalid");
  const check = { ...dispatch, unitId: "check", pathIds: [] };
  expect(resolveIntentFacts(root, check, { ...binding, ...check, role: "qa", phase: "after" }))
    .toMatchObject({ kind: "facts", action: "verify", scope: "none", paths: [] });
});

it("allows explicit read-only work without granting writes", () => {
  const input = example();
  input.contract.readOnly = true;
  Object.assign(input.contract.units[0]!, { action: "read", pathIds: [] });
  const root = parseIntentContract(input, { ...trust, readOnly: true });
  expect(root.kind).toBe("root");
});

it("preserves restrictions on clarification and rejects revision replay", () => {
  const { root } = fixture();
  const next = example();
  const context = { ...trust, previous: root, revision: 2 };
  next.contract.revision = 2;
  expect(parseIntentContract(next, context).kind).toBe("root");
  expect(parseIntentContract(example(), { ...trust, previous: root }).kind).toBe("invalid");
  next.contract.deny = [];
  expect(parseIntentContract(next, { ...context, deny: [] }).kind).toBe("invalid");
});

it("only restores a later revision from an independently pinned fingerprint", () => {
  const { root, binding } = fixture();
  const input = example();
  input.contract.revision = 2;
  const current = { ...trust, revision: 2 };
  const next = parseIntentContract(input, { ...current, previous: root });
  if (next.kind !== "root") throw Error("missing next root");
  expect(parseIntentContract(input, current).kind).toBe("invalid");
  const pinned = { ...current, fingerprint: next.fingerprint };
  expect(parseIntentContract(input, pinned)).toEqual(next);
  input.contract.units[0]!.phase = "after";
  expect(parseIntentContract(input, pinned).kind).toBe("invalid");
  expect(parseIntentContract(input, { ...current, previous: root }).kind).toBe("invalid");
  expect(resolveIntentFacts({ ...root }, dispatch, binding).kind).toBe("invalid");
});

it("requires all trusted source IDs and distinguishes literal bracket names from globs", () => {
  const input = example();
  const extended = { ...trust, sources: [...trust.sources, { id: "extra", version: "1", text: "restrictions" }] };
  expect(parseIntentContract(input, extended).kind).toBe("invalid");
  input.allow[1] = input.contract.paths[1]!.value = "中文/[id]";
  input.request = request.replace("src/build.ts", "中文/[id]");
  input.contract.sources[0]!.quote = input.request;
  const root = parseIntentContract(input, { ...trust, sources: [{ id: "ticket", version: "v1", text: input.request }] });
  expect(root).toMatchObject({ kind: "root", intent: { contract: { paths: expect.arrayContaining([
    expect.objectContaining({ kind: "literal", value: "中文/[id]" }),
  ]) } } });
});

function grant(value = "src/a.ts", excluded = "test") {
  const text = "Change " + value;
  const source = { id: "ticket", version: "v1" };
  const limits = { revision: 1, readOnly: false, deny: ["write-test"] as const };
  const target = { unitId: "a", pathId: "a", action: "write-product" as const,
    sourceId: source.id, version: source.version, quote: text };
  const authority = { ...limits, at: 1, sources: [{ ...source, text }], targets: [target] };
  const intent = { ...legacy, request: text, allow: [value], exclude: [excluded], contract: {
    ...limits, version: 1, sources: [{ ...source, quote: text }],
    paths: [{ id: "a", value, sourceId: source.id, kind: "literal" },
      { id: "x", value: excluded, sourceId: source.id, kind: "directory" }],
    units: [{ ...unit, id: "a", pathIds: ["a"], capabilities: [] }],
  } };
  return { intent, authority };
}

it.each([["src/latest.ts", "test"], ["src/docs-loader.ts", "docs"]])("accepts a disjoint target %s", (value, excluded) => {
  const { intent, authority } = grant(value, excluded);
  expect(parseIntentContract(intent, authority).kind).toBe("root");
});

function clarified() {
  const { intent, authority } = grant();
  const previous = parseIntentContract(intent, authority);
  if (previous.kind !== "root") throw Error("missing previous");
  const text = "User confirmed: also change src/b.ts";
  const source = { id: "answer", version: "turn-2" };
  const decision = { ...source, text, decision: "user-scope" as const };
  const next = structuredClone(intent);
  next.contract.revision = 2;
  next.sources = [...intent.sources, source.id];
  next.contract.sources.push({ ...source, quote: text });
  next.allow.push("src/b.ts");
  next.contract.paths.push({ id: "b", value: "src/b.ts", sourceId: source.id, kind: "literal" });
  next.contract.units.push({ ...next.contract.units[0]!, id: "b", sourceId: source.id, pathIds: ["b"] });
  const target = { ...authority.targets[0]!, unitId: "b", pathId: "b", sourceId: source.id, version: source.version, quote: text };
  const current = { ...authority, revision: 2, at: 2, sources: [...authority.sources, decision], targets: [...authority.targets, target] };
  return { next: { ...next, clarifications: [text] }, current, previous };
}

it("admits a fresh user scope decision and restores the same pinned revision", () => {
  const { next, current, previous } = clarified();
  const root = parseIntentContract(next, { ...current, previous });
  expect(root.kind).toBe("root");
  if (root.kind !== "root") throw Error("missing root");
  expect(parseIntentContract(next, { ...current, fingerprint: root.fingerprint })).toEqual(root);
});

it("rejects unsupported expansions, stale decisions and edits to the original grant", () => {
  const mutations: Array<(f: ReturnType<typeof clarified>) => void> = [
    f => { Reflect.deleteProperty(f.current.sources[1]!, "decision"); },
    f => { Object.assign(f.current.sources[1]!, { decision: "lead" }); },
    f => { Object.assign(f.current.sources[1]!, { decision: "ticket" }); },
    f => { f.next.clarifications = []; },
    f => { f.current.at = 1; },
    f => { f.current.sources[0]!.text += " edited"; },
    f => { f.current.sources[1]!.version = "forged"; },
    f => { f.current.sources[1]!.version = f.current.targets[1]!.version = f.next.contract.sources[1]!.version = "v1"; },
    f => { f.current.targets[1]!.version = "forged"; },
    f => { f.current.targets.pop(); },
    f => { f.next.allow.push("src/c.ts"); },
    f => { f.next.contract.units[1]!.action = "write-test"; },
    f => { f.next.contract.paths[0]!.kind = "directory"; },
    f => { f.next.contract.units[0]!.pathIds.push("b"); },
    f => { f.next.exclude = []; f.next.contract.paths.splice(1, 1); },
    f => { f.next.contract.paths[1]!.kind = "literal"; },
    f => { f.next.contract.paths[0]!.id = "renamed"; f.next.contract.units[0]!.pathIds = ["renamed"];
      f.current.targets[0]!.pathId = "renamed"; },
    f => { f.next.contract.units[1]!.id = "a"; f.next.contract.units.shift();
      f.current.targets.shift(); f.current.targets[0]!.unitId = "a"; },
  ];
  for (const mutate of mutations) {
    const f = clarified();
    mutate(f);
    expect(parseIntentContract(f.next, { ...f.current, previous: f.previous }).kind).toBe("invalid");
  }
});

it("does not mistake an excluded subtree or another path's suffix for a target", () => {
  for (const value of ["test/a.ts", "TEST/a.ts", "test/Dockerfile"]) {
    const { intent, authority } = grant(value);
    expect(parseIntentContract(intent, authority).kind).toBe("invalid");
  }
  const { intent, authority } = grant("src/a.ts");
  intent.contract.sources[0]!.quote = authority.sources[0]!.text = authority.targets[0]!.quote = "Change other/src/a.ts";
  expect(parseIntentContract(intent, authority).kind).toBe("invalid");
});
