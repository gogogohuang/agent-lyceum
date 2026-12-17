import { describe, expect, it } from "vitest";
import { nextReviewStep, type LedgerView } from "../src/solo-pipeline.js";

const e = (head: string, verdict: LedgerView["verdict"]): LedgerView => ({ impl_run_id: "r1", head, verdict });
const o = { implRunId: "r1", head: "h1", maxRounds: 2 };

describe("nextReviewStep", () => {
  it("reviews when the head has no entry", () => {
    expect(nextReviewStep([], o)).toEqual({ step: "review" });
  });
  it("finishes pass when the head passed", () => {
    expect(nextReviewStep([e("h1", "pass")], o)).toEqual({ step: "finish", review: "pass" });
  });
  it("finishes fail on a fail verdict (a human decides)", () => {
    expect(nextReviewStep([e("h1", "fail")], o)).toEqual({ step: "finish", review: "fail" });
  });
  it("asks for a fix after the first changes_requested", () => {
    expect(nextReviewStep([e("h1", "changes_requested")], o)).toEqual({ step: "fix", round: 1 });
  });
  it("reviews the new head after the fix", () => {
    expect(nextReviewStep([e("h1", "changes_requested")], { ...o, head: "h2" })).toEqual({ step: "review" });
  });
  it("is exhausted after the second changes_requested", () => {
    const entries = [e("h1", "changes_requested"), e("h2", "changes_requested")];
    expect(nextReviewStep(entries, { ...o, head: "h2" })).toEqual({ step: "finish", review: "exhausted" });
  });
  it("ignores other runs' entries", () => {
    expect(nextReviewStep([{ impl_run_id: "other", head: "h1", verdict: "pass" }], o)).toEqual({ step: "review" });
  });
});
