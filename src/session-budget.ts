import { CONTEXT_LIMIT_PERCENT } from "./session-continuity.js";

export interface SessionBudgetPolicy {
  prepare_percent?: number;
  rotate_percent?: number;
  output_reserve?: number;
}

// A UTF-8 byte ceiling for text, not a measured token count or a billing estimate.
export function sessionBudget(
  tokens: number | undefined,
  window: number | undefined,
  promptBytes: number,
  policy: SessionBudgetPolicy = {},
) {
  const rotate = Math.min(CONTEXT_LIMIT_PERCENT, policy.rotate_percent ?? CONTEXT_LIMIT_PERCENT);
  const prepare = Math.min(rotate, policy.prepare_percent ?? 50);
  const reserve = policy.output_reserve ?? 4096;
  const base = { rotate, prepare, reserve, promptBytes };
  if (
    [policy.prepare_percent, policy.rotate_percent].some(
      value => value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 100),
    ) ||
    !Number.isSafeInteger(reserve) ||
    reserve <= 0 ||
    tokens === undefined ||
    window === undefined ||
    !Number.isSafeInteger(tokens) ||
    !Number.isSafeInteger(window) ||
    tokens < 0 ||
    window <= 0 ||
    tokens > window ||
    !Number.isSafeInteger(promptBytes) ||
    promptBytes < 0
  ) {
    return { ...base, action: "unknown" as const };
  }
  const projected = tokens + promptBytes + reserve;
  if (!Number.isSafeInteger(projected)) return { ...base, action: "unknown" as const };
  const action =
    projected * 100 >= window * rotate ? "rotate" : projected * 100 >= window * prepare ? "prepare" : "continue";
  return { ...base, action, projected, tokens, window, basis: "reported-plus-byte-estimate" };
}
