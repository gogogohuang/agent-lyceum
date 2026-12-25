import path from "node:path";
import { readRegularFileNoFollow } from "./fs-util.js";
import type { RunState } from "./run-store.js";

/** Only permit a retry when the first review was rejected for quota. A subsequent
 * completed first call is reconciled against its ledger, never submitted again. */
export function quotaReviewAction(s: RunState, dir: string): "retry" | "reconcile" | undefined {
  if (!s.solo_agent || s.end_reason !== "done" || s.outcome !== "completed" || s.workflow?.name === "investigate" ||
      s.review !== "skipped" || !s.needs_human_review) return;
  const rejected = s.review_reason === "call-failed" && s.review_rounds === 0;
  const stale = s.review_reason === "invalid-evidence" && s.review_rounds === 1;
  if (!rejected && !stale) return;
  try {
    const log = readRegularFileNoFollow(path.join(dir, "log.jsonl"));
    if (!log) return;
    const tail = log.toString("utf8").trimEnd().split("\n").slice(-4);
    const pop = () => JSON.parse(tail.pop() ?? "");
    const quota = (e: Record<string, unknown>) =>
      e.event === "stage-end" && e.stage === "pipeline" && e.review === "skipped" && e.rounds === 0 &&
      e.needs_human_review === true && typeof e.reason === "string" &&
      /^call-failed: The review call failed: (?:claude|codex) failed \(rate_limit, exit \d+\)\. Nothing was recorded; submit again\.$/.test(e.reason);
    const last = pop();
    if (rejected && quota(last)) return "retry";
    if (stale && !(last.event === "stage-end" && last.stage === "pipeline" && last.review === "skipped" &&
        last.rounds === 1 && last.needs_human_review === true && last.reason === "invalid-evidence: Solo review was skipped")) return;
    const finish = stale ? pop() : last;
    const start = pop();
    const head = s.result_branch?.head;
    if (head && start.event === "stage-start" && finish.event === "stage-end" && finish.ok === true &&
        [start, finish].every(e => e.stage === "review" && e.round === 1 && e.head === head) && quota(pop())) return "reconcile";
  } catch {
    return;
  }
}
