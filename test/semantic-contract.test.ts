import { expect, it } from "vitest";
import { z } from "zod";
import {
  decideSemantics as decide,
  blockingGaps,
  evaluationReply,
  evaluationRequest,
  selectionAnswer,
  selectionOutcome,
  selectionReply,
  selectionRequest,
  semanticModel,
  type SemanticInvoker,
  type SemanticRequest,
  type SemanticSnapshot,
} from "../src/semantic-contract.js";

// Replay the pre-lifecycle wire contract in isolation.
const decideSemantics = (raw: unknown, invoke: SemanticInvoker) => decide(raw, invoke, "legacy");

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
    { id: "ticket", kind: "request", version: "v1", at: 4, text: "更新 src/build.ts 的產品輸出" },
    { id: "trace", kind: "evidence", version: "v2", at: 5, text: "目前輸出為空" },
  ],
  candidates: ["implementation", "regression-test"].map((name, i) => ({
    name,
    source: "local",
    scope: "project",
    authorized: true,
    version: null,
    at: 5,
    description: i === 0 ? "修改產品輸出" : "撰寫回歸測試",
  })),
};
const reason = { basis: "request", cites: ["s0"] };
const required = { mode: "required", ids: ["c0"], need: null, ...reason };
const forbidden = { mode: "forbidden", ids: ["c1"], need: null, ...reason };
const plan = { purpose: "evaluate", outcome: "classified", groups: [required, forbidden], ...reason };
const choice = { purpose: "select", outcome: "selected", selected: ["c0"], deferred: [], ...reason };
function mock(e: unknown = plan, s: unknown = choice, seen: SemanticRequest[] = []): SemanticInvoker {
  return async (req) => {
    seen.push(req);
    return {
      callId: req.purpose,
      model: "gpt-6.3-astra",
      usage: { inputTokens: 10 },
      answer: req.purpose === "evaluate" ? e : s,
    };
  };
}

// Red probe at 79c85e7: intent-expectation.test.ts fixture with deny=[],
// ["src/build.ts"] and the request below. Changing only write-product to
// write-test reversed required/forbidden in freezeIntentExpectation.
it("keeps the raw decision independent of execution facts, substitution and omission", async () => {
  const run = async (action: string, selected: string[]) => {
    const wake = { raw: structuredClone(raw), facts: { action } };
    const seen: SemanticRequest[] = [];
    const result = await decideSemantics(
      wake.raw,
      mock(plan, { ...choice, selected, outcome: selected.length ? "selected" : "no_match" }, seen),
    );
    expect(result.gap).toBeNull();
    expect(result.selection?.selected).toEqual(selected);
    expect(result.receipts.map((r) => r.usage?.inputTokens)).toEqual([10, 10]);
    expect(seen.map((r) => r.purpose)).toEqual(["evaluate", "select"]);
    expect(seen[1]).toEqual({ ...seen[0], purpose: "select" });
    expect(Object.isFrozen(seen[0]?.sources[0])).toBe(true);
    expect(seen[0]?.sources).not.toBe(seen[1]?.sources);
    expect(JSON.stringify(seen)).not.toMatch(
      /write-product|write-test|developer--2|implementation|regression-test|forbidden|ticket|trace|version|cutoff/,
    );
    expect(JSON.stringify(result.binding)).not.toContain("src/build.ts");
    expect(Object.isFrozen(result.evaluation?.groups[0]?.ids)).toBe(true);
    return { binding: result.binding, evaluation: result.evaluation, seen };
  };
  const base = await run("write-product", ["c0"]);
  expect(base.evaluation).toEqual(plan);
  expect(await run("write-test", ["c0"])).toEqual(base);
  expect(await run("write-product", ["c1"])).toEqual(base);
  expect(await run("write-product", [])).toEqual(base);
});

