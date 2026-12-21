import { expect, it } from "vitest";
import { bindEvidence, evaluate, parsePolicy } from "../src/solo-evidence.js";

const raw = {
  version: 1,
  kind: "implementation",
  scope: ["src"],
  checks: ["unit"],
  risks: ["api"],
  fixtures: ["db"],
};
const policy = parsePolicy(raw, "feature", ["unit", "lint"]);
const hash = "a".repeat(64);
const inputs = {
  run: "run",
  epoch: 1,
  nonce: "nonce",
  delivery: "one",
  repo: "repo",
  baseSha: "b".repeat(40),
  sourceSha: "a".repeat(40),
  tree: "c".repeat(40),
  task: "task",
  followups: ["more"],
  criteria: [{ id: "AC1", label: "works" }],
  dependenciesDigest: hash,
  node: "22",
  platform: "darwin",
  arch: "arm64",
  environmentDigest: hash,
  fixturesDigest: hash,
  commands: [
    { id: "unit", digest: hash },
    { id: "lint", digest: hash },
  ],
  verifyIndex: 1,
  verifyDigest: hash,
  reportDigest: hash,
};
const binding = bindEvidence(policy, inputs);
const rows = ["AC1", "unit", "lint"].map((id, i) => ({
  id,
  nonce: "nonce",
  ...(i ? { method: "command" as const, checkId: id } : { method: "observation" as const }),
  status: "PASS" as const,
  expected: "ok",
  actual: "ok",
  ref: id,
}));
const proofs = {
  bindingId: binding.bindingId,
  rows,
  taskOutcome: "completed" as const,
  verdict: "pass" as const,
  delivery: { repo: "repo", ref: "main", sha: inputs.sourceSha, observed: true },
};
const run = (data: unknown = rows, p = proofs) => evaluate(policy, binding, data, p);
it("keeps pending mandatory review ineligible", () => {
  expect(evaluate(policy, binding, rows, { ...proofs, verdict: null })).toMatchObject({
    review: { required: true, completed: false, approved: false },
    delivery: { eligible: false },
  });
});

it("exempts only current investigations without a verdict from approval", () => {
  const investigation = parsePolicy({ ...raw, kind: "investigation" }, "investigate", ["unit", "lint"]);
  const bound = bindEvidence(investigation, inputs);
  const pending = { ...proofs, bindingId: bound.bindingId, verdict: null };
  expect(evaluate(investigation, bound, rows, pending)).toMatchObject({
    review: { required: false, completed: false, approved: false, verdict: null },
    delivery: { eligible: true },
  });
  for (const invalid of [
    { ...pending, verdict: "fail" as const },
    { ...pending, verdict: "changes_requested" as const },
    { ...pending, bindingId: binding.bindingId },
    { ...pending, delivery: { ...proofs.delivery, observed: false } },
  ]) {
    expect(evaluate(investigation, bound, rows, invalid).delivery.eligible).toBe(false);
  }
});

it("projects complete BLOCKED evidence without a reason", () => {
  const data = [{ ...rows[0], status: "BLOCKED" as const }, ...rows.slice(1)];
  const result = evaluate(policy, binding, data, { ...proofs, rows: data });
  expect(result.rows[0]).toMatchObject({ status: "BLOCKED", actual: "ok", ref: "AC1" });
  expect(result.blockers).toEqual(["AC1: BLOCKED"]);
});

it("checks workflow, names and strict policy", () => {
  for (const patch of [
    { extra: true },
    { scope: [] },
    { checks: ["unknown"] },
    { risks: ["api", "api"] },
    { fixtures: [""] },
    { kind: "report" },
  ])
    expect(() => parsePolicy({ ...raw, ...patch }, "feature", ["unit"])).toThrow();
  expect(() => parsePolicy(raw, "investigate", ["unit"])).toThrow();
});
it("invalidates each input and policy change", () => {
  for (const key of Object.keys(inputs)) {
    const v = inputs[key as keyof typeof inputs];
    const changed =
      typeof v === "number"
        ? 2
        : typeof v === "string"
          ? v.replace(/^./, "e")
          : key === "commands"
            ? [inputs.commands[0]!, { id: "lint", digest: "d".repeat(64) }]
            : key === "criteria"
              ? [{ id: "AC1", label: "changed" }]
              : ["new"];
    const next = bindEvidence(policy, { ...inputs, [key]: changed });
    expect(next.bindingId, key).not.toBe(binding.bindingId);
    expect(evaluate(policy, next, rows, proofs).mandatory).toBe("BLOCKED");
  }
  expect(bindEvidence({ ...policy, scope: ["other"] }, inputs).bindingId).not.toBe(binding.bindingId);
});
it("keeps all configured checks and rejects malformed claims", () => {
  expect(run()).toMatchObject({
    mandatory: "PASS",
    delivery: { eligible: true },
    review: { approved: true },
  });
  for (const data of [
    rows.slice(0, 2),
    [...rows, rows[0]],
    [...rows, { ...rows[0], id: "extra" }],
    ...[{ nonce: "old" }, { bindingId: "fake" }, { ref: "unsupported" }, { actual: "fake" }].map((p) => [
      { ...rows[0], ...p },
      ...rows.slice(1),
    ]),
  ])
    expect(run(data).mandatory).toBe("BLOCKED");
  expect(run(rows, { ...proofs, rows: rows.slice(1) }).mandatory).toBe("BLOCKED");
  expect(run(rows, { ...proofs, rows: rows.slice(0, 2) }).mandatory).toBe("BLOCKED");
});
it("preserves states and separates conclusions", () => {
  for (const status of ["FAIL", "BLOCKED", "NOT RUN"] as const) {
    const data = [rows[0]!, rows[1]!, { ...rows[2]!, status, reason: "problem" }];
    expect(evaluate(policy, binding, data, { ...proofs, rows: data })).toMatchObject({
      mandatory: status,
      delivery: { eligible: false },
    });
    expect(evaluate(policy, binding, rows, { ...proofs, rows: data }).mandatory).toBe("BLOCKED");
  }
  expect(evaluate(policy, binding, rows, { ...proofs, verdict: "fail" })).toMatchObject({
    mandatory: "PASS",
    review: { completed: true, approved: false },
    delivery: { eligible: false },
  });
  expect(evaluate(policy, binding, rows, { ...proofs, taskOutcome: "partial" }).delivery.eligible).toBe(
    false,
  );
  expect(
    evaluate(policy, binding, rows, { ...proofs, delivery: { ...proofs.delivery, observed: false } }).delivery
      .eligible,
  ).toBe(false);
});
it("pins history delivery to the target and keeps nonce out of the view", () => {
  const history = parsePolicy(
    { ...raw, kind: "history", targetRef: "refs/heads/main", originalTip: inputs.baseSha },
    "refactor",
    ["unit", "lint"],
  );
  const next = bindEvidence(history, inputs);
  const result = evaluate(history, next, rows, { ...proofs, bindingId: next.bindingId });
  expect(result.delivery.eligible).toBe(false);
  expect(result.rows[0]).not.toHaveProperty("nonce");
});
it("checks observations without configured commands", () => {
  const plain = parsePolicy({ ...raw, checks: [] }, "feature", []);
  const next = bindEvidence(plain, { ...inputs, commands: [], verifyIndex: null, verifyDigest: null });
  const proof = { ...proofs, bindingId: next.bindingId, rows: rows.slice(0, 1) };
  expect(evaluate(plain, next, proof.rows, proof).mandatory).toBe("PASS");
  expect(evaluate(plain, next, [], proof).mandatory).toBe("BLOCKED");
});
