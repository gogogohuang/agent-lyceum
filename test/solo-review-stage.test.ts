import { describe, expect, it } from "vitest";
import { afterSilence, afterVerdict, reopened } from "../src/solo-review-stage.js";
import type { ReviewReport, ReviewStage, ReviewVerdict, SoloReviewState } from "../src/solo-review.js";

const report: ReviewReport = { subject: "done", body: "body", from: "dev", head: "abc" };

function judged(verdict: ReviewVerdict, send_backs = 0): SoloReviewState & { stage: { kind: "judged" } } {
  return {
    v: 1,
    reviewer: "rev",
    send_backs,
    nudges: 1,
    segment_start: "2026-01-01T00:00:00Z",
    stage: { kind: "judged", source: "m1", n: 3, attempt: "a1", verdict, reply: { subject: "r", body: "b" }, report },
  };
}
function silent(nudges: number): SoloReviewState & { stage: { kind: "silent" } } {
  return {
    v: 1,
    reviewer: "rev",
    send_backs: 1,
    nudges,
    segment_start: "2026-01-01T00:00:00Z",
    stage: { kind: "silent", source: "m1", n: 3, attempt: "a1", exhausted: false, report },
  };
}

describe("afterVerdict", () => {
  it("pass finishes and closes", () => {
    const r = afterVerdict(judged("pass"));
    expect(r.action).toBe("finish");
    expect(r.next.stage).toEqual({ kind: "closed", source: "m1", n: 3, verdict: "pass" });
  });

  it.each([0, 1])("changes_requested with send_backs=%i sends back", (sb) => {
    const r = afterVerdict(judged("changes_requested", sb));
    expect(r.action).toBe("send_back");
    expect(r.next.send_backs).toBe(sb + 1);
    expect(r.next.keep_session).toBe(true);
    expect(r.next.stage).toEqual({ kind: "implementing" });
  });

  it("changes_requested at the limit finishes partial", () => {
    const r = afterVerdict(judged("changes_requested", 2));
    expect(r.action).toBe("finish_partial");
    expect(r.note).toContain("send-back limit");
    expect(r.next.stage.kind).toBe("closed");
  });

  it("fail finishes partial", () => {
    const r = afterVerdict(judged("fail"));
    expect(r.action).toBe("finish_partial");
    expect(r.next.stage).toEqual({ kind: "closed", source: "m1", n: 3, verdict: "fail" });
  });
});

describe("afterSilence", () => {
  it.each([0, 1])("nudges=%i nudges again", (n) => {
    const r = afterSilence(silent(n));
    expect(r.action).toBe("nudge");
    expect(r.next.nudges).toBe(n + 1);
    expect(r.next.stage).toEqual({ kind: "review", source: "m1", n: 4, report, nudged: true });
  });

  it("exhausted nudges finish partial", () => {
    const r = afterSilence(silent(2));
    expect(r.action).toBe("finish_partial");
    expect(r.note).toContain("verdict");
    expect(r.next.stage).toEqual({ kind: "closed", source: "m1", n: 3, verdict: "no-verdict" });
  });
});

describe("reopened", () => {
  it("zeroes counters, restarts the segment, drops closed and keep_session", () => {
    const closed: ReviewStage = { kind: "closed", source: "m1", n: 3, verdict: "fail" };
    const s: SoloReviewState = { ...judged("pass", 2), nudges: 2, keep_session: true, stage: closed };
    const r = reopened(s, "2026-02-02T00:00:00Z");
    expect(r.send_backs).toBe(0);
    expect(r.nudges).toBe(0);
    expect(r.segment_start).toBe("2026-02-02T00:00:00Z");
    expect(r.stage).toEqual({ kind: "implementing" });
    expect("keep_session" in r).toBe(false);
  });
});

describe("purity", () => {
  it("does not mutate input and is repeatable", () => {
    const j = judged("changes_requested", 1);
    const s = silent(1);
    const before = structuredClone([j, s]);
    expect(afterVerdict(j)).toEqual(afterVerdict(j));
    expect(afterSilence(s)).toEqual(afterSilence(s));
    expect(reopened(j, "x")).toEqual(reopened(j, "x"));
    expect([j, s]).toEqual(before);
  });
});