it("refuses private fields and future or unauthorized data before invocation", async () => {
  const c = raw.candidates[0]!,
    s = raw.sources[0]!;
  for (const input of [
    ...["facts", "action", "units", "sessionId", "selected", "loaded", "expectation"].map((k) => ({
      ...raw,
      [k]: [],
    })),
    { ...raw, sources: [] },
    { ...raw, sources: [s, s] },
    { ...raw, sources: [{ ...s, at: 6 }] },
    { ...raw, sources: [{ ...s, text: " ".repeat(32769) }] },
    { ...raw, candidates: [c, c] },
    ...[{ body: "secret" }, { authorized: false }, { at: 6 }, { action: "read" }].map((extra) => ({
      ...raw,
      candidates: [{ ...c, ...extra }],
    })),
  ]) {
    const seen: SemanticRequest[] = [];
    expect(await decideSemantics(input, mock(plan, choice, seen))).toMatchObject({
      gap: "snapshot",
      selection: null,
      evaluation: null,
    });
    expect(seen).toHaveLength(0);
  }
  const requests: SemanticRequest[] = [];
  await decideSemantics(raw, mock(plan, choice, requests));
  expect(evaluationRequest.safeParse(requests[1]).success).toBe(false);
  expect(selectionRequest.safeParse({ ...requests[1], evaluation: plan }).success).toBe(false);
  expect(semanticModel.safeParse("other").success).toBe(false);
});

it("rejects conflicting, uncovered, fabricated or ungrounded obligations", async () => {
  for (const e of [
    choice,
    { ...plan, selected: [] },
    { ...plan, cites: [] },
    { ...plan, outcome: "no_match" },
    ...[
      [required],
      [required, forbidden, required],
      [required, { ...forbidden, ids: ["c2"] }],
      [{ ...required, cites: ["s2"] }, forbidden],
      [{ ...forbidden, ids: ["c0", "c1"] }],
    ].map((groups) => ({ ...plan, groups })),
  ]) {
    const r = await decideSemantics(raw, mock(e));
    expect(r).toMatchObject({ gap: "evaluate", evaluation: null, selection: null });
    expect(r.receipts).toHaveLength(1);
  }
});

it("freezes equivalent alternatives before a selector can mutate the original reply", async () => {
  const e = { ...plan, groups: [{ ...required, ids: ["c0", "c1"] }] };
  const r = await decideSemantics(raw, async (req) => {
    if (req.purpose === "select") e.groups[0]!.ids.pop();
    return mock(e, { ...choice, selected: ["c1"] })(req);
  });
  expect(r.evaluation?.groups[0]?.ids).toEqual(["c0", "c1"]);
  expect(r.selection?.selected).toEqual(["c1"]);
});

it("represents deferred, optional, unknown, no match and missing capability separately", async () => {
  for (const mode of ["deferred", "optional", "unknown"]) {
    const groups = [required, { ...forbidden, mode }];
    const r = await decideSemantics(raw, mock({ ...plan, groups }, { ...choice, deferred: ["c1"] }));
    expect(r.evaluation?.groups).toEqual(groups);
    expect(r.selection?.deferred).toEqual(["c1"]);
  }
  for (const outcome of ["insufficient", "unknown", "no_match", "deferred"]) {
    const r = await decideSemantics(
      { ...raw, candidates: [] },
      mock({ ...plan, outcome: "no_match", groups: [] }, { ...choice, outcome, selected: [] }),
    );
    expect(r.selection?.outcome).toBe(outcome);
  }
});

it("preserves the expectation and measured usage on selector failure", async () => {
  for (const s of [
    plan,
    { ...choice, selected: ["c2"] },
    { ...choice, deferred: ["c0"] },
    { ...choice, outcome: "insufficient" },
    { ...choice, cites: ["s9"] },
    { ...choice, selected: [] },
  ]) {
    const r = await decideSemantics(raw, mock(plan, s));
    expect(r).toMatchObject({ gap: "select", evaluation: plan, selection: null });
    expect(r.receipts).toHaveLength(2);
  }
  const duplicate = await decideSemantics(raw, async (req) => ({ ...(await mock()(req)), callId: "same" }));
  expect(duplicate.selection).toBeNull();
  expect(duplicate.receipts).toHaveLength(1);
  const failed = await decideSemantics(raw, async () => {
    throw Error("private");
  });
  expect(failed.gap).toBe("evaluate");
  expect(JSON.stringify(failed)).not.toContain("private");
});

