import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendEntry, type LedgerEntry } from "../src/review-ledger.js";
import { loadRunState } from "../src/run-store.js";
import { readStoredReply, runPipelineReview } from "../src/solo-pipeline-run.js";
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
  const text = `FINDING: blocking in-scope | finding for ${head.slice(0, 7)}\nFINDING: nit in-scope | only a nit\nREVIEW_VERDICT: ${entry.verdict}`;
  // What the real `submitReview` does: the full reply lives next to the run.
  fs.mkdirSync(path.join(f.runDir, "reviews"), { recursive: true });
  fs.writeFileSync(path.join(f.runDir, "reviews", `${entry.review_id}.md`), text);
  return { ok: true as const, entry, text };
};

const common = (f: ReviewFixture) => ({
  home: f.env.home,
  project: "demo",
  implRunId: f.runId,
  runDir: f.runDir,
  maxRounds: 2,
  reviewer: "fe-member",
});

const refused = (reason: string, detail = "x") => async () => ({ ok: false as const, reason: reason as never, detail });

describe("runPipelineReview: review_reason on the run state (spec 36 D-11)", () => {
  const run = (f: ReviewFixture, over: Partial<Parameters<typeof runPipelineReview>[0]> = {}) =>
    runPipelineReview({ ...common(f), record: () => {}, followup: async () => ({ ok: true }), ...over });

  it("passes structured: true to the submit function", async () => {
    fx = makeReviewFixture();
    let seen: Parameters<NonNullable<Parameters<typeof runPipelineReview>[0]["submit"]>>[0] | undefined;
    await run(fx, { submit: async (o) => { seen = o; return refused("never")(); } });
    expect(seen?.structured).toBe(true);
  });

  it.each(["no-verdict", "no-findings", "inconsistent-verdict", "runtime-policy", "call-failed"])("a refused review (%s) is recorded as the submit reason code, without its detail", async (code) => {
    fx = makeReviewFixture();
    await run(fx, { submit: refused(code, "some detail text") });
    expect(loadRunState(fx.runDir)).toMatchObject({ review: "skipped", needs_human_review: true, review_reason: code });
  });

  it("not-committed: no committed head", async () => {
    fx = makeReviewFixture();
    fx.setState((s) => {
      delete s.result_branch;
    });
    await run(fx, { submit: refused("never") });
    expect(loadRunState(fx.runDir)).toMatchObject({ review: "skipped", review_reason: "not-committed" });
  });

  it("fix-no-change: the follow-up committed nothing", async () => {
    fx = makeReviewFixture();
    await run(fx, { submit: reviewing(fx, ["changes_requested"]) });
    expect(loadRunState(fx.runDir)).toMatchObject({ review: "skipped", review_reason: "fix-no-change" });
  });

  it("loop-guard: a review that never lands in the ledger", async () => {
    fx = makeReviewFixture();
    const f = fx;
    await run(f, { submit: async () => ({ ok: true as const, entry: entryFor(f, "pass", "x"), text: "REVIEW_VERDICT: pass" }) });
    expect(loadRunState(f.runDir)).toMatchObject({ review: "skipped", review_reason: "loop-guard" });
  });

  it("reply-missing and fix-failed", async () => {
    fx = makeReviewFixture();
    const f = fx;
    appendEntry(f.ledger, entryFor(f, "changes_requested", loadRunState(f.runDir).result_branch!.head));
    await run(f, { submit: refused("never") });
    expect(loadRunState(f.runDir)).toMatchObject({ review: "skipped", review_reason: "reply-missing" });
    fx.env.cleanup();
    fx = makeReviewFixture();
    await run(fx, { submit: reviewing(fx, ["changes_requested"]), followup: async () => ({ ok: false, detail: "boom" }) });
    expect(loadRunState(fx.runDir)).toMatchObject({ review: "skipped", review_reason: "fix-failed" });
  });

  it("a stored reply that does not match the ledger's digest is treated as missing", async () => {
    fx = makeReviewFixture();
    const f = fx;
    const head = loadRunState(f.runDir).result_branch!.head;
    const e = { ...entryFor(f, "changes_requested", head), v: 2 as const, reply_sha256: "0".repeat(64) } as LedgerEntry;
    appendEntry(f.ledger, e);
    fs.mkdirSync(path.join(f.runDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(f.runDir, "reviews", `${e.review_id}.md`), "FINDING: blocking in-scope | edited later\n");
    await run(f, { submit: refused("never"), followup: async () => { throw new Error("fix must not run"); } });
    expect(loadRunState(f.runDir)).toMatchObject({ review: "skipped", review_reason: "reply-missing" });
  });

  it("leaves review_reason out when the review did not end skipped, and clears an older one", async () => {
    fx = makeReviewFixture();
    fx.setState((s) => {
      s.review_reason = "no-findings";
    });
    await run(fx, { submit: reviewing(fx, ["pass"]) });
    const st = loadRunState(fx.runDir);
    expect(st.review).toBe("pass");
    expect("review_reason" in st).toBe(false);
  });

  it("(b) a re-entered pipeline after a recorded changes_requested fixes from the stored reply file", async () => {
    fx = makeReviewFixture();
    const f = fx;
    const first = await run(f, { submit: reviewing(f, ["changes_requested"]), followup: async () => ({ ok: true }) });
    expect(first.reason).toBe("fix-no-change");
    // The process is gone; the ledger and reviews/<id>.md remain. A new pipeline must not call the reviewer for this head.
    const texts: string[] = [];
    const again = await run(f, {
      submit: reviewing(f, ["pass"]),
      followup: async (t) => {
        texts.push(t);
        f.fix("src/web/d.txt", "d\n");
        return { ok: true };
      },
    });
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("finding for");
    expect(texts[0]).not.toContain("only a nit");
    expect(again).toMatchObject({ review: "pass" });
  });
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
    expect(texts[0]).not.toContain("only a nit");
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

describe("readStoredReply", () => {
  it("never reads through a <run>/reviews symlink", () => {
    fx = makeReviewFixture();
    const elsewhere = path.join(fx.env.root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, "rv1.md"), "FINDING: blocking in-scope | x\n");
    const entry = { impl_run_id: fx.runId, head: "h", verdict: "changes_requested" as const, review_id: "rv1" };
    fs.symlinkSync(elsewhere, path.join(fx.runDir, "reviews"));
    expect(readStoredReply(fx.runDir, entry)).toBeUndefined();
    fs.rmSync(path.join(fx.runDir, "reviews"));
    fs.mkdirSync(path.join(fx.runDir, "reviews"));
    fs.writeFileSync(path.join(fx.runDir, "reviews", "rv1.md"), "ok\n");
    expect(readStoredReply(fx.runDir, entry)).toBe("ok\n");
  });
});
