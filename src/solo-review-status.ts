import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ResolvedProject } from "./config.js";
import { collectFacts, gateWithFacts } from "./review-facts.js";
import { isSoloReviewPending } from "./review-gate.js";
import { deliveryEntries, ledgerPath, readLedger } from "./review-ledger.js";
import type { RunState } from "./run-store.js";

export type SoloReviewStatus = "pending" | "passed";

/** The gate costs several git calls per run, so a watcher reuses its answer while the run, its task, the ledger and the branches are unchanged. */
export type SoloReviewCache = Map<string, { stamp: string; at: number; status: SoloReviewStatus | undefined }>;
/** Covers what the stamp does not see, such as project settings. */
const GATE_TTL_MS = 5 * 60_000;

/** What the gate answers depend on, read once per frame for all runs: every branch tip and the ledger file. */
export function reviewStampOf(project: ResolvedProject): string | undefined {
  try {
    const refs = execFileSync("git", ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"], { cwd: project.dir, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" });
    return `${project.dir}\n${fileStamp(ledgerPath(project.home, project.name))}\n${refs}`;
  } catch {
    return undefined;
  }
}

function fileStamp(file: string): string {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  return st ? `${st.mtimeMs}:${st.size}` : "";
}

/**
 * For display only: where a Solo run stands when the missing cross-runtime review is the sole reason it is `partial`. `pending`: the
 * recorded head has no review yet; `passed`: the delivery gate passes now. Undefined for every other run, and when the review was
 * rejected, went stale or cannot be read. Read-only: the recorded outcome and the gate itself are not touched.
 */
export function soloReviewStatus(project: ResolvedProject, state: RunState, reuse?: { cache: SoloReviewCache; stamp: string }): SoloReviewStatus | undefined {
  if (!state.solo_agent || state.end_reason !== "done" || state.outcome !== "partial" || !isSoloReviewPending(state.outcome_note)) return undefined;
  // The pipeline's own verdict, or a person's flag, already says what this run needs.
  if (state.review || state.needs_human_review || state.verify?.at(-1)?.passed === false) return undefined;
  if (!reuse) return readStatus(project, state);
  const dir = path.join(project.paths.runs, state.run_id);
  const stamp = [reuse.stamp, ...["state.json", "task.md"].map((f) => fileStamp(path.join(dir, f)))].join("\n");
  const hit = reuse.cache.get(state.run_id);
  if (hit && hit.stamp === stamp && Date.now() - hit.at < GATE_TTL_MS) return hit.status;
  const status = readStatus(project, state);
  reuse.cache.set(state.run_id, { stamp, at: Date.now(), status });
  return status;
}

function readStatus(project: ResolvedProject, state: RunState): SoloReviewStatus | undefined {
  try {
    const ledger = readLedger(ledgerPath(project.home, project.name));
    if (ledger.corrupt) return undefined;
    const latest = deliveryEntries(ledger.entries, state.run_id, state.deliveries?.at(-1)).filter((e) => e.head === state.result_branch?.head).at(-1);
    if (!latest) return "pending";
    // Only a pass is worth the git and evidence checks of the gate.
    if (latest.verdict !== "pass") return undefined;
    return gateWithFacts(collectFacts({ home: project.home, project: project.name, implRunId: state.run_id })).ok ? "passed" : undefined;
  } catch {
    return undefined;
  }
}
