import { changePoints, windows, type EvalRun, type WindowStat } from "./eval-metrics.js";
import { CAVEAT } from "./eval-report.js";

/** A window with fewer runs than this shows no rate. Same default as `windows()`. */
export const MIN_SAMPLE = 5;

/** Numeric fields exist only on `ok`, so a renderer cannot show a rate for a thin or empty window. */
export type EvalWindow =
  | { kind: "empty" }
  | { kind: "insufficient"; from: string; to: string; n: number }
  | { kind: "ok"; from: string; to: string; n: number; cleanRate: number; medianRounds: number; medianTokens: number };

export type EvalChange = { atRunId: string; changed: string[]; before: EvalWindow; after: EvalWindow };

/**
 * The shape `GET /api/eval` returns. `web/src/types.ts` holds a hand-copied twin (`web/` cannot import `src/`);
 * `test/eval-view.test.ts` compares their key lists.
 */
export type EvalReport = {
  project: string;
  /** Finished runs considered, after the playbook filter. In-flight runs are not in it. */
  runCount: number;
  skipped: number;
  /** Runs still going (no `ended_at`), left out of every window and change point. */
  inFlight: number;
  /** Among the `runCount` runs. */
  snapshotMissing: number;
  minSample: 5;
  size: number;
  caveat: string;
  /** Distinct playbooks of all finished runs, before the filter. */
  playbooks: string[];
  windows: EvalWindow[];
  changes: EvalChange[];
  /** "none" or "insufficient": fewer than two snapshotted runs, so no config change can be judged. */
  snapshotState: "none" | "insufficient" | "ok";
};

export function toEvalWindow(w: WindowStat): EvalWindow {
  if (w.n === 0) return { kind: "empty" };
  if (w.insufficient || w.cleanRate === undefined || w.medianRounds === undefined || w.medianTokens === undefined) {
    return { kind: "insufficient", from: w.from, to: w.to, n: w.n };
  }
  return { kind: "ok", from: w.from, to: w.to, n: w.n, cleanRate: w.cleanRate, medianRounds: w.medianRounds, medianTokens: w.medianTokens };
}

/** Additive keys `eval trend|changes --json` emits next to its existing ones. */
export function evalJsonExtras(runCount: number, inFlight: number): { runCount: number; inFlight: number; minSample: number; caveat: string } {
  return { runCount, inFlight, minSample: MIN_SAMPLE, caveat: CAVEAT };
}

export function buildEvalReport(input: { project: string; runs: EvalRun[]; skipped: number; inFlight: number; size: number; playbook?: string }): EvalReport {
  const { project, skipped, inFlight, size } = input;
  const runs = input.playbook !== undefined ? input.runs.filter((r) => r.playbook === input.playbook) : input.runs;
  const snapshotMissing = runs.filter((r) => !r.snapshot).length;
  const withSnapshot = runs.length - snapshotMissing;
  return {
    project,
    runCount: runs.length,
    skipped,
    inFlight,
    snapshotMissing,
    minSample: MIN_SAMPLE,
    size,
    caveat: CAVEAT,
    playbooks: [...new Set(input.runs.map((r) => r.playbook))].sort(),
    windows: windows(runs, size, MIN_SAMPLE).map(toEvalWindow),
    changes: changePoints(runs, size, MIN_SAMPLE).map((c) => ({ atRunId: c.atRunId, changed: c.changed, before: toEvalWindow(c.before), after: toEvalWindow(c.after) })),
    snapshotState: withSnapshot === 0 ? "none" : withSnapshot === 1 ? "insufficient" : "ok",
  };
}
