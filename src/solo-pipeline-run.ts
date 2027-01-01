import { currentPlan, reviewLimit } from "./solo-plan.js";
import { prepareCorrection, finishPlan } from "./solo-plan-run.js";
import { matchesBusyHistory, quotaReviewAction, reviewBinding, reviewRecovery, reviewerSettings } from "./review-quota.js";
import { realpathSync } from "node:fs";
import { readSnapshot } from "./solo-evidence-finalize.js";
import { reportReview } from "./solo-evidence-proof.js";
import { checkedLedger } from "./recovery-review.js";
import { record } from "./recovery.js";
import { collectFacts, gateWithFacts } from "./review-facts.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { isRealDir, readRegularFileNoFollow } from "./fs-util.js";
import { deliveryEntries, ledgerPath, readLedger } from "./review-ledger.js";
import { submitReview, type SubmitOptions } from "./review-submit.js";
import { loadRunState, saveRunState } from "./run-store.js";
import { driveReviewLoop, type LedgerView, type LoopResult, reasonCode } from "./solo-pipeline.js";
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
  planInvoker?: SubmitOptions["invoker"];
  /** Test seam: replaces `submitReview`. */
  submit?: (o: SubmitOptions) => ReturnType<typeof submitReview>;
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The stored reply of a recorded review. undefined when the id is not a plain file name, the file is not a regular file, or its bytes do not match the ledger's digest. */
export function readStoredReply(runDir: string, entry: LedgerView): string | undefined {
  const id = entry.review_id;
  if (!id || !ID_RE.test(id)) return undefined;
  if (!isRealDir(path.join(runDir, "reviews"))) return undefined; // O_NOFOLLOW below covers only the file name, not a symlinked directory
  const bytes = readRegularFileNoFollow(path.join(runDir, "reviews", `${id}.md`));
  if (!bytes) return undefined;
  if (entry.reply_sha256 && createHash("sha256").update(bytes).digest("hex") !== entry.reply_sha256) return undefined;
  return bytes.toString("utf8");
}

