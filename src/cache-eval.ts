import { createHash } from "node:crypto";
import type { NormalizedUsage } from "./usage-normalize.js";

export function prefixEvidence(system: string, boundary: string) {
  const end = system.indexOf(boundary);
  // A persona may contain the boundary text too. With several matches the real one is unknown, so do not guess.
  if (end < 0 || system.indexOf(boundary, end + 1) >= 0) return null;
  const stable = system.slice(0, end + boundary.length);
  return { version: 1, bytes: Buffer.byteLength(stable), sha256: createHash("sha256").update(stable).digest("hex") };
}
type Sample = {
  runtime: string;
  model: string;
  phase: string;
  usage: NormalizedUsage;
  calls: number | null;
  prefixes?: readonly { call: string }[];
  accounting: string;
  after?: number | null;
  window?: number | null;
  // Only directly measured reload input qualifies. Stored checkpoint bytes do not.
  checkpointReloadTokens?: number | null;
};
const valid = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export function cacheEval(samples: Sample[]) {
  const groups = new Map<
    string,
    {
      runtime: string;
      model: string;
      phase: string;
      attempts: number;
      known: number;
      input: number;
      read: number;
      write: number;
      writeKnown: number;
      windowPeak: number | null;
      windowKnown: number;
      reload: number;
      reloadKnown: number;
      unknown: Record<string, number>;
    }
  >();
  for (const sample of samples) {
    const { runtime, model, phase, usage, calls, accounting } = sample;
    const id = JSON.stringify([runtime, model, phase]);
    const g: ReturnType<typeof groups.get> = groups.get(id) ?? {
      runtime,
      model,
      phase,
      attempts: 0,
      known: 0,
      input: 0,
      read: 0,
      write: 0,
      writeKnown: 0,
      windowPeak: null,
      windowKnown: 0,
      reload: 0,
      reloadKnown: 0,
      unknown: {},
    };
    groups.set(id, g);
    g.attempts++;
    const gap = (reason: string) => {
      g.unknown[reason] = (g.unknown[reason] ?? 0) + 1;
    };
    if (accounting !== "attempt" && accounting !== "thread-delta") {
      gap("unknown usage accounting");
      continue;
    }
    // Repeated prefix records can describe one call, but distinct IDs contradict a single-call result.
    const prefixes = sample.prefixes;
    if (calls !== 1 || phase === "unknown" || prefixes?.some((p) => p.call !== prefixes[0]!.call)) {
      gap("ambiguous call boundary");
      continue;
    }
    if (
      !["codex", "claude-code"].includes(runtime) ||
      typeof model !== "string" ||
      !model.trim() ||
      model.trim().toLowerCase() === "unknown"
    ) {
      gap("unknown runtime or model");
      continue;
    }
    const { inputTokens: input, cacheReadTokens: read, cacheWriteTokens: write } = usage;
    const { after, window, checkpointReloadTokens } = sample;
    if (valid(write)) {
      g.write += write;
      g.writeKnown++;
    }
    if (valid(after) && valid(window) && window > 0 && after <= window) {
      g.windowPeak = g.windowPeak === null ? after : Math.max(g.windowPeak, after);
      g.windowKnown++;
    }
    if (valid(checkpointReloadTokens)) {
      g.reload += checkpointReloadTokens;
      g.reloadKnown++;
    }
    if (!valid(input) || !valid(read)) {
      gap("missing input or cache read");
      continue;
    }
    // Adapters emit input net of cache hits. Codex input originally included hits.
    let total = input + read;
    if (runtime === "claude-code") {
      if (!valid(write)) {
        gap("missing Claude cache write");
        continue;
      }
      total += write;
    }
    if (!Number.isSafeInteger(total) || !total) {
      gap("invalid or zero denominator");
      continue;
    }
    g.known++;
    g.input += total;
    g.read += read;
  }
  return [...groups.values()].map((g) => {
    // Reject the whole aggregate so sample order cannot select a partial rate.
    if (!valid(g.input) || !valid(g.read)) {
      g.unknown["unsafe group totals"] = g.known;
      g.known = 0;
    }
    const { reload, reloadKnown, ...group } = g;
    const safeReload = valid(reload);
    return {
      ...group,
      write: g.writeKnown && valid(g.write) ? g.write : null,
      writeKnown: valid(g.write) ? g.writeKnown : 0,
      writeUnit: "tokens",
      windowPeakUnit: "tokens",
      checkpointReload: {
        value: reloadKnown && safeReload ? reload : null,
        unit: "tokens",
        known: safeReload ? reloadKnown : 0,
        status: reloadKnown && safeReload ? "measured" : "unknown",
        reason: !safeReload ? "unsafe reload total" : reloadKnown ? null : "no measured checkpoint reload tokens",
      },
      input: g.known ? g.input : null,
      read: g.known ? g.read : null,
      rate: g.known ? g.read / g.input : null,
      coverage: g.known / g.attempts,
      savings: null,
    };
  });
}
