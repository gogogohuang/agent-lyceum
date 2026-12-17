import { afterEach, expect, it } from "vitest";
import { makeEnv } from "./helpers.js";
import { planId, readPlan, writePlan, type Plan } from "../src/plan.js";

const env = makeEnv();
afterEach(() => env.cleanup());
it("hashes only the decision and publishes an immutable plan", () => {
  const base = { persona: null, skills: [] };
  const decision: Pick<Plan, "choice" | "baseline" | "source" | "playbook"> = {
    source: "deterministic",
    playbook: "unclassified",
    baseline: { ...base, persona_candidates: [] },
    choice: { ...base, tier: null, memory: { hint: "", scopes: [] } },
  };
  const plan: Plan = {
    ...decision,
    run: "r",
    v: 1,
    plan_id: planId(decision),
    at: new Date().toISOString(),
    declared_playbook: null,
    confidence: null,
    reasons: {},
    fallback_reason: "disabled",
    playbook_guideline: {},
  };
  const other = { ...plan, at: "later", confidence: 0.9, reasons: { tier: "ok" }, common_agent: { runtime: "codex" } };
  expect(planId(other)).toBe(plan.plan_id);
  expect(planId({ ...decision, choice: { ...decision.choice, persona: "x" } })).not.toBe(plan.plan_id);
  writePlan(env.root, plan);
  expect(readPlan(env.root)).toEqual(plan);
  expect(() => writePlan(env.root, plan)).toThrow();
});
