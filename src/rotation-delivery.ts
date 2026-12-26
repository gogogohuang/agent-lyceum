import type { ContextCall } from "./context-calls.js";
import type { sessionHistory } from "./session-history.js";

type History = ReturnType<typeof sessionHistory>;
type Attempt = Pick<History["timeline"][number],
  "agent" | "attempt" | "round" | "runtime" | "phase" | "completed" | "calls" | "prefixes">;
type Source = ContextCall["sources"][number];
type Call = Pick<ContextCall, "agent" | "round" | "runtime" | "purpose" | "call" | "sources" | "incomplete"> & {
  request_sha256?: ContextCall["request_sha256"];
  skill_renders?: readonly string[];
  skill_plan?: readonly (Pick<Source, "id" | "scope" | "version"> & { rendered_sha256: string | null })[];
};

function fullRender(call: Call, source: Source) {
  return call.request_sha256 && source.sent === "full" && source.stage !== "limit" ? source.sent_sha256 : null;
}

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

  const handoffs: (Pick<Source, "id" | "sent" | "version" | "stage" | "required" | "sent_sha256"> & { call: string })[] = [];
  const skills: (Pick<Call["sources"][number], "id" | "sent" | "version" | "stage" | "scope"> & { call: string; agent: string; runtime: string })[] = [];
  let rotations = 0;
  let linked = 0;
  let gaps = 0;
  const freshness = { known: 0, unknown: 0, conflicts: 0, confirmedStale: 0 };
  let hasFreshness = false;
  function earlierRender(call: Call, digest: string, source?: Source) {
    return records.rows.some(prior => prior.purpose === "wake" && prior.agent === call.agent &&
      prior.round < call.round && prior.incomplete === undefined &&
      prior.sources.some(s => s.kind === "skill" && s.selected && fullRender(prior, s) === digest &&
        (!source || (s.id === source.id && s.scope === source.scope))));
  }
  function compareRender(call: Call, source: Source) {
    const entries = call.skill_plan?.filter(p => p.id === source.id && p.scope === source.scope);
    const expected = entries?.length === 1 ? entries[0]!.rendered_sha256 : null;
    const observed = fullRender(call, source);
    if (call.incomplete !== undefined || !observed || !expected) {
      freshness.unknown++;
      return;
    }
    freshness.known++;
    if (observed === expected) return;
    freshness.conflicts++;
    if (earlierRender(call, observed, source)) {
      freshness.confirmedStale++;
    }
  }

  function compareExtras(call: Call) {
    if (!call.skill_renders) return;
    hasFreshness = true;
    const extras = new Set(call.skill_renders);
    for (const entry of call.skill_plan ?? []) {
      if (entry.rendered_sha256) extras.delete(entry.rendered_sha256);
    }
    // A sent source already has a comparison, even when its evidence is ambiguous.
    if (call.skill_plan) {
      for (const s of call.sources) {
        if (s.kind === "skill" && s.sent !== "none" && s.sent_sha256) extras.delete(s.sent_sha256);
      }
    }
    const complete = call.request_sha256 && call.incomplete === undefined &&
      (call.skill_plan ? call.skill_plan.every(p => p.rendered_sha256) :
        !call.sources.some(s => s.kind === "skill" && s.selected));
    for (const digest of extras) {
      if (!complete || !earlierRender(call, digest)) {
        freshness.unknown++;
        continue;
      }
      freshness.known++;
      freshness.conflicts++;
      freshness.confirmedStale++;
    }
  }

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
      const plan = call.skill_plan;
      if (plan) hasFreshness = true;
      compareExtras(call);
      for (const source of call.sources) {
        const { kind, required, id, sent, version, stage, scope } = source;
        if (kind === "handoff") {
          handoffs.push({ call: call.call, id, required, sent, version, sent_sha256: source.sent_sha256, ...(stage ? { stage } : {}) });
        }
        if (kind !== "skill") continue;
        if (plan && sent !== "none") compareRender(call, source);
        if (!required) continue;
        skills.push({ call: call.call, agent: row.agent, runtime: row.runtime, id, sent, version, ...(scope ? { scope } : {}), ...(stage ? { stage } : {}) });
        if (sent === "none" || sent === "partial" || stage === "limit") gaps++;
        else if (sent === "unknown") count("unknown delivery");
        if (version === null) count("unknown version");
      }
    }
  }
  if (history.observedRotations > rotations) count("unverified rotation", history.observedRotations - rotations);
  return { rotations: history.observedRotations, linked, gaps, skills, unknown, ...(handoffs.length ? { handoffs } : {}), ...(hasFreshness ? { freshness } : {}) };
}
