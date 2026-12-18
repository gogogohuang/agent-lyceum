import type { Tried } from "./fallback.js";
import type { RunState } from "./run-store.js";

// Provider messages give a wall clock, sometimes in a different zone.
// Walk actual minutes so missing/repeated local times across DST are unambiguous.
export function resetTime(message: string, now: number): number | undefined {
  const match = /\b(?:resets|try again at)\s+(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i.exec(message);
  if (!match || /\bweekly\b/i.test(message)) return;
  const hour = Number(match[1]) % 12 + (match[3]!.toLowerCase() === "pm" ? 12 : 0);
  const target = String(hour).padStart(2, "0") + ":" + (match[2] ?? "00");
  try {
    const clock = new Intl.DateTimeFormat("en-GB", { timeZone: match[4], hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    for (let t = now - now % 60000 + 60000; t <= now + 6 * 3600000; t += 60000) {
      if (clock.format(t) === target) return t;
    }
  } catch {
    // Unknown provider time zone: never guess.
  }
}

export function quotaDue(tried: Tried[], now: number): number | undefined {
  if (!tried.length || tried.some(t => t.kind !== "quota" && t.kind !== "rate_limit")) return;
  const resets = tried.map(t => t.quotaResetMs ?? resetTime(t.error ?? "", now) ?? Infinity);
  const due = Math.min(...resets) + 60000;
  return due <= now + 6 * 3600000 ? due : undefined;
}

export function pendingQuota(state: RunState) {
  const ticket = state.quota_resume;
  if (ticket?.status === "pending" && ticket.runId === state.run_id &&
      (state.end_reason === "lead_failed" || state.end_reason === "agent_failed")) return ticket;
}
