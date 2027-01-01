import { attemptsFor, deliveryEntries, type LedgerEntry } from "./review-ledger.js";

/** `impl_runtime` holds a set of runtime names, sorted and joined by ","; an empty or absent value is the empty set. */
export function runtimeSet(joined: string | undefined): string[] {
  return (joined ?? "").split(",").map((r) => r.trim()).filter(Boolean);
}

/** Why `review gate` refuses a delivery (spec 35.5). */
export type GateReason =
  | "not-required"
  | "no-run"
  | "run-failed"
  | "run-blocked"
  | "not-committed"
  | "head-moved"
  | "invalid-evidence"
  | "no-entry"
  | "ledger-corrupt"
  | "replayed"
  | "wrong-version"
  | "stale-input"
  | "verify-missing"
  | "verify-stale"
  | "runtime-missing"
  | "runtime-policy"
  | "retry-limit"
  | "verdict-changes_requested"
  | "verdict-fail";

/** What the gate decides on, collected fresh by the caller each time (spec 35 G-12). */
export interface GateFacts {
  /** Derived by the collector from the entire run. Never an implementation ledger entry. */
  report?: {
    complete: boolean;
    base?: string;
    head?: string;
    version?: "current" | "changed" | "unknown";
    changes: "passed" | "rejected" | "unknown";
    tests: "not_run" | "unknown";
  };
  /** Undefined when the implementation Run is not found. */
  run?: {
    id: string;
    outcome?: string;
    base?: string;
    /** result_branch.head; undefined when the Run has no commit. */
    head?: string;
    /** The branch's tip now; undefined when the branch is gone. */
    branchTip?: string;
    /** git rev-parse <head>^{tree}. */
    headTree?: string;
    /** The Run's last verify: whether it passed and its diff_hash. */
    verify?: { passed: boolean; diffHash?: string };
    /** Every runtime the run's writing wakes ran on, sorted and joined by "," (see `runtimeSet`). */
    implRuntime?: string;
  };
  /** Recomputed now. */
  inputDigest?: string;
  unknownPolicy?: boolean;
  solo?: { delivery?: string; error?: string; reviewId?: string; retryLimit: number };
  verifyRequired: boolean;
  crossRuntimeRequired: boolean;
  ledger: { entries: readonly LedgerEntry[]; corrupt: boolean };
}

export type GateResult = { ok: true; entry: LedgerEntry } | { ok: false; reason: GateReason; detail: string };

const no = (reason: GateReason, detail: string): Extract<GateResult, { ok: false }> => ({ ok: false, reason, detail });

/** A valid review stays in the ledger even when the run can no longer deliver. */
export function outcomeRejection(runId: string, outcome: string | undefined) {
  if (outcome === "failed" || outcome === "blocked") return no(`run-${outcome}`, `run ${runId} has outcome ${outcome}`);
}

/**
 * The delivery gate (spec 35 G-11). Pure: it reads only `facts`, never the file system, git, the clock or the agents' own words.
 * The rules run in a fixed order and the first one that fails is the reason.
 */
export function evaluateReviewGate(facts: GateFacts): GateResult {
  const run = facts.run;
  if (!run) return no("no-run", "the implementation run was not found");
  const { head, base } = run;
  if (facts.report?.complete && run.outcome === "completed" && head === base && (!run.branchTip || run.branchTip === head))
    return no("not-required", "Read-only report completed. No implementation approval granted.");
  if (!head || !base) return no("not-committed", `run ${run.id} has no committed result branch`);
  if (run.branchTip !== head) return no("head-moved", `the result branch tip is ${run.branchTip ?? "missing"}, not the recorded head ${head}`);
  if (facts.ledger.corrupt) return no("ledger-corrupt", "the review ledger has a line that does not parse");

  const unknown = () => no("runtime-policy", "Unknown Solo review policy. Resolve the original request and confirmed decisions before delivery.");
  const mine = facts.ledger.entries.filter((e) => e.impl_run_id === run.id);
  const seen = new Set<string>();
  for (const e of mine) {
    if (seen.has(e.review_id)) return no("replayed", `review_id ${e.review_id} appears more than once`);
    seen.add(e.review_id);
  }

  const current = deliveryEntries(mine, run.id, facts.solo?.delivery);
  const forHead = current.filter((e) => e.head === head);
  const entry = forHead[forHead.length - 1];
  if (!entry) {
    if (facts.unknownPolicy) return unknown();
    if (mine.length > 0) return no("wrong-version", `run ${run.id} was reviewed only for other deliveries or heads, not ${head}`);
    return no("no-entry", `run ${run.id} has no review`);
  }

  if (entry.verdict !== "pass") {
    const { changesRequested } = attemptsFor(current, run.id);
    if (facts.solo ? current.length >= facts.solo.retryLimit : changesRequested >= 2) return no("retry-limit", `run ${run.id} has ${changesRequested} changes_requested reviews and no later pass`);
    return no(`verdict-${entry.verdict}`, `review ${entry.review_id} of ${head} is ${entry.verdict}`);
  }

  if (entry.base !== base) return no("wrong-version", `review ${entry.review_id} was of base ${entry.base}, the run's base is ${base}`);
  if (entry.input_digest !== facts.inputDigest) return no("stale-input", `the requirements digest is ${facts.inputDigest ?? "missing"}, the review saw ${entry.input_digest}`);

  if (facts.verifyRequired) {
    const v = run.verify;
    if (!v?.passed || !v.diffHash) return no("verify-missing", `run ${run.id} has no passing verify bound to a tree`);
    if (entry.verify_head !== head) return no("verify-stale", `review ${entry.review_id} recorded verify_head ${entry.verify_head ?? "null"}, not ${head}`);
    if (run.headTree !== v.diffHash) return no("verify-stale", `the tree of ${head} is ${run.headTree ?? "unknown"}, verify ran on ${v.diffHash}`);
  }

  if (facts.unknownPolicy) return unknown();
  if (!entry.reviewer_runtime) return no("runtime-missing", `review ${entry.review_id} has no reviewer runtime`);
  if (facts.crossRuntimeRequired) {
    // Both the set recorded with the review and the run's set now: every runtime any writing wake of the run ran on.
    const impl = new Set([...runtimeSet(entry.impl_runtime), ...runtimeSet(run.implRuntime)]);
    if (impl.size === 0) return no("runtime-missing", `the implementer runtime of run ${run.id} is unknown`);
    if (impl.has(entry.reviewer_runtime)) {
      return no("runtime-policy", `cross-runtime review is required but the reviewer ran on ${entry.reviewer_runtime}, one of the runtimes the run ran on (${[...impl].sort().join(",")})`);
    }
  }
  if (facts.solo) {
    if (current.length > facts.solo.retryLimit || attemptsFor(current, run.id).changesRequested >= facts.solo.retryLimit) return no("retry-limit", "Solo review budget exhausted");
    if (mine.at(-1) !== entry || facts.solo.reviewId !== entry.review_id || facts.solo.error) return no("invalid-evidence", facts.solo.error ?? "no current evidence for this review");
  }
  return outcomeRejection(run.id, run.outcome) ?? { ok: true, entry };
}
