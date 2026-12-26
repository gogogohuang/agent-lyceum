import type { ParsedUsage, WakeResult } from "./adapters/types.js";

/** One attempt's own token usage. A field is present only when it is known: never 0 for unknown, never estimated. */
export interface NormalizedUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * The thread's cumulative usage after the last finished attempt, as the adapter reported it (input is already uncached).
 * `stale`: an attempt started after this was saved and did not finish, so the thread has moved on by an unknown amount.
 */
export interface UsageBaseline {
  thread_id: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  stale?: true;
}

const FIELDS = [
  ["inputTokens", "input_tokens"],
  ["outputTokens", "output_tokens"],
  ["cacheReadTokens", "cache_read_tokens"],
  ["cacheWriteTokens", "cache_write_tokens"],
] as const;

const known = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function rawUsage(src: ParsedUsage): NormalizedUsage {
  const out: NormalizedUsage = {};
  for (const [k] of FIELDS) if (known(src[k])) out[k] = src[k];
  return out;
}

/**
 * Turns one attempt's result into its own usage, for state.json, `status` and wake metrics alike.
 *
 * Codex prints thread-cumulative counts on every invocation (`sessionCumulative`), fresh or resumed. A fresh thread's counts
 * are the attempt's own; a resumed one's are the current counts minus the baseline, and only when that baseline is
 * trustworthy (present, not stale, same thread, no field below its baseline). Anything else is absent, never 0.
 * `baseline` in the result is the one to store: set only by a finished attempt that named its thread and reported usage.
 * A killed attempt (`killedUsage`, or `exitCode === null`: a signal kill) never sets one, so the next attempt cannot subtract against a partial count.
 */
export function normalizeUsage(input: { result: WakeResult; resumed: boolean; baseline: UsageBaseline | undefined }): { usage: NormalizedUsage; baseline?: UsageBaseline } {
  try {
    const { result, resumed, baseline } = input;
    const src = result.killedUsage ?? result;
    if (src.usageUnreported) return { usage: {} };
    const raw = rawUsage(src);
    if (!src.sessionCumulative) return { usage: raw };

    const threadId = src.sessionId ?? result.sessionId;
    let usage: NormalizedUsage = raw;
    if (resumed) {
      usage = {};
      if (baseline && !baseline.stale && threadId !== undefined && baseline.thread_id === threadId) {
        const delta: NormalizedUsage = {};
        let below = false;
        for (const [k, b] of FIELDS) {
          const cur = raw[k];
          const was = baseline[b];
          if (cur === undefined || !known(was)) continue;
          if (cur < was) below = true;
          else delta[k] = cur - was;
        }
        if (!below) usage = delta;
      }
    }

    // A process that did not exit by itself (signal, timeout, cancel) leaves the thread at an unknown point: no new baseline.
    if (result.killedUsage || result.exitCode === null || typeof threadId !== "string" || !threadId || !Object.keys(raw).length) return { usage };
    const next: UsageBaseline = { thread_id: threadId };
    for (const [k, b] of FIELDS) if (raw[k] !== undefined) next[b] = raw[k];
    return { usage, baseline: next };
  } catch {
    return { usage: {} };
  }
}

/**
 * Baselines to resume with. `covered` is `state.usage_wakes`, the wake count this version has accounted for: when it differs
 * from the saved wakes, an older binary resumed the thread in between, so every baseline is stale. An agent still in
 * `active` was cut off mid-attempt (possibly by an older binary, which does not mark it), so its own keys
 * (`<agent>` and `<agent>@<model>`) go stale too. Returns a new object; the input is not changed.
 */
export function staleBaselines(baselines: Record<string, UsageBaseline> | undefined, covered: number | undefined, wakes: number, active: string[]): Record<string, UsageBaseline> | undefined {
  if (!baselines) return undefined;
  const all = covered !== wakes;
  const out: Record<string, UsageBaseline> = {};
  for (const [key, b] of Object.entries(baselines)) {
    const cut = all || active.some((a) => key === a || key.startsWith(`${a}@`));
    out[key] = cut ? { ...b, stale: true } : b;
  }
  return out;
}
