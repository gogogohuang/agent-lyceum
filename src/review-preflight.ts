import fs from "node:fs";
import path from "node:path";
import { readRegularFileNoFollow } from "./fs-util.js";
import { evaluateReviewGate } from "./delivery-gate.js";
import { matchesBusyHistory } from "./review-quota.js";
import type { CollectedFacts } from "./review-facts.js";
import { matchesRuntimeSkip, attemptsFor, deliveryEntries } from "./review-ledger.js";
import type { SubmitRefusal } from "./review-submit.js";
import { workflowReview } from "./solo-evidence-proof.js";

export type ReviewPreflight =
  | { ok: true; head: string; base: string; changesRequested: number; workflow: ReturnType<typeof workflowReview> }
  | { ok: false; reason: SubmitRefusal; detail: string };

/**
 * Everything about a run, apart from who reviews it, that must hold before a review can be sent. `review submit` refuses with this
 * reason; the status display calls a run "waiting for review" only when this passes. Read-only.
 */
export function reviewPreflight(c: CollectedFacts, run: NonNullable<CollectedFacts["facts"]["run"]>, ledgerFile: string, busyRetry = false): ReviewPreflight {
  const no = (reason: SubmitRefusal, detail: string): ReviewPreflight => ({ ok: false, reason, detail });
  if (c.problem?.reason === "not-git") return no("not-git", `${c.problem.detail}. Reviews need a git repository with commits.`);
  const { head, base } = c;
  if (!head || !base) return no("not-committed", `Run ${run.id} has no committed result branch, so there is nothing fixed to review. Finish the run so it commits its work, then submit again.`);
  if (run.branchTip !== head) {
    return no("head-moved", `The result branch is at ${run.branchTip ?? "(missing)"}, not at the run's head ${head}. Review only what the run committed: put the branch back, or record the new commit with a follow-up run.`);
  }
  if (c.facts.ledger.corrupt) return no("ledger-corrupt", `The review ledger (${ledgerFile}) has a line that does not parse. Fix or remove that line first.`);
  if (c.policy.verifyRequired) {
    const v = run.verify;
    if (!v?.passed || !v.diffHash) return no("verify-missing", `Run ${run.id} has no passing verify bound to a tree. Let the run's verify pass on the committed work, then submit again. Verify runs only when the run reports \`completed\` (a run that reported \`partial\` skips it): there is no command that only re-runs verify, so resume the run with a follow-up that ends \`completed\`, then submit again.`);
    if (run.headTree !== v.diffHash) {
      return no("verify-stale", `Verify ran on tree ${v.diffHash}, but head ${head} has tree ${run.headTree ?? "(unknown)"}: files changed during or after verify. There is no command that only re-runs verify: resume the run with a follow-up that ends \`completed\`, then submit again.`);
    }
  }
  if (c.problem) return no(c.problem.reason, `${c.problem.detail}`);
  const solo = c.facts.solo;
  if (solo && !c.target) return no("verify-stale", c.verifyError ?? "No verified Solo target");
  const current = deliveryEntries(c.facts.ledger.entries, run.id, solo?.delivery);
  const { total, changesRequested } = attemptsFor(current, run.id);
  if ((solo ? total : changesRequested) >= (solo?.retryLimit ?? 2)) return no("retry-limit", `Run ${run.id} exhausted the review budget (${total} reviews, ${changesRequested} asking for changes). Seek human review. ${solo && !solo.delivery ? "Legacy run without delivery boundaries shares one budget." : ""}`);
  if (solo && c.state?.review_reason === "call-failed" && (busyRetry ? !matchesBusyHistory(c.state, current) : current.length)) {
    return no("verify-stale", "This delivery already has a review. Reconcile the recorded verdict before proceeding.");
  }
  let workflow: ReturnType<typeof workflowReview>;
  try {
    const previous = current.at(-1);
    const supplement = solo && previous?.head === head && previous.verdict === "pass" && c.policy.crossRuntimeRequired &&
      c.implRuntimes.includes(previous.reviewer_runtime);
    workflow = workflowReview(c.runDir, c.state, head, c.projectDir, supplement ? current.slice(0, -1) : current);
  } catch (error) {
    return no("verify-stale", String((error as Error)?.message ?? error).split("\n")[0] ?? "");
  }
  if (solo && !workflow && current.some(e => e.head === head && e.verdict !== "pass")) {
    return no("verify-stale", "This head was rejected. Fix the change and verify a new head before review.");
  }
  if ((solo || c.policy.crossRuntimeRequired) && !c.implRuntime) {
    return no("runtime-policy", `Review requires known implementation runtimes, but run ${run.id} has missing or conflicting writing runtime evidence.`);
  }
  if (c.facts.unknownPolicy) return no("runtime-policy", "Unknown Solo review policy. Resolve the original request before review.");
  return { ok: true, head, base, changesRequested, workflow };
}

/** Only waive the runtime comparison to establish that every other gate rule holds. */
export function supplementFor(c: CollectedFacts): string | undefined {
  const { state, facts } = c;
  const solo = facts.solo;
  if (!solo || !state || state.end_reason !== "done" || state.needs_human_review ||
      (state.review !== undefined && state.review !== "pass") || !facts.run || !c.target ||
      (state.outcome !== "completed" && state.outcome !== "partial") || !facts.crossRuntimeRequired) return;
  const gate = evaluateReviewGate(facts);
  if (gate.ok || gate.reason !== "runtime-policy") return;
  const other = evaluateReviewGate({ ...facts, crossRuntimeRequired: false });
  if (!other.ok || other.entry.v !== 2 || other.entry.supplements) return;
  const rows = deliveryEntries(facts.ledger.entries, state.run_id, solo.delivery);
  if (rows.some(row => row.head === c.head && row.verdict !== "pass") ||
      (state.review_rounds ?? 0) >= solo.retryLimit ||
      !reviewPreflight(c, facts.run, "review ledger").ok) return;
  return other.entry.review_id;
}

/** The pipeline refused the configured reviewer before invoking it. No verdict exists for this head. */
export function runtimeSkipFor(c: CollectedFacts): string | undefined {
  const { state, facts } = c;
  if (!state?.runtime_skip || !facts.run || !facts.solo || !c.implRuntime ||
      state.skill_issue || !c.target || !reviewPreflight(c, facts.run, "review ledger").ok) return;
  const gate = evaluateReviewGate(facts);
  if (gate.ok || (gate.reason !== "no-entry" && gate.reason !== "wrong-version")) return;
  const prior = deliveryEntries(facts.ledger.entries, state.run_id, facts.solo.delivery);
  const collision = facts.crossRuntimeRequired && matchesRuntimeSkip(state, c.implRuntime, prior);
  if (!collision && (!c.runtimePolicy?.source || !matchesRuntimeSkip(state, c.implRuntime, prior, c.runtimePolicy.source))) return;
  // Pre-call refusal never creates an attempt. A later attempt, even without
  // a verdict, must not be overwritten by this authorization.
  const previous = facts.ledger.entries.filter(e => e.impl_run_id === state.run_id).at(-1);
  const marker = path.join(c.runDir, "review-attempt");
  if (previous ? readRegularFileNoFollow(marker)?.toString() !== previous.review_id
    : fs.lstatSync(marker, { throwIfNoEntry: false })) return;
  return state.runtime_skip;
}
