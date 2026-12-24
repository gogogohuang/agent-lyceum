import { readPlan, type Plan } from "./plan.js";
import fs from "node:fs";
import path from "node:path";
import { readMessageNoFollow } from "./mailbox.js";
import { loadRunState } from "./run-store.js";
import type { ResolvedProject } from "./config.js";
import { activeRoundOverride } from "./round-limit.js";
import { runIsAlive } from "./status.js";
import { readEvalSnapshot, type EvalSnapshot } from "./eval-snapshot.js";

/** One recorded wake round from `state.wakes` (for `eval wakes` coverage). */
export interface EvalWakeRound {
  round: number;
  /** True when `WakeRecord.error === "interrupted"`. */
  interrupted: boolean;
}

/** One run reduced to the numbers eval compares. */
export interface EvalRun {
  solo?: boolean;
  plan?: Plan;
  id: string;
  startedAt?: string;
  /** Completed and the lead declared done. */
  clean: boolean;
  outcome?: string;
  endReason?: string;
  rounds: number;
  outputTokens: number;
  wakes: number;
  failedWakes: number;
  wallMs?: number;
  playbook: string;
  snapshot?: EvalSnapshot;
  /** The run's current round limit came from `--max-rounds`, not from the project. */
  maxRoundsOverridden?: true;
  /**
   * Absolute path of the run directory. Additive for `eval wakes`; unused by trend/changes formatters
   * and not serialised into their JSON.
   */
  runDir?: string;
  /** Distinct rounds from `state.wakes` (additive; for wake-metrics coverage). */
  wakeRounds?: EvalWakeRound[];
}

export interface WindowStat {
  /** Run ids of the first and last run in the window. */
  from: string;
  to: string;
  n: number;
  cleanRate?: number;
  medianRounds?: number;
  medianTokens?: number;
  /** Runs whose round limit was a `--max-rounds` override; absent when there are none. */
  maxRoundsOverridden?: number;
  insufficient: boolean;
}

export interface ChangePoint {
  atRunId: string;
  changed: string[];
  before: WindowStat;
  after: WindowStat;
}

function leadPlaybook(runDir: string, lead: string): string {
  try {
    const dir = path.join(runDir, "mail", "outbox", lead, "sent");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    for (const f of files) {
      try {
        const pb = (readMessageNoFollow(path.join(dir, f)).meta as { playbook?: unknown }).playbook;
        if (typeof pb === "string" && pb) return pb;
      } catch {
        // unreadable mail: try the next one
      }
    }
  } catch {
    // no mail dir (legacy layout) or unreadable
  }
  return "unknown";
}

/**
 * Read-only. Runs are ordered by start time, oldest first; those without a start time go last.
 * A run whose state has no `ended_at` and that is alive (judged by `runIsAlive`, as `status` does) is in flight:
 * it is counted in `inFlight` and left out of `runs`, so a live run never moves a window's rate. One with no
 * `ended_at` that is not alive was killed or crashed: it stays in `runs` as not clean. Without `project`
 * liveness falls back to the recorded pid; when it cannot be told, the run counts as not alive.
 */
export function loadEvalRuns(runsDir: string, lead: string, project?: ResolvedProject): { runs: EvalRun[]; skipped: number; inFlight: number } {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return { runs: [], skipped: 0, inFlight: 0 };
  }
  const runs: EvalRun[] = [];
  let skipped = 0;
  let inFlight = 0;
  for (const e of entries) {
    const dir = path.join(runsDir, e.name);
    let s: ReturnType<typeof loadRunState>;
    try {
      s = loadRunState(dir);
    } catch {
      skipped++;
      continue;
    }
    if (!s.ended_at) {
      let live = false;
      try {
        live = runIsAlive(s, project);
      } catch {
        // liveness unknown: treat as not alive, so a crashed run is never hidden
      }
      if (live) {
        inFlight++;
        continue;
      }
    }
    const start = s.started_at ? Date.parse(s.started_at) : NaN;
    const end = s.ended_at ? Date.parse(s.ended_at) : NaN;
    const snapshot = readEvalSnapshot(dir);
    const wakeRounds = (s.wakes ?? []).map((w) => ({
      round: w.round,
      interrupted: w.error === "interrupted",
    }));
    let plan: Plan | undefined;
    if (s.solo_agent) {
      try {
        const saved = readPlan(dir);
        if (saved?.run === (s.run_id || e.name)) plan = saved;
      } catch {
        // Malformed plans cannot supply a playbook. Keep the run in the unknown group.
      }
    }
    runs.push({
      id: s.run_id || e.name,
      ...(s.started_at ? { startedAt: s.started_at } : {}),
      clean: s.outcome === "completed" && s.end_reason === "done",
      ...(s.outcome ? { outcome: s.outcome } : {}),
      ...(s.end_reason ? { endReason: s.end_reason } : {}),
      rounds: s.rounds ?? 0,
      outputTokens: s.output_tokens ?? 0,
      wakes: (s.wakes ?? []).length,
      failedWakes: (s.wakes ?? []).filter((w) => w.ok === false).length,
      ...(Number.isFinite(start) && Number.isFinite(end) ? { wallMs: end - start } : {}),
      ...(s.solo_agent ? { solo: true, plan } : {}),
      playbook: s.solo_agent ? (plan?.playbook ?? "unknown") : leadPlaybook(dir, lead),
      ...(snapshot ? { snapshot } : {}),
      ...(activeRoundOverride(s) ? { maxRoundsOverridden: true as const } : {}),
      runDir: dir,
      wakeRounds,
    });
  }
  const key = (r: EvalRun): number => {
    const t = r.startedAt ? Date.parse(r.startedAt) : NaN;
    return Number.isFinite(t) ? t : Infinity;
  };
  runs.sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka === kb) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    return ka < kb ? -1 : 1;
  });
  return { runs, skipped, inFlight };
}

