import type { ContextCall } from "./context-calls.js";
import type { sessionHistory } from "./session-history.js";

type History = ReturnType<typeof sessionHistory>;
type Attempt = Pick<History["timeline"][number],
  "agent" | "attempt" | "round" | "runtime" | "phase" | "completed" | "calls" | "prefixes">;
type Call = Pick<ContextCall, "agent" | "round" | "runtime" | "purpose" | "call" | "sources" | "incomplete">;

/** One run. sessionHistory verifies rotation before shortening session IDs.
 * Versions describe observed sources, not freshness or model receipt. */
export function rotationDelivery(
  history: { timeline: readonly Attempt[]; observedRotations: number; incomplete: boolean },
  records: { rows: readonly Call[]; unreadable: number },
) {
  const unknown: Record<string, number> = {};
  function count(reason: string, n = 1) {
    unknown[reason] = (unknown[reason] ?? 0) + n;
  }
  if (history.incomplete) count("incomplete history");
  if (records.unreadable) count("unreadable call", records.unreadable);

  const byAttempt = new Map<string, Call | null>();
  for (const row of records.rows) {
    const key = row.call.split("/")[0]!;
    byAttempt.set(key, byAttempt.has(key) ? null : row);
  }
  const attempts = new Set<string>();
  const repeated = new Set<string>();
  for (const row of history.timeline) {
    if (attempts.has(row.attempt)) repeated.add(row.attempt);
    attempts.add(row.attempt);
  }

  const skills: (Pick<Call["sources"][number], "id" | "sent" | "version" | "stage" | "scope"> & { call: string; agent: string; runtime: string })[] = [];
  let rotations = 0;
  let linked = 0;
  let gaps = 0;
  for (const row of history.timeline) {
    if (row.phase !== "rotation") continue;
    rotations++;
    const call = byAttempt.get(row.attempt);
    if (row.completed !== true || row.runtime === "unknown" || row.round === null) {
      count("unverified rotation");
    } else if (repeated.has(row.attempt) || row.calls !== 1 || row.prefixes.length > 1 || call === null) {
      count("ambiguous linkage");
    } else if (!call || !row.prefixes.length) {
      count("missing linkage");
    } else if (call.call !== row.attempt + "/1" || row.prefixes[0]!.call !== call.call ||
      call.purpose !== "wake" || call.agent !== row.agent || call.round !== row.round || call.runtime !== row.runtime) {
      count("conflicting linkage");
    } else {
      linked++;
      if (call.incomplete !== undefined) count("incomplete sources");
      if (!call.sources.some(s => s.required)) count("missing required evidence");
      for (const { kind, required, id, sent, version, stage, scope } of call.sources) {
        if (kind !== "skill" || !required) continue;
        skills.push({ call: call.call, agent: row.agent, runtime: row.runtime, id, sent, version, ...(scope ? { scope } : {}), ...(stage ? { stage } : {}) });
        if (sent === "none" || sent === "partial" || stage === "limit") gaps++;
        else if (sent === "unknown") count("unknown delivery");
        if (version === null) count("unknown version");
      }
    }
  }
  if (history.observedRotations > rotations) count("unverified rotation", history.observedRotations - rotations);
  return { rotations: history.observedRotations, linked, gaps, skills, unknown };
}