it("binds versions, instance, runtime and cutoff without disclosing them", async () => {
  const first = await decideSemantics(raw, mock());
  for (const change of [
    { revision: 2 },
    { instanceId: "other" },
    { runtime: "claude-code" },
    { cutoff: 6 },
    { sources: raw.sources.map((s) => ({ ...s, version: "new" })) },
  ]) {
    const next = await decideSemantics({ ...raw, ...change }, mock());
    expect(next.gap).toBeNull();
    expect(next.binding?.digest).not.toBe(first.binding?.digest);
  }
});

it("rejects unapproved transport metadata and keeps missing usage unknown", async () => {
  const denied = await decideSemantics(raw, async (req) => ({
    ...(await mock()(req)),
    model: "other" as "gpt-6.3-astra",
  }));
  expect(denied).toMatchObject({ gap: "evaluate", selection: null, receipts: [] });
  const result = await decideSemantics(raw, async (req) => ({
    ...(await mock()(req)),
    model: "claude-opus-5-6",
    usage: null,
  }));
  expect(result.gap).toBeNull();
  expect(result.receipts.map((r) => r.usage)).toEqual([null, null]);
});

it("locates requirement evidence in a cited instruction and never guesses", async () => {
  const text = "請更新 src/build.ts。更新文件，更新文件。執行驗證";
  const snapshot = { ...raw, sources: [{ ...raw.sources[0]!, text }, raw.sources[1]!] };
  const change = { kind: "change", source: "s0", quote: "更新 src/build.ts" };
  const located = async (need: unknown, cites = ["s0"]) =>
    await decideSemantics(snapshot, mock({ ...plan, groups: [{ ...required, need, cites }, forbidden] }));
  const from = text.indexOf("更新");
  const position = { kind: "change", ref: "s0", from, to: from + change.quote.length };
  const base = await located(change);
  expect(base).toMatchObject({ gap: null, needs: [position, null] });
  // Edge punctuation is quoting style, not another requirement.
  expect((await located({ ...change, quote: change.quote + "。" })).needs).toEqual(base.needs);
  for (const [need, cites] of [
    [null],
    [{ ...change, quote: "改寫 src/build.ts" }],
    [{ ...change, quote: "更新文件" }],
    [{ ...change, quote: "。" }],
    [{ ...change, source: "s7" }],
    [{ ...change, source: "s1", quote: "目前輸出為空" }, ["s0", "s1"]],
    [change, ["s1"]],
  ] as const) {
    // Missing evidence never blocks loading, but identifies nothing.
    const r = await located(need, cites && [...cites]);
    expect(r).toMatchObject({ gap: null, needs: [null, null], selection: { selected: ["c0"] } });
  }
  for (const need of [undefined, { ...change, kind: "action" }, { ...change, sessionId: "x" }, { ...change, quote: " " }])
    expect((await located(need)).gap).toBe("evaluate");
});

it("lets one method serve separate requirements only with separate evidence", async () => {
  const change = { ...required, need: { kind: "change", source: "s0", quote: "更新 src/build.ts" } };
  const verify = { ...required, need: { kind: "verify", source: "s0", quote: "產品輸出" } };
  const run = (groups: unknown[]) => decideSemantics(raw, mock({ ...plan, groups }));
  expect((await run([change, verify, forbidden])).needs?.map((n) => n?.kind)).toEqual(["change", "verify", undefined]);
  for (const groups of [
    [change, change, forbidden],
    [change, required, forbidden],
    [change, { ...verify, mode: "optional" }, forbidden],
    [change, verify],
  ])
    expect(await run(groups)).toMatchObject({ gap: "evaluate", evaluation: null });
});

