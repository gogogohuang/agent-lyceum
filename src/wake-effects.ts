import path from "node:path";
import type { WakeInput } from "./adapters/types.js";
import { atomicWrite } from "./fs-util.js";
import { mailDir, type AttemptRecord } from "./message-store.js";
import { osSandboxAvailable } from "./policy.js";

// A runtime can stop after a tool completed and before reporting any tool event.
// Classify the actual candidate before entry. The built-in Codex adapter inherits
// host tools, and Cursor has no per-path OS enforcement. A custom invoker must
// honor the supplied capabilities and report any extra tool use.
export function mayActExternally(input: Pick<WakeInput, "agent" | "isolated" | "policy">, host: boolean): boolean {
  if (input.isolated) return false;
  const { agent } = input;
  if (agent.runtime === "cursor" || (host && (agent.runtime !== "claude-code" || !osSandboxAvailable()))) return true;
  if (agent.allowMcp?.length || agent.allowWeb === "search" || agent.allowWeb === "fetch") return true;
  const s = input.policy ? undefined : agent.sandbox;
  return !!(s?.network.length || s?.unixSockets.length || s?.localBinding || s?.write.length);
}

export function replayWarning(id: string, timeout: boolean): string {
  return "Cannot safely replay " + id + ": reconcile the " + (timeout ? "timed-out" : "interrupted") +
    " operation against its external receipt first. Check the attempt log and provider audit records for writes or pending requests. Unisolated Codex can use host tools. Missing tool events do not prove read-only execution. Keep the run stopped if uncertain.";
}

type Scope = "not-started" | "local" | "unconfirmed" | "no-external-effects";
type RecordedAttempt = AttemptRecord & { effect_scope?: Scope };

// Keep the disposition in the attempt itself: finishAttempt preserves extra
// fields when parking, publishing and committing. No separate cleanup window.
export function recordScope(dir: string, attempt: RecordedAttempt, scope: Scope): void {
  const file = path.join(mailDir(dir), "attempts", attempt.id + ".json");
  atomicWrite(file, JSON.stringify({ ...attempt, effect_scope: scope }, null, 2));
  attempt.effect_scope = scope;
}

export function needsReconciliation(attempt: RecordedAttempt, legacyRisk: boolean): boolean {
  const scope = attempt.effect_scope;
  if (scope === undefined) return legacyRisk && (attempt.status === "failed" || attempt.status === "output_ready");
  return scope !== "not-started" && scope !== "local" && scope !== "no-external-effects";
}
