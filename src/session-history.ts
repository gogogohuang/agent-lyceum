import { cacheEval } from "./cache-eval.js";
import type { NormalizedUsage } from "./usage-normalize.js";
import path from "node:path";
import { readRegularFileCappedNoFollow } from "./fs-util.js";

const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null);
const digest = (id: unknown) => (typeof id === "string" && /^[a-f0-9]{64}$/.test(id) ? id : null);
const label = (s: unknown) => (typeof s === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(s) ? s : "unknown");
type Row = {
  usage: NormalizedUsage;
  compacted: boolean | null;
  model: string;
  modelSource: string;
  phase: string;
  prefixChange: string;
  accounting: string;
  prefixes: { call: string; bytes: number; sha256: string; version: number }[];
  agent: string;
  round: number | null;
  attempt: string;
  runtime: string;
  decision: string;
  reason: string;
  previous: string | null;
  session: string | null;
  before: number | null;
  after: number | null;
  window: number | null;
  projected: number | null;
  plannedPromptBytes: number | null;
  actualPromptBytes: number | null;
  handoffBytes: number | null;
  checkpointReloadBytes: number | null;
  checkpointBytes: number | null;
  recovery: string;
  completed: boolean | null;
  calls: number | null;
};

// Keep full IDs private so display prefixes cannot establish a session match.
type Evidence = Row & {
  beforeWindow: number | null;
  resultRuntime: string;
};

// Claude uses --resume with --fork-session. The new ID inherits the previous context.
function resumedFork(row: Evidence) {
  return row.runtime === "claude-code" && row.resultRuntime === "claude-code" &&
    row.decision === "resume" && row.phase === "resume";
}

function changedSession(row: Evidence) {
  if (resumedFork(row)) return false;
  return row.completed === true && row.previous !== null && row.session !== null && row.previous !== row.session;
}

function rotationOccupancy(rows: Evidence[]) {
  const saved = new Map<string, Evidence>();
  const unknown: Record<string, number> = {};
  const comparisons: { agent: string; attempt: string; oldMinusNewTokens: number }[] = [];
  let rotations = 0;
  for (const row of rows) {
    if (row.completed !== true) continue;
    const old = saved.get(row.agent);
    saved.set(row.agent, row);
    if (!changedSession(row)) continue;
    rotations++;
    // The plan's budget measures the saved session, but its runtime describes the new request.
    const { before, beforeWindow, after, window } = row;
    let reason: string;
    if (!old || old.session !== row.previous) reason = "unconfirmed previous session";
    else if (old.resultRuntime === "unknown" || row.runtime === "unknown" || row.resultRuntime === "unknown")
      reason = "unknown runtime";
    else if (old.resultRuntime !== row.runtime || row.runtime !== row.resultRuntime ||
      (old.runtime !== "unknown" && old.runtime !== old.resultRuntime)) reason = "runtime mismatch";
    else if (before === null || !beforeWindow || before > beforeWindow) reason = "unknown old occupancy";
    else if (after === null || !window || after > window) reason = "unknown new occupancy";
    else if (beforeWindow !== window || (old.window !== null && old.window !== window)) reason = "window mismatch";
    else {
      comparisons.push({ agent: row.agent, attempt: row.attempt, oldMinusNewTokens: before - after });
      continue;
    }
    unknown[reason] = (unknown[reason] ?? 0) + 1;
  }
  const known = comparisons.length;
  return { rotations, known, coverage: rotations ? known / rotations : null, unknown, comparisons };
}

const counters = ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"] as const;
function basis(value: unknown, source: string, estimated = false) {
  return value == null
    ? { status: "unknown", reason: "missing or conflicting " + source }
    : { status: estimated ? "estimated" : "measured", source };
}