it.each(["draft-2020-12", "draft-7"] as const)("requires a need entry in the %s reply schema", (target) => {
  const schema = JSON.parse(JSON.stringify(z.toJSONSchema(evaluationReply, { target })));
  const group = schema.properties.groups.items;
  expect(group.required.sort()).toEqual(Object.keys(group.properties).sort());
  const [edge, absent] = group.properties.requirement.anyOf;
  expect(absent).toEqual({type:"null"});
  expect(edge.additionalProperties).toBe(false);
  expect(edge.required.sort()).toEqual(["id","prior","relation"]);
  const [need, empty] = group.properties.need.anyOf;
  expect(empty).toEqual({ type: "null" });
  expect(need.additionalProperties).toBe(false);
  expect(need.required.sort()).toEqual(["kind", "quote", "source"]);
});

it("requires explicit lifecycle fields on live calls and rejects private or malformed IDs", async () => {
  for (const requirement of [
    undefined,
    { id: "c0", relation: "new", prior: null },
    { id: "r1", relation: "new", prior: null, selection: "c1" },
    { id: "r1", relation: "new" },
  ]) {
    const seen: SemanticRequest[] = [];
    const groups = [
      { ...required, requirement },
      { ...forbidden, requirement: null },
    ];
    const result = await decide(raw, mock({ ...plan, groups }, choice, seen));
    expect(result.gap).toBe("evaluate");
    expect(seen.map((r) => r.purpose)).toEqual(["evaluate"]);
  }
});

it("#598 decides from classified gaps and keeps older replies readable", async () => {
  const gap = { capability: "documentation", need: "native", source: "s0" };
  const decide = async (fields: object, solo = true) => {
    const r = await decideSemantics(raw, mock(plan, { ...choice, ...fields }));
    return r.gap ?? selectionOutcome(r, solo);
  };
  const partial = { outcome: "insufficient", selected: ["c0"], basis: "missing-capability" };
  expect(await decide({ ...partial, missing: [gap] })).toBe("selected");
  expect(await decide({ ...partial, selected: [], missing: [gap] })).toBe("no_match");
  // Only Solo releases. Elsewhere the reply decides, and a stated blocking gap still counts.
  expect(await decide({ ...partial, missing: [gap] }, false)).toBe("insufficient");
  expect(await decide({ ...partial, selected: [], missing: [gap] }, false)).toBe("insufficient");
  expect(await decide({ missing: [gap] }, false)).toBe("selected");
  expect(await decide({ missing: [{ ...gap, need: "required" }] }, false)).toBe("insufficient");
  // Unresolved evidence is a separate reason to stop. Native work does not answer it.
  for (const basis of ["missing-verification", "missing-confirmation", "missing-requirements", "unknown", "PRIVATE"])
    expect(await decide({ ...partial, basis, missing: [gap] })).toBe("insufficient");
  // No details, a mandatory or doubtful gap, special abilities and evidence-only claims all keep blocking.
  expect(await decide({ ...partial, missing: [] })).toBe("insufficient");
  expect(await decide({ outcome: "insufficient", selected: [] })).toBe("insufficient");
  for (const bad of [{ need: "required" }, { need: "unknown" }, { capability: "named-skill" }, { capability: "external-access" },
    { capability: "domain-expertise" }, { capability: "other" }, { source: "s1" }]) {
    expect(await decide({ ...partial, missing: [gap, { ...gap, ...bad }] })).toBe("insufficient");
    // A contradictory success cannot hide the gap either.
    expect(await decide({ missing: [{ ...gap, ...bad }] })).toBe("insufficient");
  }
  expect(await decide({ outcome: "unknown", selected: [], missing: [gap] })).toBe("unknown");
  for (const bad of [{ source: "s9" }, { capability: "PRIVATE" }, { quote: "PRIVATE" }])
    expect(await decide({ ...partial, missing: [{ ...gap, ...bad }] })).toBe("select");
  const r = await decideSemantics(raw, mock(plan, { ...choice, ...partial, missing: [gap, { ...gap, capability: "named-skill", need: "required" }] }));
  expect(blockingGaps(r).map((g) => g.capability)).toEqual(["named-skill"]);
  expect(selectionAnswer.safeParse(choice).success).toBe(true);
  // Structured output must still require the field from the model.
  expect(selectionReply.safeParse(choice).success).toBe(false);
  expect(z.toJSONSchema(selectionReply).required).toContain("missing");
});
