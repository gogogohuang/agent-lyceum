import * as isolation from "../src/isolation.js";
import { createRunLog } from "../src/run-log.js";
import { spawnSync } from "node:child_process";
import { buildRunReport } from "../src/status.js";
import { reviewRecovery } from "../src/review-quota.js";
import { submitReview, type SubmitOptions } from "../src/review-submit.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendEntry, type LedgerEntry } from "../src/review-ledger.js";
import { loadRunState } from "../src/run-store.js";
import { readStoredReply, runPipelineReview } from "../src/solo-pipeline-run.js";
import { FAIL, wake, evidenceReply, makeReviewFixture, type ReviewFixture } from "./review-fixture.js";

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

const reviewing = (f: ReviewFixture, verdicts: LedgerEntry["verdict"][]) => async (opts: SubmitOptions) =>
  submitReview({ ...opts, say: () => {}, invoker: async i => evidenceReply(i.userPrompt, verdicts.shift(), f.head) });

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

  it("keeps the safe Skill reason for delivery without copying raw review details", async () => {
    fx = makeReviewFixture();
    const skillIssue = "未載入 Skill（選取失敗，select / sandbox refused）";
    await run(fx, { submit: async () => ({ ok: false, reason: "call-failed", detail: "PRIVATE", skillIssue }) });
    const state = loadRunState(fx.runDir);
    expect(state).toMatchObject({ review: "skipped", needs_human_review: true, review_reason: "call-failed", skill_issue: skillIssue });
    expect(JSON.stringify(state)).not.toContain("PRIVATE");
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
    fx.setState(s => { s.skill_issue = "previous reviewer selection failed"; });
    await run(fx, { submit: reviewing(fx, ["changes_requested"]) });
    expect(loadRunState(fx.runDir)).toMatchObject({ review: "skipped", review_reason: "fix-no-change" });
    expect(loadRunState(fx.runDir).skill_issue).toBeUndefined();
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
    await expect(run(f, {
      submit: reviewing(f, ["changes_requested"]),
      followup: async () => { throw new Error("interrupted before fix"); },
    })).rejects.toThrow("interrupted before fix");
    expect(loadRunState(f.runDir).review).toBeUndefined();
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

  it("blocks after two changes_requested if the plan assessment is invalid", async () => {
    fx = makeReviewFixture();
    fx.setState(s => { s.skill_issue = "old reviewer warning"; });
    const f = fx;
    const r = await runPipelineReview({
      ...common(f),
      record: () => {},
      followup: async () => {
        f.fix("src/web/c.txt", "c\n");
        return { ok: true };
      },
      planInvoker: async () => ({ ok: true, text: "bad plan", exitCode: 0, timedOut: false }),
      submit: reviewing(f, ["changes_requested", "changes_requested"]),
    });
    expect(r).toMatchObject({ review: "skipped", needsHumanReview: true, rounds: 2, reason: "plan-invalid" });
    expect(loadRunState(f.runDir)).toMatchObject({ review: "skipped", needs_human_review: true });
    const state = loadRunState(f.runDir);
    expect(state.skill_issue).toBeUndefined();
    // Older runs can still have the warning persisted alongside a final verdict.
    state.review = "exhausted";
    state.skill_issue = "old reviewer warning";
    expect(buildRunReport({ dir: f.runDir, state }, f.env.project()).skill_issue).toBeUndefined();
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

describe("quota recovery with the original Solo reviewer", () => {
  const blocked = (cause = "rate_limit") => {
    const f = makeReviewFixture({ reviewerRuntime: "claude-code", wakes: [wake("lead", { runtime: "codex" })] });
    fx = f;
    f.setState(s => {
      s.outcome = "completed";
      s.review = "skipped";
      s.review_rounds = 0;
      s.needs_human_review = true;
      s.review_reason = "call-failed";
    });
    const log = path.join(f.runDir, "log.jsonl");
    // v0.85.0 records the failed review immediately before the pipeline summary.
    const record = createRunLog(log, 0);
    const reason = `call-failed: The review call failed: claude failed (${cause}, exit 1). Nothing was recorded; submit again.`;
    record("stage-start", { schema_version: 1, stage: "review", head: f.head, round: 1 });
    record("stage-end", { schema_version: 1, stage: "review", head: f.head, ok: false, detail: reason });
    record("stage-end", { schema_version: 1, stage: "pipeline", rounds: 0, review: "skipped", needs_human_review: true, reason });
    return { ...common(f), record, followup: async (): Promise<never> => { throw Error("unexpected rework"); } };
  };
  it("withdraws legacy auth recovery for a shared runtime only when cross_runtime is required", () => {
    const d = blocked("auth");
    const status = () => {
      const project = fx.env.project();
      return buildRunReport({ dir: d.runDir, state: loadRunState(d.runDir) },
        { ...project, pipeline: { ...project.pipeline, enabled: true, reviewer: d.reviewer } });
    };
    expect(status().review_recovery).toBe("retry");
    fx.setState(s => { s.wakes.push(wake("lead", { round: 2, runtime: "claude-code" })); });
    expect(status().review_recovery).toBe("retry");
    fx.env.editProjectYaml(y => y.replace("verify:", "verify:\n  cross_runtime: true"));
    expect(status()).not.toHaveProperty("review_retryable");
  });

  it("directs CLI submission to the same run and withdraws recovery after scope drift", () => {
    const d = blocked("auth");
    fs.appendFileSync(path.join(fx.env.config, "projects", "demo", "project.yaml"), "solo:\n  pipeline: { enabled: true, reviewer: fe-member }\n");
    const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--home", d.home, ...args, "-p", d.project], { encoding: "utf8" });
    const refused = cli("review", "submit", d.implRunId, "--reviewer", "missing-reviewer");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("resume " + d.implRunId);
    const status = () => {
      const r = cli("status", "--task-id", d.implRunId, "--json");
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout).run;
    };
    expect(status()).toMatchObject({ review_failure: "auth", review_recovery: "retry" });
    fs.appendFileSync(path.join(fx.runDir, "task.md"), "New scope");
    expect(status()).not.toHaveProperty("review_retryable");
  });

  it("saves approval and opens the gate after isolated review emits sandbox events", async ({ onTestFinished }) => {
    fx = makeReviewFixture();
    const config = path.join(fx.env.config, "preferences.yaml");
    fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace(/^(?:# )?runtime_access: .*/m, "runtime_access: require-read-isolation"));
    fx.setState(s => { s.outcome = "completed"; s.isolated = true; });
    const probe = vi.spyOn(isolation, "checkIsolation").mockImplementation(() => {});
    onTestFinished(() => probe.mockRestore());
    const log = path.join(fx.runDir, "log.jsonl");
    let calls = 0;
    const d = {
      ...common(fx),
      record: createRunLog(log, 0),
      followup: async (): Promise<never> => { throw Error("unexpected rework"); },
      submit: (o: SubmitOptions) => submitReview({ ...o, say: () => {}, invoker: async i => {
        expect(i.isolated).toBe("review");
        i.observeSandbox?.({
          profile: "macos-sandbox-exec", write: "os", workspace: "read-only", writable: ["scratch"],
          network: "loopback-relay", local_binding: "off", unix_sockets: "off",
        });
        return ++calls === 1 ? FAIL("codex failed (auth, exit 1)", { kind: "auth" }) : evidenceReply(i.userPrompt, "pass", fx.head);
      } }),
    };
    await expect(runPipelineReview(d)).resolves.toMatchObject({ review: "skipped", rounds: 0 });
    expect(reviewRecovery(loadRunState(d.runDir), d.runDir)?.action).toBe("retry");
    await expect(runPipelineReview(d)).resolves.toMatchObject({ review: "pass", rounds: 1 });
    const state = loadRunState(d.runDir);
    expect(state).toMatchObject({ review: "pass", review_rounds: 1, needs_human_review: false });
    expect(buildRunReport({ dir: d.runDir, state }, fx.env.project()).delivery?.state).toBe("deliverable");
    await expect(runPipelineReview(d)).rejects.toThrow(/eligible/);
    expect(calls).toBe(2);
    expect(fs.readFileSync(log, "utf8").match(/"event":"sandbox"/g)).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(fx.ledger, "utf8"))).toMatchObject({ verdict: "pass", head: fx.head });
  });

  it("recovers a provider auth failure through submit and rejects duplicate approval", async () => {
    fx = makeReviewFixture();
    fx.setState(s => { s.outcome = "completed"; });
    const d = {
      ...common(fx),
      record: createRunLog(path.join(fx.runDir, "log.jsonl"), 0),
      followup: async (): Promise<never> => { throw Error("unexpected rework"); },
    };
    const failed = await runPipelineReview({ ...d, submit: o => submitReview({
      ...o, say: () => {}, invoker: async () => FAIL("codex failed (auth, exit 1)", { kind: "auth" }),
    }) });
    expect(failed).toMatchObject({ rounds: 0, review: "skipped" });
    expect(reviewRecovery(loadRunState(d.runDir), d.runDir)).toMatchObject({ cause: "auth", attempts: 0 });
    const retry = { ...d, submit: reviewing(fx, ["pass"]) };
    await expect(runPipelineReview(retry)).resolves.toMatchObject({ review: "pass", rounds: 1 });
    await expect(runPipelineReview(retry)).rejects.toThrow(/eligible/);
    expect(fs.readFileSync(fx.ledger, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it.each([false, true])("never resubmits after interruption at ledger append (stage completed: %s)", async finished => {
    const d = blocked("auth");
    d.record("diagnostic");
    const head = fx.head;
    d.record("stage-start", { stage: "review", round: 1, head });
    d.record("sandbox", { role: "review" });
    const approval = await reviewing(fx, ["pass"])({ ...d, structured: true });
    if (!approval.ok) throw Error(approval.detail);
    if (finished) d.record("stage-end", { stage: "review", round: 1, head, ok: true });
    const ledger = fs.readFileSync(fx.ledger, "utf8");
    const resume = runPipelineReview({ ...d, submit: async () => { throw Error("duplicate review"); } });
    if (finished) await expect(resume).resolves.toMatchObject({ review: "pass", rounds: 1 });
    else await expect(resume).rejects.toThrow(/eligible/);
    expect(fs.readFileSync(fx.ledger, "utf8")).toBe(ledger);
  });

  it("does not reconcile across an intervening stage", () => {
    const d = blocked("auth");
    const review = { stage: "review", round: 1, head: fx.head };
    d.record("stage-start", review);
    d.record("stage-start", { stage: "verify" });
    d.record("stage-end", { ...review, ok: true });
    expect(reviewRecovery(loadRunState(d.runDir), d.runDir)).toBeUndefined();
  });

  it("limits repeated runtime failures separately from verdicts and binds retries", async () => {
    const d = blocked("auth");
    const submit = refused("call-failed", "The review call failed: claude failed (auth, exit 1). Nothing was recorded; submit again.");
    await runPipelineReview({ ...d, submit });
    const state = loadRunState(d.runDir);
    expect(reviewRecovery(state, d.runDir, d.reviewer)).toMatchObject({ cause: "auth", attempts: 1 });
    expect(reviewRecovery(state, d.runDir, "other")).toBeUndefined();
    expect(reviewRecovery({ ...state, verify: [] }, d.runDir)).toBeUndefined();
    await runPipelineReview({ ...d, submit });
    expect(loadRunState(d.runDir).review_rounds).toBe(0);
    await expect(runPipelineReview({ ...d, submit })).rejects.toThrow(/eligible/);
  });

  it("stops at changes requested without reopening implementation", async () => {
    const d = blocked("auth");
    const result = await runPipelineReview({ ...d, submit: reviewing(fx, ["changes_requested"]) });
    expect(result).toMatchObject({ rounds: 1, needsHumanReview: true, reason: "changes-requested" });
  });

  it.each(["auth", "rate_limit"])("gates the first approval against live facts after %s", async cause => {
    const d = blocked(cause);
    const before = loadRunState(d.runDir);
    const project = fx.env.project();
    const report = buildRunReport({ dir: d.runDir, state: before }, { ...project, pipeline: { ...project.pipeline, enabled: true, reviewer: d.reviewer } });
    expect(report).toMatchObject({ review_failure: cause, review_recovery: "retry", delivery: { state: "blocked", reason: cause === "auth" ? "review_auth" : "review_quota" } });
    const result = await runPipelineReview({ ...d, submit: reviewing(fx, ["pass"]) });
    const after = loadRunState(d.runDir);
    expect(after.run_id).toBe(before.run_id);
    expect(after.verify).toEqual(before.verify);
    expect(after.result_branch).toEqual(before.result_branch);
    expect(after.deliveries).toEqual(before.deliveries);
    expect(after.wakes).toEqual(before.wakes);
    expect(buildRunReport({ dir: d.runDir, state: after }, project).delivery?.state).toBe("deliverable");
    expect(result).toMatchObject({ review: "pass", rounds: 1, needsHumanReview: false });
    expect(loadRunState(d.runDir).review).toBe("pass");
  });

  it.each(["valid", "stale", "missing", "corrupt"])("rechecks a stored approval without submitting again (%s)", async kind => {
    const d = blocked();
    const head = fx.head;
    d.record("stage-start", { stage: "review", round: 1, head });
    const r = await reviewing(fx, ["pass"])({ ...d, structured: true });
    if (!r.ok) throw Error(r.detail);
    d.record("stage-end", { stage: "review", round: 1, head, ok: true });
    d.record("stage-end", { stage: "pipeline", review: "skipped", rounds: 1, needs_human_review: true,
      reason: "invalid-evidence: Solo review was skipped" });
    fx.setState(s => {
      s.review_rounds = 1;
      s.review_reason = "invalid-evidence";
      if (kind === "stale") s.verify![0]!.passed = false;
    });
    if (kind === "missing") fs.writeFileSync(fx.ledger, "");
    if (kind === "corrupt") fs.appendFileSync(fx.ledger, "{\n");
    const ledger = fs.readFileSync(fx.ledger, "utf8");
    const review = runPipelineReview({ ...d, submit: async () => { throw Error("unexpected review"); } });
    if (kind === "missing" || kind === "corrupt") await expect(review).rejects.toThrow(/ledger|approval/);
    else await expect(review).resolves.toMatchObject({ review: kind === "valid" ? "pass" : "skipped", rounds: 1 });
    expect(loadRunState(d.runDir).needs_human_review).toBe(kind !== "valid");
    expect(fs.readFileSync(fx.ledger, "utf8")).toBe(ledger);
  });
});