function rowEvidence(row: Row) {
  const counterSource = row.accounting === "thread-delta" ? "runtime thread-delta from baseline" : "runtime session_result";
  return {
    ...Object.fromEntries(counters.map(field => [field, basis(row.usage[field], counterSource)])),
    before: basis(row.before, "session budget context"),
    after: basis(row.after, "runtime context"),
    window: basis(row.window, "runtime context window"),
    compacted: basis(row.compacted, "runtime compaction signal"),
    projected: basis(row.projected, "budget projection", true),
    plannedPromptBytes: basis(row.plannedPromptBytes, "planned prompt"),
    actualPromptBytes: basis(row.actualPromptBytes, "rendered prompt"),
    handoffBytes: basis(row.handoffBytes, "handoff"),
    checkpointReloadBytes: basis(row.checkpointReloadBytes, "checkpoint reload"),
    checkpointBytes: basis(row.checkpointBytes, "checkpoint"),
  };
}

// Normalized inputs exclude cache. Do not substitute a missing counter with zero.
function cumulative(rows: Row[]) {
  if (!rows.length) return null;
  let total = 0;
  for (const row of rows) {
    for (const field of counters) {
      const n = row.usage[field];
      if (n === undefined || !Number.isSafeInteger(total + n)) return null;
      total += n;
    }
  }
  return total;
}

