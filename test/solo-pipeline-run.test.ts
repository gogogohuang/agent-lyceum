import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { appendEntry, type LedgerEntry } from "../src/review-ledger.js";
import { loadRunState } from "../src/run-store.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { makeReviewFixture, type ReviewFixture } from "./review-fixture.js";

let fx: ReviewFixture;
afterEach(() => fx?.env.cleanup());

const entryFor = (f: ReviewFixture, verdict: LedgerEntry["verdict"], head: string): LedgerEntry => ({
  v: 1,
  impl_run_id: f.runId,
  review_id: randomUUID(),
  base: f.base,
  head,
  input_digest: "d".repeat(64),
  verify_head: head,
  impl_runtime: "claude-code",
  reviewer_runtime: "codex",
  reviewer_model: null,
  verdict,
  attempt_no: 1,
  at: new Date().toISOString(),
});

/** A fake `submitReview`: records the next verdict for the run's current head, the way the real one does. */
const reviewing = (f: ReviewFixture, verdicts: LedgerEntry["verdict"][]) => async () => {
  const head = loadRunState(f.runDir).result_branch!.head;
  const entry = entryFor(f, verdicts.shift()!, head);
  appendEntry(f.ledger, entry);
  return { ok: true as const, entry, text: `REVIEW_VERDICT: ${entry.verdict}\nfinding for ${head.slice(0, 7)}` };
};

const common = (f: ReviewFixture) => ({
  home: f.env.home,
  project: "demo",
  implRunId: f.runId,
  runDir: f.runDir,
  maxRounds: 2,
  reviewer: "fe-member",
});

describe("runPipelineReview", () => {
  it("writes review pass on the run state", async () => {
    fx = makeReviewFixture();
    const events: string[] = [];
    const r = await runPipelineReview({ ...common(fx), followup: async () => ({ ok: true }), record: (e, data) => events.push(`${e}:${String(data?.stage)}`), submit: reviewing(fx, ["pass"]) });
    expect(r).toMatchObject({ review: "pass", needsHumanReview: false, rounds: 1 });
    expect(loadRunState(fx.runDir)).toMatchObject({ review: "pass", needs_human_review: false });
    expect(events.at(-1)).toBe("stage-end:pipeline");
  });

  it("fixes once on changes_requested with the reviewer's findings, then passes", async () => {
    fx = makeReviewFixture();
    const f = fx;
    const texts: string[] = [];
    const r = await runPipelineReview({
      ...common(f),
      record: () => {},
      followup: async (t) => {
        texts.push(t);
        f.fix("src/web/b.txt", "b\n");
        return { ok: true };
      },
      submit: reviewing(f, ["changes_requested", "pass"]),
    });
    expect(r).toMatchObject({ review: "pass", rounds: 2 });
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("round 1");
    expect(texts[0]).toContain("finding for");
    expect(loadRunState(f.runDir).review).toBe("pass");
  });

  it("is exhausted after two changes_requested and asks for a human", async () => {
    fx = makeReviewFixture();
    const f = fx;
    const r = await runPipelineReview({
      ...common(f),
      record: () => {},
      followup: async () => {
        f.fix("src/web/c.txt", "c\n");
        return { ok: true };
      },
      submit: reviewing(f, ["changes_requested", "changes_requested"]),
    });
    expect(r).toMatchObject({ review: "exhausted", needsHumanReview: true, rounds: 2 });
    expect(loadRunState(f.runDir)).toMatchObject({ review: "exhausted", needs_human_review: true });
  });

  it("records skipped and asks for a human when the review is refused", async () => {
    fx = makeReviewFixture();
    const r = await runPipelineReview({
      ...common(fx),
      record: () => {},
      followup: async () => ({ ok: true }),
      submit: async () => ({ ok: false as const, reason: "runtime-policy" as const, detail: "no other runtime" }),
    });
    expect(r).toMatchObject({ review: "skipped", needsHumanReview: true });
    expect(r.reason).toContain("runtime-policy");
    expect(loadRunState(fx.runDir)).toMatchObject({ review: "skipped", needs_human_review: true });
  });
});
