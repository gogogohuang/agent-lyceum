import type { Run } from "./types.js";

// Exclude clocks, token counters, queue churn and heartbeat frames.
export function milestone(r: Run) {
  return JSON.stringify([
    2,
    r.run_id,
    r.started_at,
    r.task_summary,
    r.solo_agent,
    r.state,
    r.live,
    r.end_reason,
    r.outcome,
    r.outcome_verified,
    r.needs_human_review,
    r.review,
    r.review_status,
    r.current_step,
    r.steps,
    r.ask?.unanswered,
    r.failure?.attempts,
    r.blocked_integrations?.map((b) => b.reason),
    r.delivery,
    r.result_head,
    r.ended_at,
  ]);
}

export async function fingerprint(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
}
