import { describe, expect, it } from "vitest";
import { awaitsReview, isOpen, runLabel } from "../web/src/client/view";

const ended = (extra: Record<string, unknown> = {}) => ({ state: "ended", outcome: "completed", outcome_verified: true, end_reason: "done", ...extra }) as never;

describe("web: a solo run's review", () => {
  it("a run with no pipeline review reads as before", () => {
    expect(runLabel(ended())).toBe("完成");
    expect(awaitsReview(ended())).toBe(false);
    expect(isOpen(ended())).toBe(false);
  });
  it("keeps runtime recovery blocked and distinguishes reconciliation", () => {
    const run = { review: "skipped", review_recovery: "retry", review_failure: "auth", delivery: { state: "blocked" } };
    expect(runLabel(ended(run))).toBe("獨審登入失敗");
    expect(isOpen(ended(run))).toBe(true);
    expect(runLabel(ended({ ...run, review_recovery: "reconcile" }))).toBe("待核對既有獨審");
  });
  it("keeps a same-runtime pass open when the live gate rejects it", () => {
    const run = ended({ review: "pass", delivery: { state: "blocked", evidence: { gate: "rejected" }, details: { gateReason: "runtime-policy" } } });
    expect(runLabel(run)).toBe("受阻");
    expect(isOpen(run)).toBe(true);
  });
  it("keeps a deferred runtime review open until the gate passes", () => {
    const run = ended({ review: "skipped", delivery: { state: "in_review", reason: "review_pending", evidence: { gate: "rejected" } } });
    expect(runLabel(run)).toBe("待審查");
    expect(isOpen(run)).toBe(true);
    const reviewed = ended({ review: "pass", delivery: { state: "deliverable", evidence: { gate: "passed" } } });
    expect(runLabel(reviewed)).toBe("可交付");
    expect(isOpen(reviewed)).toBe(false);
  });
  it("a reviewed pass says so and leaves the open list", () => {
    expect(runLabel(ended({ review: "pass" }))).toBe("完成（審查通過）");
    expect(awaitsReview(ended({ review: "pass" }))).toBe(false);
    expect(isOpen(ended({ review: "pass" }))).toBe(false);
  });
  it.each(["exhausted", "fail", "skipped"])("a completed run whose review ended %s needs a person, and stays on the open list", (review) => {
    expect(runLabel(ended({ review }))).toBe("完成（待人工審查）");
    expect(awaitsReview(ended({ review }))).toBe(true);
    expect(isOpen(ended({ review }))).toBe(true);
  });
  it("needs_human_review alone is enough, even next to a pass", () => {
    expect(runLabel(ended({ needs_human_review: true }))).toBe("完成（待人工審查）");
    expect(isOpen(ended({ review: "pass", needs_human_review: true }))).toBe(true);
  });
  it("only an ended run awaits review: a running or interrupted one keeps its own label", () => {
    expect(awaitsReview({ state: "running", review: "fail" } as never)).toBe(false);
    expect(runLabel({ state: "running", outcome_verified: false, review: "fail" } as never)).toBe("執行中");
    expect(runLabel({ state: "ended", outcome: "partial", outcome_verified: true, review: "pass" } as never)).toBe("部分完成");
  });
  it("an unverified outcome keeps the unverified label", () => {
    expect(runLabel({ state: "ended", outcome: "completed", outcome_verified: false, end_reason: "done", review: "pass" } as never)).toBe("完成（未驗證）");
  });
});
