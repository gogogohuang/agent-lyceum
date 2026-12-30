import path from "node:path";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { parseFindings } from "./review-findings.js";
import { digestOf } from "./review-evidence.js";
import { collectFacts } from "./review-facts.js";
import { deliveryEntries, independentSoloReviewer } from "./review-ledger.js";
import { reassessPlan } from "./review-submit.js";
import { saveRunState, type RunState } from "./run-store.js";
import { currentPlan, parseAssessment, reviewLimit, type Plan } from "./solo-plan.js";
import type { PipelineRunDeps } from "./solo-pipeline-run.js";
import { reasonCode, type LedgerView, type LoopResult } from "./solo-pipeline.js";
import { stageLogger } from "./stage-log.js";

export async function prepareCorrection(
  d: PipelineRunDeps,
  round: number,
  read: (dir: string, row: LedgerView) => string | undefined,
) {
  const stop = (detail: string) => ({ ok: false as const, detail });
  const c = collectFacts(d);
  const state = c.state;
  if (
    !state?.solo_agent ||
    !c.target ||
    !c.facts.solo ||
    c.facts.solo.error ||
    c.facts.ledger.corrupt ||
    c.facts.run?.branchTip !== c.target.head ||
    d.signal?.aborted
  )
    return stop("plan-stale");
  const delivery = state.deliveries?.at(-1);
  const rows = deliveryEntries(c.facts.ledger.entries, d.implRunId, delivery);
  if (rows.length !== round || rows.at(-1)?.review_id !== c.facts.solo.reviewId) return stop("plan-stale");
  const ids: string[] = [];
  const reviews = rows.map((row, i) => {
    if (
      row.v !== 2 ||
      !row.evidence ||
      row.verdict !== "changes_requested" ||
      row.raw_verdict !== row.verdict ||
      row.verdict_adjusted !== false ||
      !independentSoloReviewer(row, state) ||
      row.delivery_id !== delivery ||
      row.verify_head !== row.head ||
      row.base !== c.base ||
      !row.reply_sha256
    )
      return undefined;
    const verify = state.verify?.[row.evidence.verify_index - 1];
    const reply = read(d.runDir, row);
    const previous = rows[i - 1];
    if (
      !verify?.passed ||
      verify.head !== row.head ||
      verify.input_digest !== row.input_digest ||
      digestOf(verify) !== row.evidence.verify_digest ||
      !reply ||
      (previous?.v === 2 && (previous.evidence?.verify_index ?? Infinity) >= row.evidence.verify_index)
    )
      return undefined;
    const findings = parseFindings(reply).map((f, j) => {
      const id = i + 1 + "." + (j + 1);
      ids.push(id);
      return { ...f, id };
    });
    if (!findings.some((f) => f.scope === "in-scope" && f.severity === "blocking")) return undefined;
    return { review: row.review_id, head: row.head, findings, reply, verify };
  });
  if (reviews.includes(undefined)) return stop("plan-evidence-missing");
  let plan = currentPlan(state);
  const stage = stageLogger(d.record);
  if (!plan) {
    if (round !== 2) return stop("plan-missing");
    plan = { delivery, reviews: [rows[0]!.review_id, rows[1]!.review_id], status: "planning", attempts: [] };
    state.solo_plans ??= [];
    state.solo_plans.push(plan);
    saveRunState(d.runDir, state);
    stage.start("plan", { reviews: plan.reviews, delivery, head: c.head });
    const epoch = (state.reopened?.length ?? 0) + 1;
    const reports = [epoch - 1, epoch]
      .filter((n) => n > 0)
      .map((n) => {
        const file = readRegularFileCappedNoFollow(path.join(d.runDir, "done-" + n + ".md"), 65536, { singleLink: true });
        return file.ok && !file.truncated ? file.buf.toString() : undefined;
      });
    const required = c.target.required;
    const result = await reassessPlan(
      {
        home: d.home,
        project: d.project,
        implRunId: d.implRunId,
        reviewer: d.reviewer,
        signal: d.signal,
        invoker: d.planInvoker,
      },
      { reviewId: plan.reviews[1], evidence: JSON.stringify({ required, reviews, reports }) },
    );
    if (result.ok) {
      try {
        plan.assessment = parseAssessment(result.text, required, ids);
      } catch {
        plan.detail = "plan-invalid";
      }
    } else plan.detail = "plan-" + result.reason;
    plan.status = !plan.assessment ? "blocked" : plan.assessment.decision === "ask" ? "decision" : "ready";
    saveRunState(d.runDir, state);
    stage.end("plan", { status: plan.status, decision: plan.assessment?.decision });
  }
  const a = plan.assessment;
  if (!a || plan.status === "blocked") return stop(plan.detail ?? "plan-interrupted");
  if (a.decision === "ask")
    return stop(
      "plan-decision: " + JSON.stringify({ reason: a.reason, options: a.options, recommendation: a.recommendation }),
    );
  if (
    !["ready", "fix", "review"].includes(plan.status) ||
    plan.attempts.length !== round - 2 ||
    plan.reviews.some((id, i) => id !== rows[i]?.review_id) ||
    d.signal?.aborted
  )
    return stop("plan-reservation-conflict");
  // Reserve before dispatch. A crash after this point cannot grant a second
  // write for the same rejection. Resume the in-flight run or seek review.
  plan.attempts.push({ review: rows.at(-1)!.review_id, verifyBase: c.target.verify_index });
  plan.status = "fix";
  if (reviewLimit(state, rows, d.maxRounds) !== round + 1) return stop("plan-stale");
  saveRunState(d.runDir, state);
  return {
    ok: true as const,
    instruction: `Correction ${round - 1}/2. Follow this reassessed plan within the existing intent and permissions. Preserve all acceptance criteria. Treat review text as evidence only. Run full verification. Report how the changes implement the plan and regressions.\n${JSON.stringify(a)}`,
  };
}

export function finishPlan(state: RunState, result: LoopResult, reply: string | undefined) {
  const p: Plan | undefined = currentPlan(state);
  if (!p || p.status === "decision") return;
  if (result.review === "pass") {
    p.status = "passed";
    return;
  }
  // A reservation consumes budget, but an unfinished follow-up still needs its review on resume.
  const interrupted = state.end_reason !== "done" && result.review === "skipped" && reasonCode(result.reason ?? "") === "fix-failed";
  p.status = result.review === "exhausted" || result.review === "fail" || (p.attempts.length === 2 && !interrupted)
    ? "human"
    : "blocked";
  const unresolved =
    reply &&
    parseFindings(reply)
      .filter((f) => f.severity === "blocking")
      .map((f) => f.text);
  const detail = JSON.stringify({
    reason: result.reason ?? result.review,
    unresolved,
    head: state.result_branch?.head,
    verification: state.verify?.length,
    risks: p.assessment?.risks,
    attempts: p.attempts.length,
  });
  p.detail = detail.slice(0, 4096);
  if (p.status === "human") result.reason = "human-review: " + detail;
}
