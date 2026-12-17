import { describe, expect, it } from "vitest";
import { driveReviewLoop, type LedgerView, type LoopDeps, nextReviewStep } from "../src/solo-pipeline.js";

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

function harness(verdicts: LedgerView["verdict"][]) {
  const ledger: LedgerView[] = [];
  let head = "h1";
  let n = 0;
  const events: string[] = [];
  const deps: LoopDeps = {
    implRunId: "r1",
    maxRounds: 2,
    readHead: () => head,
    readLedger: () => ledger,
    submit: async () => {
      const verdict = verdicts[n++]!;
      ledger.push({ impl_run_id: "r1", head, verdict });
      return { ok: true, text: `REVIEW_VERDICT: ${verdict}\nfinding ${n}` };
    },
    fix: async () => {
      head = `h${n + 1}`;
      return { ok: true };
    },
    record: (ev, data) => events.push(`${ev}:${String(data?.stage)}`),
  };
  return { deps, events };
}

describe("driveReviewLoop", () => {
  it("passes on the first review", async () => {
    const { deps } = harness(["pass"]);
    expect(await driveReviewLoop(deps)).toEqual({ review: "pass", needsHumanReview: false, rounds: 1 });
  });
  it("fixes once, then passes", async () => {
    const { deps, events } = harness(["changes_requested", "pass"]);
    const r = await driveReviewLoop(deps);
    expect(r).toEqual({ review: "pass", needsHumanReview: false, rounds: 2 });
    expect(events).toEqual(["stage-start:review", "stage-end:review", "stage-start:fix", "stage-end:fix", "stage-start:review", "stage-end:review"]);
  });
  it("is exhausted after two changes_requested and asks for a human", async () => {
    const { deps } = harness(["changes_requested", "changes_requested"]);
    expect(await driveReviewLoop(deps)).toEqual({ review: "exhausted", needsHumanReview: true, rounds: 2 });
  });
  it("hands a fail verdict to a human", async () => {
    const { deps } = harness(["fail"]);
    expect(await driveReviewLoop(deps)).toMatchObject({ review: "fail", needsHumanReview: true });
  });
  it("skips (and asks for a human) when the review cannot run", async () => {
    const { deps } = harness([]);
    deps.submit = async () => ({ ok: false, detail: "runtime-policy: no other runtime" });
    expect(await driveReviewLoop(deps)).toEqual({ review: "skipped", needsHumanReview: true, rounds: 0, reason: "runtime-policy: no other runtime" });
  });
  it("skips when a fix leaves the head unchanged", async () => {
    const { deps } = harness(["changes_requested"]);
    deps.fix = async () => ({ ok: true });
    expect(await driveReviewLoop(deps)).toMatchObject({ review: "skipped", needsHumanReview: true, reason: "fix-no-change" });
  });
});
