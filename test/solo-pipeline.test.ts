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

const BLOCK = "FINDING: blocking in-scope | Add the missing test.";
const NIT = "FINDING: nit in-scope | Rename the helper.";
const OUT = "FINDING: blocking out-of-scope | The old module is slow.";

function harness(verdicts: LedgerView["verdict"][], reply = `${BLOCK}\n${NIT}\n${OUT}`) {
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
      ledger.push({ impl_run_id: "r1", head, verdict, review_id: `rv${n}` });
      return { ok: true, text: `REVIEW_VERDICT: ${verdict}\nfinding ${n}` };
    },
    readReply: (entry) => (entry.review_id ? reply : undefined),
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
  it("(a) hands the fix round only the blocking in-scope findings, not nits or out-of-scope ones", async () => {
    const { deps } = harness(["changes_requested", "pass"]);
    const seen: string[] = [];
    const fix = deps.fix;
    deps.fix = async (findings, round) => {
      seen.push(findings);
      return fix(findings, round);
    };
    await driveReviewLoop(deps);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("Add the missing test.");
    expect(seen[0]).not.toContain("Rename the helper.");
    expect(seen[0]).not.toContain("The old module is slow.");
  });
  it("(b) after a restart the fix round reads the findings from the stored reply, not from memory", async () => {
    const { deps } = harness([]);
    // The ledger already holds the review: a new loop (as after `resume`) never saw the reviewer's text.
    const ledger: LedgerView[] = [{ impl_run_id: "r1", head: "h1", verdict: "changes_requested", review_id: "rv-old" }];
    const asked: string[] = [];
    const seen: string[] = [];
    let head = "h1";
    const r = await driveReviewLoop({
      ...deps,
      readHead: () => head,
      readLedger: () => ledger,
      readReply: (entry) => {
        asked.push(entry.review_id ?? "");
        return `${NIT}\n${BLOCK}`;
      },
      submit: async () => {
        ledger.push({ impl_run_id: "r1", head, verdict: "pass", review_id: "rv-new" });
        return { ok: true, text: "REVIEW_VERDICT: pass" };
      },
      fix: async (findings) => {
        seen.push(findings);
        head = "h2";
        return { ok: true };
      },
    });
    expect(asked).toEqual(["rv-old"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("Add the missing test.");
    expect(seen[0]).not.toContain("Rename the helper.");
    expect(r).toMatchObject({ review: "pass" });
  });
  it("decides the step and picks the reply entry from one ledger snapshot (a manual pass landing between two reads is ignored)", async () => {
    const { deps } = harness(["changes_requested"]);
    const snap1: LedgerView[] = [{ impl_run_id: "r1", head: "h1", verdict: "changes_requested", review_id: "rv-old" }];
    const snap2: LedgerView[] = [...snap1, { impl_run_id: "r1", head: "h1", verdict: "pass", review_id: "rv-manual" }];
    let reads = 0;
    let head = "h1";
    const asked: string[] = [];
    const seen: string[] = [];
    const r = await driveReviewLoop({
      ...deps,
      readHead: () => head,
      readLedger: () => (++reads === 1 ? snap1 : snap2),
      readReply: (entry) => {
        asked.push(entry.review_id ?? "");
        return entry.review_id === "rv-old" ? BLOCK : undefined;
      },
      submit: async () => ({ ok: true, text: "REVIEW_VERDICT: pass" }),
      fix: async (findings) => {
        seen.push(findings);
        head = "h2";
        return { ok: true };
      },
    });
    expect(asked).toEqual(["rv-old"]);
    expect(seen).toHaveLength(1);
    expect(r.reason).not.toBe("reply-missing");
  });
  it("skips with reply-missing when the stored reply cannot be read, and does not call fix", async () => {
    const { deps } = harness(["changes_requested"]);
    deps.readReply = () => undefined;
    deps.fix = async () => {
      throw new Error("fix must not run");
    };
    expect(await driveReviewLoop(deps)).toMatchObject({ review: "skipped", needsHumanReview: true, reason: "reply-missing" });
  });
  it("skips with no-findings when the stored reply holds no blocking in-scope finding, and does not call fix", async () => {
    const { deps } = harness(["changes_requested"], `${NIT}\n${OUT}`);
    deps.fix = async () => {
      throw new Error("fix must not run");
    };
    expect(await driveReviewLoop(deps)).toMatchObject({ review: "skipped", needsHumanReview: true, reason: "no-findings" });
  });
  it("names a failed fix round fix-failed and keeps the detail", async () => {
    const { deps } = harness(["changes_requested"]);
    deps.fix = async () => ({ ok: false, detail: "the follow-up ended failed" });
    expect(await driveReviewLoop(deps)).toMatchObject({ review: "skipped", reason: "fix-failed: the follow-up ended failed" });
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