/** Sorted middle; an even count takes the lower one. */
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)]!;
}

function stat(slice: EvalRun[], minSample: number): WindowStat {
  const n = slice.length;
  if (n === 0) return { from: "", to: "", n: 0, insufficient: true };
  const overridden = slice.filter((r) => r.maxRoundsOverridden).length;
  const base = { from: slice[0]!.id, to: slice[n - 1]!.id, n, ...(overridden ? { maxRoundsOverridden: overridden } : {}) };
  if (n < minSample) return { ...base, insufficient: true };
  return {
    ...base,
    cleanRate: slice.filter((r) => r.clean).length / n,
    medianRounds: median(slice.map((r) => r.rounds)),
    medianTokens: median(slice.map((r) => r.outputTokens)),
    insufficient: false,
  };
}

/** Non-overlapping windows, oldest first; the last may be shorter than `size`. */
export function windows(runs: EvalRun[], size = 10, minSample = 5): WindowStat[] {
  const out: WindowStat[] = [];
  for (let i = 0; i < runs.length; i += size) out.push(stat(runs.slice(i, i + size), minSample));
  return out;
}

function diff(a: EvalSnapshot, b: EvalSnapshot): string[] {
  const changed: string[] = [];
  const aa = a.agents ?? {};
  const ba = b.agents ?? {};
  for (const name of [...new Set([...Object.keys(aa), ...Object.keys(ba)])].sort()) {
    if ((aa[name] ?? null) !== (ba[name] ?? null)) changed.push(`agent:${name}`);
  }
  if ((a.common_md_sha256 ?? null) !== (b.common_md_sha256 ?? null)) changed.push("common");
  for (const kind of ["decisions", "lessons"] as const) {
    const x = new Set(a.records?.[kind] ?? []);
    const y = new Set(b.records?.[kind] ?? []);
    const added = [...y].filter((id) => !x.has(id)).length;
    const removed = [...x].filter((id) => !y.has(id)).length;
    if (added) changed.push(`records:${kind}+${added}`);
    if (removed) changed.push(`records:${kind}-${removed}`);
  }
  if ((a.lyceum_version ?? null) !== (b.lyceum_version ?? null)) changed.push("version");
  return changed;
}

/**
 * A change point sits at the later of two adjacent snapshotted runs whose snapshots differ.
 * Its windows hold same-playbook runs of one config period only. `before` starts at the previous
 * change point's run (inclusive: it is the first run on that config) and after the last snapshot-less
 * run (config unknown); `after` ends before the next change point. Each side keeps up to `size` runs
 * nearest the boundary. Only the boundary run's playbook is compared.
 */
export function changePoints(runs: EvalRun[], size = 10, minSample = 5): ChangePoint[] {
  const found: { idx: number; changed: string[] }[] = [];
  let prev: EvalRun | undefined;
  runs.forEach((r, idx) => {
    if (!r.snapshot) return;
    const p = prev;
    prev = r;
    if (!p?.snapshot) return;
    const changed = diff(p.snapshot, r.snapshot);
    if (changed.length > 0) found.push({ idx, changed });
  });
  return found.map(({ idx, changed }, k) => {
    const r = runs[idx]!;
    const same = (x: EvalRun): boolean => x.playbook === r.playbook;
    let lower = k > 0 ? found[k - 1]!.idx : 0;
    for (let i = idx - 1; i >= lower; i--) {
      if (!runs[i]!.snapshot) {
        lower = i + 1;
        break;
      }
    }
    const upper = k + 1 < found.length ? found[k + 1]!.idx : runs.length;
    const before = runs.slice(lower, idx).filter(same).slice(-size);
    const after = runs.slice(idx, upper).filter(same).slice(0, size);
    return { atRunId: r.id, changed, before: stat(before, minSample), after: stat(after, minSample) };
  });
}
