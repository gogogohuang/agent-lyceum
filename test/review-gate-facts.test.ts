import { describe, expect, it } from "vitest";
import type { GateFacts } from "../src/delivery-gate.js";
import { type CollectedFacts, type FactsProblemCode, gateWithFacts } from "../src/review-facts.js";

const H = "a".repeat(40);
const B = "b".repeat(40);

/** Facts as collectFacts would give them; only what gateWithFacts reads is filled. */
function collected(over: { facts?: Partial<GateFacts>; problem?: { reason: FactsProblemCode; detail: string }; entryDigest?: string }): CollectedFacts {
  const entry = {
    v: 1, impl_run_id: "r", review_id: "x", base: B, head: H, input_digest: over.entryDigest ?? "d1", verify_head: null,
    impl_runtime: "claude-code", reviewer_runtime: "codex", reviewer_model: null, verdict: "pass", attempt_no: 1, at: "t",
  } as const;
  const facts: GateFacts = {
    run: { id: "r", base: B, head: H, branchTip: H },
    verifyRequired: false,
    crossRuntimeRequired: false,
    ledger: { entries: [entry], corrupt: false },
    ...over.facts,
  };
  return { facts, verifyHead: null, projectDir: "/p", policy: { verifyRequired: false, crossRuntimeRequired: false }, runDir: "/r", ...(over.problem ? { problem: over.problem } : {}) };
}

describe("gateWithFacts", () => {
  it("a plain gate reason passes through untouched, problem or not", () => {
    const c = collected({ facts: { ledger: { entries: [], corrupt: false } } });
    expect(gateWithFacts(c)).toMatchObject({ ok: false, reason: "no-entry" });
    const moved = collected({ facts: { run: { id: "r", base: B, head: H, branchTip: B } }, problem: { reason: "requirements-unreadable", detail: "x" } });
    expect(gateWithFacts(moved)).toMatchObject({ ok: false, reason: "head-moved" });
  });

  it("a pass stays a pass", () => {
    expect(gateWithFacts(collected({ facts: { inputDigest: "d1" } }))).toMatchObject({ ok: true });
  });

  it("not-git replaces whatever the gate said", () => {
    const c = collected({ facts: { run: { id: "r" } }, problem: { reason: "not-git", detail: "/p is not a git repository" } });
    expect(gateWithFacts(c)).toEqual({ ok: false, reason: "not-git", detail: "/p is not a git repository" });
  });

  it.each(["requirements-too-large", "requirements-not-text", "requirements-unreadable"] as const)("%s replaces stale-input when the digest is missing", (reason) => {
    const c = collected({ problem: { reason, detail: "the detail" } }); // no inputDigest: the gate says stale-input
    expect(gateWithFacts(c)).toEqual({ ok: false, reason, detail: "the detail" });
  });

  it("stale-input is kept when the digest exists (the requirements really changed)", () => {
    const c = collected({ facts: { inputDigest: "d2" }, problem: { reason: "requirements-too-large", detail: "x" } });
    expect(gateWithFacts(c)).toMatchObject({ ok: false, reason: "stale-input" });
  });
});
