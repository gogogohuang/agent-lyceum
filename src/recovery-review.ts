import path from "node:path";
import { sha256Of } from "./context-manifest.js";
import { isRealDir } from "./fs-util.js";
import { checkRecovery, record, requiredText } from "./recovery.js";
import { parseFindings } from "./review-findings.js";
import type { LedgerEntry } from "./review-ledger.js";
import type { RunState } from "./run-store.js";

export function saveReview(dir: string, entry: LedgerEntry, reply: string) {
  const loc = { head: entry.head, round: entry.attempt_no, attempt: entry.review_id };
  const id = record(dir, "review", entry.review_id, loc, {
    verdict: entry.verdict, evidence: entry.v === 2 ? entry.evidence : undefined, digest: sha256Of(JSON.stringify(entry)), runtime: entry.reviewer_runtime,
    next: entry.verdict === "changes_requested" ? "fix-or-escalate" : "gate",
  });
  for (const [i, finding] of parseFindings(reply).entries()) {
    record(dir, "finding", entry.review_id + "/" + i, loc, {
      ...finding, related: [id], status: "unresolved", cause: null, trigger: entry.review_id,
      expected: "satisfy review requirements", actual: finding.text, impact: entry.verdict,
      before: entry.head, after: null, prevention: null,
    });
  }
}

export function validateReviews(dir: string, rows: ReturnType<typeof checkRecovery>, entries: LedgerEntry[]) {
  for (const row of rows.filter((r) => r.source === "review")) {
    const entry = entries.find((e) => e.review_id === row.attempt);
    if (!entry || sha256Of(JSON.stringify(entry)) !== row.data.digest) throw new Error("Recovery blocked: missing or changed ledger entry");
  }
  const replies = new Map<string, string>();
  for (const e of entries) {
    if (e.v !== 2) continue;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(e.review_id) || !isRealDir(path.join(dir, "reviews"))) throw new Error("Invalid recovery review path");
    const reply = requiredText(path.join(dir, "reviews", e.review_id + ".md"));
    if (sha256Of(reply) !== e.reply_sha256) throw new Error("Recovery blocked: review reply digest mismatch");
    replies.set(e.review_id, reply);
  }
  return replies;
}

export function checkedLedger(dir: string, state: RunState, ledger: { entries: LedgerEntry[]; corrupt: boolean }) {
  if (!state.recovery) return ledger.entries;
  if (ledger.corrupt) throw new Error("Recovery blocked: corrupt review ledger");
  const rows = checkRecovery(dir, state);
  const entries = ledger.entries.filter((e) => e.impl_run_id === state.run_id);
  const replies = validateReviews(dir, rows, entries);
  // A stop just after the ledger append must never cause another paid review.
  for (const entry of entries) {
    const reply = replies.get(entry.review_id);
    if (reply !== undefined) saveReview(dir, entry, reply);
  }
  return entries;
}
