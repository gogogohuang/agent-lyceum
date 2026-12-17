import { collectFacts } from "./review-facts.js";
import { ledgerPath, readLedger } from "./review-ledger.js";
import { submitReview, type SubmitOptions } from "./review-submit.js";
import { loadRunState, saveRunState } from "./run-store.js";
import { driveReviewLoop, type LoopResult } from "./solo-pipeline.js";
import { stageLogger } from "./stage-log.js";

export interface PipelineRunDeps {
  home: string;
  project: string;
  implRunId: string;
  runDir: string;
  maxRounds: number;
  reviewer: string;
  /** Reopens the run with `text` as a follow-up and returns when it has ended again, verify included. */
  followup(text: string): Promise<{ ok: true } | { ok: false; detail: string }>;
  record(event: string, data: Record<string, unknown>): void;
  signal?: AbortSignal;
  /** Test seam: replaces `submitReview`. */
  submit?: (o: SubmitOptions) => ReturnType<typeof submitReview>;
}

/** Review the finished solo run, fix on `changes_requested`, and write how it ended on the run state. */
export async function runPipelineReview(d: PipelineRunDeps): Promise<LoopResult> {
  const submit = d.submit ?? submitReview;
  const result = await driveReviewLoop({
    implRunId: d.implRunId,
    maxRounds: d.maxRounds,
    readHead: () => collectFacts({ home: d.home, project: d.project, implRunId: d.implRunId }).head,
    readLedger: () => readLedger(ledgerPath(d.home, d.project)).entries,
    submit: async () => {
      const r = await submit({ home: d.home, project: d.project, implRunId: d.implRunId, reviewer: d.reviewer, signal: d.signal });
      return r.ok ? { ok: true, text: r.text } : { ok: false, detail: `${r.reason}: ${r.detail}` };
    },
    fix: (findings, round) => d.followup(`The independent review (round ${round}) asked for changes. Address every finding below, then report done again.\n\n${findings}`),
    record: d.record,
  });
  const state = loadRunState(d.runDir);
  state.review = result.review;
  state.needs_human_review = result.needsHumanReview;
  saveRunState(d.runDir, state);
  stageLogger(d.record).end("pipeline", { review: result.review, rounds: result.rounds, needs_human_review: result.needsHumanReview, ...(result.reason ? { reason: result.reason } : {}) });
  return result;
}
