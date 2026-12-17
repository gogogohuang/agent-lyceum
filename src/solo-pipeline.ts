export type Verdict = "pass" | "changes_requested" | "fail";
export interface LedgerView {
  impl_run_id: string;
  head: string;
  verdict: Verdict;
}
export type ReviewOutcome = "pass" | "exhausted" | "fail";
export type NextStep = { step: "review" } | { step: "fix"; round: number } | { step: "finish"; review: ReviewOutcome };

/**
 * What the review loop does next, from the ledger alone. `maxRounds` counts `changes_requested` verdicts of the run,
 * the same count `submitReview` uses for its retry-limit, so the two never disagree.
 */
export function nextReviewStep(entries: readonly LedgerView[], o: { implRunId: string; head: string; maxRounds: number }): NextStep {
  const mine = entries.filter((x) => x.impl_run_id === o.implRunId);
  const requested = mine.filter((x) => x.verdict === "changes_requested").length;
  const last = [...mine].reverse().find((x) => x.head === o.head);
  if (last?.verdict === "pass") return { step: "finish", review: "pass" };
  if (last?.verdict === "fail") return { step: "finish", review: "fail" };
  if (last?.verdict === "changes_requested") return requested >= o.maxRounds ? { step: "finish", review: "exhausted" } : { step: "fix", round: requested };
  return requested >= o.maxRounds ? { step: "finish", review: "exhausted" } : { step: "review" };
}
