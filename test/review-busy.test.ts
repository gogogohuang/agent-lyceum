import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { createRunLog } from "../src/run-log.js";
import { loadRunState, saveRunState, newRunId } from "../src/run-store.js";
import { buildRunReport } from "../src/status.js";
import { submitReview, type SubmitOptions } from "../src/review-submit.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { git } from "./helpers.js";
import { evidenceReply, makeReviewFixture, type ReviewFixture } from "./review-fixture.js";

let fx: ReviewFixture;
afterEach(() => fx?.env.cleanup());

it.each([1, 2])("recovers reviewer contention before round %i", async (round) => {
  fx = makeReviewFixture({ crossRuntime: true });
  fx.setState((s) => {
    s.outcome = "completed";
  });
  fx.env.editProjectYaml((y) => y + "solo:\n  pipeline: { enabled: true, reviewer: fe-member }\n");
  const { home } = fx.env;
  const { runDir, runId } = fx;
  const log = path.join(runDir, "log.jsonl");
  const status = () => buildRunReport({ dir: runDir, state: loadRunState(runDir) }, fx.env.project());
  let release!: () => void;
  let holder!: ReturnType<typeof submitReview>;
  const other = newRunId();
  const otherDir = path.join(path.dirname(runDir), other);
  fs.cpSync(runDir, otherDir, { recursive: true });
  const state = loadRunState(runDir);
  git(fx.env.repo, "branch", "other", fx.head);
  saveRunState(otherDir, { ...state, run_id: other, result_branch: { ...state.result_branch!, branch: "other" } });
  const hold = async () => {
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    holder = submitReview({
      home,
      project: "demo",
      implRunId: other,
      reviewer: "fe-member",
      say: () => {},
      invoker: async (i) => {
        await new Promise<void>((resolve) => {
          release = resolve;
          ready();
        });
        return evidenceReply(i.userPrompt);
      },
    });
    await Promise.race([started, holder]);
  };
  let calls = 0;
  const d = {
    home,
    project: "demo",
    implRunId: runId,
    runDir,
    maxRounds: 2,
    reviewer: "fe-member",
    record: createRunLog(log, 0),
    submit: (o: SubmitOptions) =>
      submitReview({
        ...o,
        say: () => {},
        invoker: async (i) => evidenceReply(i.userPrompt, ++calls === round ? "pass" : "changes_requested"),
      }),
    followup: async () => {
      fx.fix("src/web/a.txt", "fixed");
      await hold();
      return { ok: true };
    },
  };
  if (round === 1) await hold();
  try {
    const result = await runPipelineReview(d);
    expect(result).toMatchObject({ review: "skipped", rounds: round - 1 });
    expect(result.reason).toContain("already being called");
    expect(calls).toBe(round - 1);
    expect(status().review_recovery).toBe("retry");
    expect(status().delivery).toMatchObject({ state: "blocked", reason: "review_busy" });
    expect(gateWithFacts(collectFacts(d))).toMatchObject({ ok: false, reason: round === 2 ? "wrong-version" : "no-entry" });
    await expect(runPipelineReview(d)).resolves.toMatchObject({ review: "skipped", rounds: round - 1 });
  } finally {
    release?.();
    expect(await holder).toMatchObject({ ok: true, entry: { impl_run_id: other, verdict: "pass" } });
  }
  expect(status().review_recovery).toBe("retry");
  const before = loadRunState(runDir);
  const saved = fs.readFileSync(log, "utf8");
  fs.writeFileSync(log, saved.replaceAll('"reviewerBusy":true', '"reviewerBusy":false'));
  expect(status().review_retryable).toBeUndefined();
  fs.writeFileSync(log, saved);
  fx.setState((s) => {
    s.result_branch!.base = before.result_branch!.head;
  });
  expect(status().review_retryable).toBeUndefined();
  fx.setState((s) => {
    s.result_branch!.base = fx.base;
  });
  const concurrent = await Promise.allSettled([runPipelineReview(d), runPipelineReview(d)]);
  expect(concurrent).toMatchObject([{ status: "fulfilled", value: { review: "pass", rounds: round } }, { status: "rejected" }]);
  expect(loadRunState(runDir)).toMatchObject({
    result_branch: before.result_branch,
    verify: before.verify,
    review_rounds: round,
  });
  expect(gateWithFacts(collectFacts(d))).toMatchObject({ ok: true, entry: { head: before.result_branch!.head } });
  const rows = fs
    .readFileSync(fx.ledger, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((e) => e.impl_run_id === runId);
  expect(rows.map((e) => e.verdict)).toEqual(round === 2 ? ["changes_requested", "pass"] : ["pass"]);
  expect(status().delivery?.state).toBe("deliverable");
  await expect(runPipelineReview(d)).rejects.toThrow(/eligible/);
  expect(calls).toBe(round);
});
