import type { RunState } from "./run-store.js";

/** One `--max-rounds`: the round limit a person set for this run, in place of the project's `dispatcher.max_rounds`. */
export interface RoundOverride {
  /** The number given: a total, or with a follow-up the rounds from the reopen on. 0 means no limit. */
  value: number;
  /** The round the run stops at (`state.max_rounds`); 0 means no limit. */
  limit: number;
  /** The project's `dispatcher.max_rounds` at that moment. */
  project_max_rounds: number;
  /** How many human follow-ups the run had: the override ends with the next one. */
  segment: number;
  reason?: string;
  at: string;
}

export interface MaxRoundsRequest {
  value: number;
  reason?: string;
}

/** `--max-rounds <n>` with its optional `--reason`. Throws on anything but a whole number from 0. */
export function parseMaxRounds(value: string | undefined, reason: string | undefined): MaxRoundsRequest | undefined {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`--max-rounds expects a positive integer, or 0 for no limit (got "${value}").`);
  }
  const why = reason?.trim().replace(/\s+/g, " ");
  if (why === "") throw new Error("--reason is empty; say why or leave it out.");
  return { value: Number(value), ...(why ? { reason: why } : {}) };
}

type Segments = Pick<RunState, "reopened" | "max_rounds_overrides">;

/** Automatic review fixes belong to the request they fix, so only human follow-ups count. */
const segmentOf = (s: Segments): number => (s.reopened ?? []).filter((r) => !r.review_fix).length;

/** The override in force: the latest one given for the current request. */
export function activeRoundOverride(s: Segments): RoundOverride | undefined {
  const last = s.max_rounds_overrides?.at(-1);
  return last?.segment === segmentOf(s) ? last : undefined;
}

/** The round the run stops at; 0 means there is no limit. `projectMax` is `dispatcher.max_rounds`. */
export function roundLimit(s: Segments & Pick<RunState, "round_floor">, projectMax: number): number {
  const override = activeRoundOverride(s);
  if (override) return override.limit;
  return projectMax > 0 ? (s.round_floor ?? 0) + projectMax : 0;
}

/**
 * The record of a `--max-rounds` for a run in state `s`. `followup`: it comes with a human follow-up, so it counts from the reopen.
 * Throws when the run has already used that many rounds, or when the limit would pass the safe integer range.
 */
export function newRoundOverride(req: MaxRoundsRequest, s: Segments & Pick<RunState, "rounds">, o: { projectMax: number; followup?: boolean }): RoundOverride {
  if (!o.followup && req.value > 0 && req.value <= s.rounds) {
    throw new Error(`--max-rounds ${req.value}: this run already used ${s.rounds} rounds, and the number is the run's total. Give more than ${s.rounds}, or 0 for no limit.`);
  }
  const limit = o.followup && req.value > 0 ? s.rounds + req.value : req.value;
  // The state file only takes safe integers: a larger sum would be written and then refused on the next read.
  if (!Number.isSafeInteger(limit)) {
    throw new Error(`--max-rounds ${req.value}: added to the ${s.rounds} rounds this run already used, the limit is too large. Give at most ${Number.MAX_SAFE_INTEGER - s.rounds}, or 0 for no limit.`);
  }
  return {
    value: req.value,
    limit,
    project_max_rounds: o.projectMax,
    segment: segmentOf(s) + (o.followup ? 1 : 0),
    ...(req.reason ? { reason: req.reason } : {}),
    at: new Date().toISOString(),
  };
}