/** Review the finished solo run, fix on `changes_requested`, and write how it ended on the run state. */
export async function runPipelineReview(d: PipelineRunDeps): Promise<LoopResult> {
  const submit = d.submit ?? submitReview;
  let skillIssue: string | undefined;
  let submitted = false;
  let reserved = 0;
  let busy = false;
  let binding: string | undefined;
  let runtimeSkip: string | undefined;
  function currentSnapshot() {
    const marker = loadRunState(d.runDir).verify_done;
    if (!marker?.snapshotId) return;
    const snapshot = readSnapshot(realpathSync(d.runDir), marker);
    return { snapshot, id: marker.snapshotId };
  }
  const initial = loadRunState(d.runDir);
  const recovery = reviewRecovery(initial, d.runDir, d.reviewer, d.home);
  const action = recovery?.action;
  // History has its own verified target-ref retry and ledger replay path.
  const history = initial.review && !action && currentSnapshot()?.snapshot.policy.kind === "history";
  const restoredHistory = history && initial.review === "skipped" &&
    initial.review_reason === "verify-stale" && initial.review_rounds === 0;
  const replayHistory = history && (initial.review === "pass" || initial.review === "fail");
  if (initial.review && !action && !restoredHistory && !replayHistory) throw new Error("Review recovery is not eligible");
  // Capture before dispatch so a concurrent settings change cannot authorize a retry.
  let settings: string | null = null;
  try {
    settings = reviewerSettings(d.home, d.project, d.reviewer).digest;
  } catch {
    // Preserve the normal submit refusal. A null binding cannot authorize recovery.
  }
  const currentEntries = () => {
    const state = loadRunState(d.runDir);
    const ledger = readLedger(ledgerPath(d.home, d.project));
    if (ledger.corrupt) throw new Error("Cannot resume review with a corrupt ledger");
    return deliveryEntries(checkedLedger(d.runDir, state, ledger), d.implRunId, state.deliveries?.at(-1));
  };
  const busyRetry = recovery?.cause === "busy";
  if (action === "retry") {
    const rows = currentEntries();
    if (busyRetry ? (!matchesBusyHistory(initial, rows) || rows.length >= d.maxRounds) : rows.length)
      throw new Error("Review already recorded or history changed. Refusing a duplicate call.");
  }
  function recordedPass() {
    const rows = currentEntries();
    const entry = rows.at(-1);
    const prior = rows.slice(0, -1);
    if ((busyRetry ? !matchesBusyHistory(initial, prior) : prior.length > 0) || !entry || entry.verdict !== "pass" || entry.head !== loadRunState(d.runDir).result_branch?.head ||
        !readStoredReply(d.runDir, entry)) throw new Error("Cannot reconcile without a matching approval and reply");
    return entry.review_id;
  }
  // Reconciliation has no path to submit or followup. The live gate below
  // still checks the exact review, delivery, test evidence and project policy.
  let result: LoopResult = action === "reconcile"
    ? { review: "pass", rounds: busyRetry ? initial.review_rounds! + 1 : 1, needsHumanReview: false }
    : await driveReviewLoop({
    implRunId: d.implRunId,
    priorRounds: busyRetry ? initial.review_rounds : currentEntries().length,
    reserved: () => reserved,
    plan: round => prepareCorrection(d,round,readStoredReply),
    reviewOnly: !!action || !!history || !!initial.wakes.at(-1)?.timeout_result,
    maxRounds: Math.min(2, d.maxRounds),
    readHead: () => loadRunState(d.runDir).result_branch?.head,
    reportContent: () => {
      const current = currentSnapshot();
      if (current?.snapshot.policy.kind === "report") return reportReview(current.snapshot, current.id).receipt.content;
    },
    readLedger: () => {
      const state = loadRunState(d.runDir);
      const all = checkedLedger(d.runDir, state, readLedger(ledgerPath(d.home, d.project)));
      const rows = deliveryEntries(all, d.implRunId, state.deliveries?.at(-1));
      reserved = Math.max(0, reviewLimit(state, rows, d.maxRounds) - 2);
      return rows.map(row => ({
        ...row, content: row.v === 2 ? row.evidence?.report?.content : undefined,
      }));
    },
    submit: async () => {
      if (replayHistory) throw new Error("Cannot resubmit a completed history review");
      const state = loadRunState(d.runDir);
      const correction = currentPlan(state);
      if (correction) {
        const last = correction.attempts.at(-1);
        const target = collectFacts(d).target;
        if (!last || !target || target.verify_index <= last.verifyBase)
          return { ok: false, detail: "verify-stale: missing fresh correction verification" };
        correction.status = "review";
        saveRunState(d.runDir, state);
      }
      binding = reviewBinding(state);
      const r = await submit({ busyRetry, home: d.home, project: d.project, implRunId: d.implRunId, reviewer: d.reviewer, signal: d.signal, structured: true });
      if (r.ok) submitted = true;
      else { runtimeSkip = r.runtimeSkip; skillIssue = r.skillIssue; busy = r.busy === true; }
      return r.ok ? { ok: true, text: r.text } : { ok: false, detail: `${r.reason}: ${r.detail}` };
    },
    readReply: (entry) => {
      const { facts } = collectFacts(d);
      if (facts.ledger.corrupt || facts.run?.branchTip !== entry.head || facts.solo?.error || facts.solo?.reviewId !== entry.review_id) return undefined;
      return readStoredReply(d.runDir, entry);
    },
    fix: async (findings, round) => {
      let text = `The independent review (round ${round}) asked for changes. Address every blocking finding below, then report done again.\n\n${findings}`;
      const snapshot = currentSnapshot()?.snapshot;
      const kind = snapshot?.policy.kind;
      if (snapshot && (kind === "report" || kind === "code-review")) {
        const { data } = snapshot.binding;
        const check = data.commands[0]?.id;
        if (!check || data.sourceSha !== loadRunState(d.runDir).result_branch?.head)
          return { ok: false, detail: "Missing check or stale verify_done snapshot" };
        const used = new Set([...data.criteria, ...data.commands].map(c => c.id));
        let id = data.criteria.length + 1;
        while (used.has("AC-" + id)) id++;
        const action = kind === "report" ? "report correction" : "code fix";
        text += `\n\n## Acceptance criteria\n- AC-${id} Recheck after ${action} | ${JSON.stringify({ check })}`;
      }
      return d.followup(text);
    },
    record: d.record,
  });
  const state = loadRunState(d.runDir);
  if (state.solo_agent && result.review === "pass") {
    const id = action && quotaReviewAction(state, d.runDir, d.reviewer, d.home) === "reconcile" ? recordedPass() : undefined;
    if (action && !id) throw new Error("Review recovery evidence changed");
    const gate = gateWithFacts(collectFacts(d, id));
    if (!gate.ok) result = { ...result, review: "skipped", needsHumanReview: true, reason: `${gate.reason}: ${gate.detail}` };
  }
  if (state.verify_done && state.result_branch) {
    result.rounds = deliveryEntries(readLedger(ledgerPath(d.home, d.project)).entries, d.implRunId, state.deliveries?.at(-1)).length;
  }
  if (currentPlan(state)) {
    const rows = currentEntries();
    result.rounds = rows.length;
    const latest = rows.at(-1);
    finishPlan(state, result, latest && readStoredReply(d.runDir, latest));
  }
  state.review_rounds = result.rounds;
  state.review = result.review;
  state.needs_human_review = result.needsHumanReview;
  if (result.review === "skipped" && result.reason) state.review_reason = reasonCode(result.reason);
  else delete state.review_reason;
  if (runtimeSkip && state.review_reason === "runtime-policy") state.runtime_skip = runtimeSkip;
  else delete state.runtime_skip;
  if (skillIssue) state.skill_issue = skillIssue;
  else if (result.review !== "skipped" ||
    (submitted && state.skill_issue === initial.skill_issue && !state.skill_delivery_issues)) {
    delete state.skill_issue;
  }
  if (state.recovery) record(d.runDir, "gate", String(state.rounds) + "/" + result.review + "/" + (state.review_reason ?? ""), { round: state.rounds, head: state.result_branch?.head }, {
    verdict: result.review, reason: state.review_reason, next: result.needsHumanReview ? "human-review" : "delivery-gate",
  });
  saveRunState(d.runDir, state);
  const retry = state.review_reason === "call-failed" && (busy || !result.rounds)
    ? { binding, reviewer: d.reviewer, reviewerSettings: settings, reviewerBusy: busy,
        runtimeRetries: (recovery?.attempts ?? 0) + (recovery && !busy ? 1 : 0) }
    : state.review_reason === "call-failed" ? { reviewerBusy: false } : {};
  stageLogger(d.record).end("pipeline", { ...retry, review: result.review, rounds: result.rounds, needs_human_review: result.needsHumanReview, ...(result.reason ? { reason: result.reason } : {}) });
  return result;
}
