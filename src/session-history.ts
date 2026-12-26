import { cacheEval } from "./cache-eval.js";
import type { NormalizedUsage } from "./usage-normalize.js";
import path from "node:path";
import { readRegularFileCappedNoFollow } from "./fs-util.js";

const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null);
const short = (id: unknown) => (typeof id === "string" && /^[a-f0-9]{64}$/.test(id) ? id.slice(0, 16) : null);
const label = (s: unknown) => (typeof s === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(s) ? s : "unknown");
type Row = {
  usage: NormalizedUsage;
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
  checkpointBytes: number | null;
  recovery: string;
  completed: boolean | null;
  calls: number | null;
};

// Only export whitelisted metadata. Missing or truncated evidence cannot prove savings.
export function sessionHistory(dir: string) {
  const rows = new Map<string, Row>();
  const seen = new Set<string>();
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
        !["prompt_prefix", "session_plan", "session_result", "session_checkpoint", "session_checkpoint_check"].includes(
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
      const snapshot = e.event === "session_result" || e.event === "session_plan";
      const event = snapshot
        ? key + "/" + e.event
        : key + "/" + e.event + "/" + label(e.phase) + "/" + (e.event === "prompt_prefix" ? e.call : "");
      const repeated = seen.has(event);
      if (repeated && !snapshot) continue;
      seen.add(event);
      // Keep only evidence shared by all copies of an attempt snapshot.
      function agree<T>(prior: T, next: T, unknown: T): T {
        if (!repeated || prior === next) return next;
        incomplete = true;
        return unknown;
      }
      const row: Row = rows.get(key) ?? {
        agent,
        attempt,
        round: count(e.round),
        runtime: "unknown",
        usage: {},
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
          short(p.sha256) &&
          count(p.bytes) !== null
        )
          row.prefixes.push({ call: e.call, bytes: count(p.bytes)!, version: 1, sha256: p.sha256 });
      } else if (e.event === "session_plan") {
        row.runtime = agree(row.runtime, label(e.runtime), "unknown");
        row.decision = agree(row.decision, label(e.decision), "unknown");
        row.reason = agree(row.reason, label(e.reason), "unknown");
        row.previous = agree(row.previous, short(e.previous), null);
        // A rejected resume projects the old session. The replacement prompt starts a new one.
        const planned = e.resumeBudget ?? e.budget;
        row.before = agree(row.before, count(planned?.tokens), null);
        row.projected = agree(row.projected, count(planned?.projected), null);
        row.plannedPromptBytes = agree(row.plannedPromptBytes, count(planned?.promptBytes), null);
        row.actualPromptBytes = agree(row.actualPromptBytes, count(e.budget?.promptBytes), null);
      } else if (e.event === "session_result") {
        row.after = agree(row.after, count(e.context_tokens), null);
        row.window = agree(row.window, count(e.context_window), null);
        row.session = agree(row.session, short(e.session), null);
        row.completed = agree(row.completed, typeof e.ok === "boolean" ? e.ok : null, null);
        row.calls = agree(row.calls, count(e.calls), null);
        row.model = agree(row.model, label(e.model), "unknown");
        row.modelSource = agree(row.modelSource, label(e.model_source), "unknown");
        row.phase = agree(row.phase, label(e.cache_phase), "unknown");
        const accounting = e.accounting === "attempt" || e.accounting === "thread-delta" ? e.accounting : "unknown";
        row.accounting = agree(row.accounting, accounting, "unknown");
        for (const field of ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"] as const) {
          const n = agree(row.usage[field] ?? null, count(e.usage?.[field]), null);
          if (n === null) delete row.usage[field];
          else row.usage[field] = n;
        }
      } else if (e.event === "session_checkpoint_check") row.recovery = label(e.validity);
      else row.checkpointBytes = count(e.bytes);
      rows.set(key, row);
    }
  }
  const timeline = [...rows.values()];
  // cache_phase describes the request. Only a successful result can establish a new saved session.
  const rotated = new Set<string>();
  let observedRotations = 0;
  const previous = new Map<string, Row>();
  for (const row of timeline) {
    const key = JSON.stringify([row.agent, row.runtime, row.session]);
    const changed = row.completed === true && row.previous !== null && row.session !== null && row.previous !== row.session;
    if (changed) observedRotations++;
    if (row.phase === "rotation") {
      if (changed) rotated.add(key);
      else row.phase = "unknown";
    } else if (row.phase === "resume" && row.completed === true && row.session && row.previous === row.session && rotated.has(key)) {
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
  const measured = timeline.filter((r) => r.after !== null && r.window !== null && r.window > 0 && r.after <= r.window);
  return {
    timeline,
    cache: cacheEval(timeline),
    incomplete:
      incomplete || !timeline.length || timeline.some((r) => r.completed === null || r.decision === "unknown"),
    measured: measured.length,
    attempts: timeline.length,
    coverage: timeline.length ? measured.length / timeline.length : null,
    peak: measured.length ? measured.reduce((n, r) => Math.max(n, r.after!), 0) : null,
    observedRotations,
    costSavings: null,
    quality: null,
    limitation: "No paired baseline or independent acceptance evidence. Window occupancy is not cumulative billing.",
  };
}
