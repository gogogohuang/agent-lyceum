import { stageLogger } from "./stage-log.js";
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

export interface LoopDeps {
  implRunId: string;
  maxRounds: number;
  /** The run's result branch head now; undefined when nothing is committed. */
  readHead(): string | undefined;
  readLedger(): LedgerView[];
  submit(): Promise<{ ok: true; text: string } | { ok: false; detail: string }>;
  /** Reopen the run with the reviewer's findings; returns after the run ended again (verify included). */
  fix(findings: string, round: number): Promise<{ ok: true } | { ok: false; detail: string }>;
  record(event: string, data: Record<string, unknown>): void;
}
export interface LoopResult {
  review: ReviewOutcome | "skipped";
  needsHumanReview: boolean;
  rounds: number;
  reason?: string;
}

/** Review, and when changes are requested fix and review again, at most `maxRounds` reviews. Never throws for a refused review. */
export async function driveReviewLoop(d: LoopDeps): Promise<LoopResult> {
  const stage = stageLogger(d.record);
  let findings = "";
  let rounds = 0;
  const skipped = (reason: string): LoopResult => ({ review: "skipped", needsHumanReview: true, rounds, reason });
  for (let guard = 0; guard < d.maxRounds * 2 + 2; guard++) {
    const head = d.readHead();
    if (!head) return skipped("not-committed");
    const next = nextReviewStep(d.readLedger(), { implRunId: d.implRunId, head, maxRounds: d.maxRounds });
    if (next.step === "finish") return { review: next.review, needsHumanReview: next.review !== "pass", rounds };
    if (next.step === "review") {
      stage.start("review", { head, round: rounds + 1 });
      const r = await d.submit();
      if (!r.ok) {
        stage.end("review", { head, ok: false, detail: r.detail });
        return skipped(r.detail);
      }
      rounds++;
      findings = r.text;
      stage.end("review", { head, ok: true, round: rounds });
      continue;
    }
    stage.start("fix", { head, round: next.round });
    const f = await d.fix(findings, next.round);
    if (!f.ok) {
      stage.end("fix", { ok: false, detail: f.detail });
      return skipped(f.detail);
    }
    const after = d.readHead();
    stage.end("fix", { ok: true, head: after });
    if (after === head) return skipped("fix-no-change");
  }
  return skipped("loop-guard");
}
