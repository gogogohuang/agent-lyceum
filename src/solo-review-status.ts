import { homePaths } from "./paths.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ResolvedProject } from "./config.js";
import { projectPaths } from "./paths.js";
import { collectFacts, gateWithFacts } from "./review-facts.js";
import { isSoloReviewPending } from "./review-gate.js";
import { deliveryEntries, ledgerPath } from "./review-ledger.js";
import { reviewPreflight } from "./review-preflight.js";
import type { RunState } from "./run-store.js";

export type SoloReviewStatus = "pending" | "passed";

/** The gate costs several git calls per run, so a watcher reuses its answer while every input listed in the stamps is unchanged. */
export type SoloReviewCache = Map<string, { stamp: string; at: number; status: SoloReviewStatus | undefined }>;
/** A backstop for what the stamps do not see, such as a git object that was removed. */
const GATE_TTL_MS = 5 * 60_000;

/** The files directly in a run directory that the gate reads. The run's log is left out: it changes often and proves nothing. */
const GATE_FILE = /^(?:state\.json|task\.md|result\.md|review-policy-.*\.json|review-attempt|wake-metrics\.jsonl|evidence-.*\.json)$/;
/** Its directories that the gate reads: requirements, review replies and frozen evidence. */
const GATE_DIRS = ["followups", "reviews", "evidence"];

/** What the gate answers depend on for all runs, read once per frame: every ref, the ledger and the settings files. */
export function reviewStampOf(project: ResolvedProject): string | undefined {
  try {
    const refs = execFileSync("git", ["for-each-ref", "--format=%(objectname) %(refname)"], { cwd: project.dir, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" });
    const files = [ledgerPath(project.home, project.name), projectPaths(project.home, project.name).config, homePaths(project.home).globalConfig];
    return [project.dir, ...files.map(fileStamp), refs].join("\n");
  } catch {
    return undefined;
  }
}

/** ctime and inode also catch an edit that keeps size and mtime, and an atomic replacement within one clock tick. */
function fileStamp(file: string): string {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}` : "";
}

/** One run's own gate inputs. Only stats, no reads, and only for runs whose `partial` comes from the review gate. */
function runStamp(dir: string): string {
  const out: string[] = [];
  const add = (file: string) => out.push(`${path.relative(dir, file)} ${fileStamp(file)}`);
  const walk = (d: string) => {
    add(d);
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else add(path.join(d, e.name));
    }
  };
  for (const name of fs.readdirSync(dir)) if (GATE_FILE.test(name)) add(path.join(dir, name));
  for (const name of GATE_DIRS) walk(path.join(dir, name));
  return out.sort().join("\n");
}

/**
 * For display only: where a Solo run stands when the missing cross-runtime review is the sole reason it is `partial`. `pending`: the
 * recorded head has no review yet and `review submit` would accept it now; `passed`: the delivery gate passes now. Undefined for every
 * other run, and when the review was rejected, went stale, cannot be sent or cannot be read. Read-only: the recorded outcome and the
 * gate itself are not touched.
 */
export function soloReviewStatus(project: ResolvedProject, state: RunState, reuse?: { cache: SoloReviewCache; stamp: string }): SoloReviewStatus | undefined {
  if (!state.solo_agent || state.end_reason !== "done" || state.outcome !== "partial" || !isSoloReviewPending(state.outcome_note)) return undefined;
  // The pipeline's own verdict, or a person's flag, already says what this run needs.
  if (state.review || state.needs_human_review || state.verify?.at(-1)?.passed === false) return undefined;
  try {
    if (!reuse) return readStatus(project, state.run_id);
    // Taken before the gate reads anything: a change during the read gives the next frame another stamp.
    const stamp = `${reuse.stamp}\n${runStamp(path.join(project.paths.runs, state.run_id))}`;
    const hit = reuse.cache.get(state.run_id);
    if (hit && hit.stamp === stamp && Date.now() - hit.at < GATE_TTL_MS) return hit.status;
    const status = readStatus(project, state.run_id);
    reuse.cache.set(state.run_id, { stamp, at: Date.now(), status });
    return status;
  } catch {
    return undefined;
  }
}

function readStatus(project: ResolvedProject, runId: string): SoloReviewStatus | undefined {
  const c = collectFacts({ home: project.home, project: project.name, implRunId: runId });
  const gate = gateWithFacts(c);
  if (gate.ok) return "passed";
  // `wrong-version`: reviewed, but only for another delivery or head. Any other reason is not cured by a first review.
  if (gate.reason !== "no-entry" && gate.reason !== "wrong-version") return undefined;
  const run = c.facts.run;
  // A review of this head that does not pass the gate was rejected or went stale: that is not waiting for a first review.
  if (!run || deliveryEntries(c.facts.ledger.entries, runId, c.facts.solo?.delivery).some((e) => e.head === c.head)) return undefined;
  return reviewPreflight(c, run, ledgerPath(project.home, project.name)).ok ? "pending" : undefined;
}