// Only export whitelisted metadata. Missing or truncated evidence cannot prove savings.
export function sessionHistory(dir: string) {
  const rows = new Map<string, Evidence>();
  const checkpointSizes = new Map<string, number | null>();
  const seen = new Set<string>();
  const rounds = new Map<string, number>();
  const conflictingRounds = new Set<string>();
  let incomplete = false;
  for (const file of ["log.1.jsonl", "log.jsonl"]) {
    const read = readRegularFileCappedNoFollow(path.join(dir, file), 8 * 1024 * 1024, { singleLink: true });
    if (!read.ok) {
      if (file === "log.jsonl") incomplete = true;
      continue;
    }
    if (read.truncated) incomplete = true;
    for (const line of read.buf.toString().split("\n")) {
      if (!line) continue;
      let e: Record<string, unknown> & {
        event: string;
        budget?: Record<string, unknown>;
        resumeBudget?: Record<string, unknown>;
        prefix?: Record<string, unknown>;
        usage?: Record<string, unknown>;
      };
      try {
        e = JSON.parse(line);
      } catch {
        incomplete = true;
        continue;
      }
      if (
        !["prompt_prefix", "session_plan", "session_result", "session_checkpoint", "session_checkpoint_steps", "session_checkpoint_check"].includes(
          e?.event,
        )
      )
        continue;
      const attempt = label(e.attempt),
        agent = label(e.agent);
      if (attempt === "unknown" || agent === "unknown") {
        incomplete = true;
        continue;
      }
      const key = agent + "/" + attempt;
      // Check before deduplication so replay order cannot hide a conflicting wake.
      const round = count(e.round);
      if (round !== null) {
        if (rounds.has(key) && rounds.get(key) !== round) {
          incomplete = true;
          conflictingRounds.add(key);
        }
        rounds.set(key, round);
      }
      const snapshot = e.event === "session_result" || e.event === "session_plan" || e.event === "session_checkpoint_check";
      const base = key + "/" + e.event;
      const event = snapshot ? base : base + "/" + label(e.phase) + (e.event === "prompt_prefix" ? "/" + e.call : "");
      const repeated = seen.has(event);
      if (repeated && e.event === "prompt_prefix") continue;
      seen.add(event);
      // Keep only evidence shared by all copies of an attempt snapshot.
      function agree<T>(prior: T, next: T, unknown: T): T {
        if (!repeated || prior === next) return next;
        incomplete = true;
        return unknown;
      }
      const row: Evidence = rows.get(key) ?? {
        beforeWindow: null,
        resultRuntime: "unknown",
        agent,
        attempt,
        round: count(e.round),
        runtime: "unknown",
        usage: {},
        compacted: null,
        phase: "unknown",
        prefixChange: "unknown",
        model: "unknown",
        modelSource: "unknown",
        accounting: "unknown",
        prefixes: [],
        decision: "unknown",
        reason: "unknown",
        previous: null,
        session: null,
        before: null,
        after: null,
        window: null,
        projected: null,
        plannedPromptBytes: null,
        actualPromptBytes: null,
        handoffBytes: null,
        checkpointReloadBytes: null,
        checkpointBytes: null,
        recovery: "unknown",
        completed: null,
        calls: null,
      };
      if (e.event === "prompt_prefix") {
        const p = e.prefix;
        if (
          typeof e.call === "string" &&
          e.call.startsWith(attempt + "/") &&
          /^\d+$/.test(e.call.slice(attempt.length + 1)) &&
          p?.version === 1 &&
          typeof p.sha256 === "string" &&
          digest(p.sha256) &&
          count(p.bytes) !== null
        )
          row.prefixes.push({ call: e.call, bytes: count(p.bytes)!, version: 1, sha256: p.sha256 });
      } else if (e.event === "session_plan") {
        row.runtime = agree(row.runtime, label(e.runtime), "unknown");
        row.decision = agree(row.decision, label(e.decision), "unknown");
        row.reason = agree(row.reason, label(e.reason), "unknown");
        row.previous = agree(row.previous, digest(e.previous), null);
        // A rejected resume projects the old session. The replacement prompt starts a new one.
        const planned = e.resumeBudget ?? e.budget;
        row.before = agree(row.before, count(planned?.tokens), null);
        row.beforeWindow = agree(row.beforeWindow, count(planned?.window), null);
        row.projected = agree(row.projected, count(planned?.projected), null);
        row.plannedPromptBytes = agree(row.plannedPromptBytes, count(planned?.promptBytes), null);
        row.handoffBytes = agree(row.handoffBytes, count(e.handoffBytes), null);
        row.checkpointReloadBytes = agree(row.checkpointReloadBytes, count(e.checkpointReloadBytes), null);
        row.actualPromptBytes = agree(row.actualPromptBytes, count(e.budget?.promptBytes), null);
      } else if (e.event === "session_result") {
        row.compacted = agree(row.compacted, typeof e.compacted === "boolean" ? e.compacted : null, null);
        row.after = agree(row.after, count(e.context_tokens), null);
        row.window = agree(row.window, count(e.context_window), null);
        row.resultRuntime = agree(row.resultRuntime, label(e.runtime), "unknown");
        row.session = agree(row.session, digest(e.session), null);
        row.completed = agree(row.completed, typeof e.ok === "boolean" ? e.ok : null, null);
        row.calls = agree(row.calls, count(e.calls), null);
        row.model = agree(row.model, label(e.model), "unknown");
        row.modelSource = agree(row.modelSource, label(e.model_source), "unknown");
        // post_rotation is derived below, never emitted by the runtime.
        const phase = e.cache_phase === "post_rotation" ? "unknown" : label(e.cache_phase);
        row.phase = agree(row.phase, phase, "unknown");
        const accounting = e.accounting === "attempt" || e.accounting === "thread-delta" ? e.accounting : "unknown";
        row.accounting = agree(row.accounting, accounting, "unknown");
        for (const field of ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"] as const) {
          const n = agree(row.usage[field] ?? null, count(e.usage?.[field]), null);
          if (n === null) delete row.usage[field];
          else row.usage[field] = n;
        }
      } else if (e.event === "session_checkpoint_check") {
        const validity = e.validity === "verified" || e.validity === "stale" || e.validity === "invalid" ||
          e.validity === "unavailable" ? e.validity : "unknown";
        row.recovery = agree(row.recovery, validity, "unknown");
      } else {
        const bytes = agree(checkpointSizes.get(event) ?? null, count(e.bytes), null);
        checkpointSizes.set(event, bytes);
        const routed = key + "/session_checkpoint_steps/after";
        if (checkpointSizes.has(routed)) row.checkpointBytes = checkpointSizes.get(routed) ?? null;
        else if (e.phase === "after" || !checkpointSizes.has(base + "/after")) row.checkpointBytes = bytes;
      }
      rows.set(key, row);
    }
  }
  for (const key of conflictingRounds) {
    const row = rows.get(key)!;
    row.round = null;
    row.prefixes = [];
  }
  const evidence = [...rows.values()];
  const usageIncomplete = incomplete || evidence.some(row => row.accounting === "unknown" || row.completed === null);
  const occupancy = rotationOccupancy(evidence);
  // cache_phase describes the request. Only a successful result can establish a new saved session.
  const rotated = new Set<string>();
  const previous = new Map<string, Row>();
  for (const row of evidence) {
    const fork = resumedFork(row);
    // Compare the plan with the result above, then group usage by the runtime that actually ran.
    if (row.resultRuntime !== "unknown") row.runtime = row.resultRuntime;
    const expectsCheck = row.decision === "handoff" || checkpointSizes.has(`${row.agent}/${row.attempt}/session_checkpoint/before`);
    if (expectsCheck && row.recovery === "unknown") incomplete = true;
    const key = JSON.stringify([row.agent, row.runtime, row.session]);
    if (row.phase === "rotation") {
      if (changedSession(row) && row.runtime !== "unknown") rotated.add(key);
      else row.phase = "unknown";
    } else if (row.phase === "resume" && row.completed === true && row.session && row.previous &&
      (row.previous === row.session || fork) && rotated.has(JSON.stringify([row.agent, row.runtime, row.previous]))) {
      rotated.add(key);
      row.phase = "post_rotation";
    }
    const last = previous.get(row.agent);
    if (row.prefixes.length === 1) {
      if (!last) row.prefixChange = "first_observed";
      else if (last.runtime !== row.runtime)
        row.prefixChange = last.runtime === "unknown" || row.runtime === "unknown" ? "unknown" : "runtime_changed";
      else if (last.prefixes.length === 1)
        row.prefixChange = last.prefixes[0]!.sha256 === row.prefixes[0]!.sha256 ? "unchanged" : "stable_content_changed";
    }
    previous.set(row.agent, row);
  }
  const timeline = evidence.map(({ beforeWindow, resultRuntime, ...row }) => ({
    ...row, evidence: rowEvidence(row), previous: row.previous?.slice(0, 16) ?? null, session: row.session?.slice(0, 16) ?? null,
  }));
  const measured = timeline.filter((r) => r.after !== null && r.window !== null && r.window > 0 && r.after <= r.window);
  const cumulativeTokens = usageIncomplete ? null : cumulative(timeline);
  const peak = measured.length ? measured.reduce((n, r) => Math.max(n, r.after!), 0) : null;
  return {
    timeline,
    cumulativeTokens,
    evidence: {
      cumulativeTokens: basis(cumulativeTokens, "sum of normalized attempt usage"),
      peak: basis(peak, "timeline context after attempts"),
    },
    cache: cacheWithEvidence(timeline),
    incomplete:
      incomplete || !timeline.length || timeline.some((r) => r.completed === null || r.decision === "unknown"),
    measured: measured.length,
    attempts: timeline.length,
    coverage: timeline.length ? measured.length / timeline.length : null,
    peak,
    observedRotations: occupancy.rotations,
    rotationOccupancy: occupancy,
    costSavings: null,
    quality: null,
    limitation: "No paired baseline or independent acceptance evidence. Window occupancy is not cumulative billing.",
  };
}

export function cacheWithEvidence(timeline: Parameters<typeof cacheEval>[0]) {
  return cacheEval(timeline).map(group => ({
    ...group,
    evidence: {
      input: basis(group.input, "cache sample usage"),
      read: basis(group.read, "cache read usage"),
      write: basis(group.write, "cache write usage"),
    },
  }));
}
