import { parseFindings } from "./review-findings.js";
import { stageLogger } from "./stage-log.js";
export type Verdict = "pass" | "changes_requested" | "fail";
export interface LedgerView {
  impl_run_id: string;
  head: string;
  verdict: Verdict;
  /** The review's id and the digest of its stored reply; absent on a ledger line that predates reply files. */
  review_id?: string;
  reply_sha256?: string;
  content?: string;
  delivery_id?: string;
}
export type ReviewOutcome = "pass" | "exhausted" | "fail";
export type NextStep = { step: "plan"; round: number } | { step: "review" } | { step: "fix"; round: number } | { step: "finish"; review: ReviewOutcome };

/**
 * Decide from one delivery snapshot. Additional rounds require durable reservations.
 */
export function nextReviewStep(entries: readonly LedgerView[], o: { implRunId: string; head: string; maxRounds: number; content?: string; reserved?: number }): NextStep {
  const mine = entries.filter((x) => x.impl_run_id === o.implRunId);
  const used = mine.length;
  const limit = o.maxRounds + Math.min(2, o.reserved ?? 0);
  const last = [...mine].reverse().find((x) => x.head === o.head && x.content === o.content);
  if (last?.verdict === "pass") return { step: "finish", review: "pass" };
  if (last?.verdict === "fail") return { step: "finish", review: "fail" };
  if (o.maxRounds === 2 && used >= 2 && used <= 3 && last === mine.at(-1) &&
      mine.every(e => e.verdict === "changes_requested" && e.review_id && e.delivery_id === last?.delivery_id) &&
      new Set(mine.map(e => e.review_id)).size === used &&
      new Set(mine.map(e => JSON.stringify([e.head,e.content]))).size === used)
    return { step: "plan", round: used };
  if (last?.verdict === "changes_requested") return used >= o.maxRounds ? { step: "finish", review: "exhausted" } : { step: "fix", round: used };
  return used >= limit ? { step: "finish", review: "exhausted" } : { step: "review" };
}

export interface LoopDeps {
  implRunId: string;
  reviewOnly?: boolean;
  priorRounds?: number;
  maxRounds: number;
  /** The run's result branch head now; undefined when nothing is committed. */
  readHead(): string | undefined;
  reserved?(): number;
  plan?(round: number): Promise<{ ok: true; instruction: string } | { ok: false; detail: string }>;
  readLedger(): LedgerView[];
  reportContent?(): string | undefined;
  submit(): Promise<{ ok: true; text: string } | { ok: false; detail: string }>;
  /** The stored full reply of a recorded review (`reviews/<review_id>.md`); undefined when it is missing or does not match its digest. */
  readReply(entry: LedgerView): string | undefined;
  /** Reopen the run with the blocking, in-scope findings of the latest review; returns after the run ended again (verify included). */
  fix(findings: string, round: number): Promise<{ ok: true } | { ok: false; detail: string }>;
  record(event: string, data: Record<string, unknown>): void;
}
/** The short code of a `LoopResult.reason`: the part before the first `: `, which is a code in every case. */
export function reasonCode(reason: string): string {
  return /^[a-z0-9-]+(?=: |$)/.exec(reason)?.[0] ?? "unknown";
}
export interface LoopResult {
  review: ReviewOutcome | "skipped";
  needsHumanReview: boolean;
  rounds: number;
  reason?: string;
}

/** Review, and when changes are requested fix and review again, with at most two reserved post-plan corrections. Never throws for a refused review. */
export async function driveReviewLoop(d: LoopDeps): Promise<LoopResult> {
  const stage = stageLogger(d.record);
  let rounds = d.priorRounds ?? 0;
  let submittedFor: string | undefined;
  const skipped = (reason: string): LoopResult => ({ review: "skipped", needsHumanReview: true, rounds, reason });
  for (let guard = 0; guard < d.maxRounds * 2 + 6; guard++) {
    const head = d.readHead();
    if (!head) return skipped("not-committed");
    const ledger = d.readLedger(); // one snapshot: the next step and the reply entry below must come from the same entries
    const content = d.reportContent?.();
    const next = nextReviewStep(ledger, { implRunId: d.implRunId, head, content, maxRounds: d.maxRounds, reserved: d.reserved?.() });
    if (next.step === "finish") return { review: next.review, needsHumanReview: next.review !== "pass", rounds };
    if (next.step === "review") {
      const version = JSON.stringify([head, content]);
      if (d.reviewOnly && rounds > (d.priorRounds ?? 0)) return skipped("missing-ledger");
      if (submittedFor === version) return skipped("loop-guard");
      submittedFor = version;
      stage.start("review", { head, round: rounds + 1 });
      const r = await d.submit();
      if (!r.ok) {
        stage.end("review", { head, ok: false, detail: r.detail });
        return skipped(r.detail);
      }
      rounds++;
      stage.end("review", { head, ok: true, round: rounds });
      continue;
    }
    if (d.reviewOnly) return skipped("changes-requested");
    if (next.step === "plan" && !d.plan) return { review: "exhausted", needsHumanReview: true, rounds };
    // From the stored reply of the latest review of this head, so a restart between review and fix loses nothing (spec 36 D-10).
    const latest = ledger.filter((x) => x.impl_run_id === d.implRunId && x.head === head && x.content === content).at(-1);
    const reply = latest ? d.readReply(latest) : undefined;
    if (reply === undefined) return skipped("reply-missing");
    const blocking = parseFindings(reply).filter((x) => x.severity === "blocking" && x.scope === "in-scope");
    if (blocking.length === 0) return skipped("no-findings");
    let instruction = "";
    if (next.step === "plan" && d.plan) {
      const result = await d.plan(next.round);
      if (!result.ok) return skipped(result.detail);
      instruction = result.instruction + "\n\nLatest blocking findings:\n";
    }
    stage.start("fix", { head, round: next.round });
    const f = await d.fix(instruction + blocking.map((x) => `- ${x.text}`).join("\n"), next.round);
    if (!f.ok) {
      stage.end("fix", { ok: false, detail: f.detail });
      return skipped(`fix-failed: ${f.detail}`);
    }
    const after = d.readHead();
    stage.end("fix", { ok: true, head: after });
    if (after === head && content === d.reportContent?.()) return skipped("fix-no-change");
  }
  return skipped("loop-guard");
}
