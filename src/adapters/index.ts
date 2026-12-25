import { isolatedWake } from "./isolated.js";
import { resetTime } from "../quota-resume.js";
import { requireRuntimeAccess } from "../runtime-access.js";
import fs from "node:fs";
import path from "node:path";
import { runInvocation } from "../process-runner.js";
import { buildClaudeInvocation } from "./claude.js";
import { buildCodexInvocation } from "./codex.js";
import { codexContext } from "./codex-context.js";
import { buildCursorInvocation, CursorPromptTooLongError } from "./cursor.js";
import type { Invocation, Invoker, WakeInput, WakeResult } from "./types.js";

export function buildInvocation(input: WakeInput): Invocation {
  switch (input.agent.runtime) {
    case "claude-code":
      return buildClaudeInvocation(input);
    case "codex":
      return buildCodexInvocation(input);
    case "cursor":
      return buildCursorInvocation(input);
    default:
      throw new Error(`Agent "${input.agent.name}" has no runtime`);
  }
}

function sanitizeFailure(input: WakeInput, result: WakeResult, label: string) {
  // Failed CLI output may contain arbitrary prompt or tool bytes. Keep classification for retry/fallback.
  if (!result.ok && result.error && (input.isolated || (!result.timedOut && !result.cancelled))) {
    if (input.project.dispatcher.quota_resume?.enabled && (result.kind === "quota" || result.kind === "rate_limit")) {
      result.quotaResetMs = resetTime(result.error, Date.now());
    }
    result.error = `${label} failed (${result.kind ?? "unknown"}, exit ${result.exitCode ?? "unavailable"})`;
  }
}

export const realInvoker: Invoker = async (input) => {
  let inv: Invocation;
  try {
    requireRuntimeAccess(input.project.home, !!input.isolated);
    if (input.isolated) {
      const result = await isolatedWake(input, buildInvocation);
      sanitizeFailure(input, result, "Isolated CLI");
      return result;
    }
  } catch (e) {
    return { ok: false, text: "", exitCode: null, timedOut: false, error: (e as Error).message, kind: "config" };
  }
  try {
    inv = buildInvocation(input);
  } catch (e) {
    // kind "config" stops at once and is not retried with backoff; the same oversized prompt would fail again.
    if (e instanceof CursorPromptTooLongError) return { ok: false, text: "", exitCode: null, timedOut: false, error: e.message, kind: "config" };
    throw e;
  }
  const startedAt = Date.now();
  const result = await runInvocation(inv, {
    timeoutSec: input.timeoutSec,
    signal: input.signal,
    logDir: input.logDir ?? path.join(input.workDir, "logs"),
  }).finally(() => {
    if (inv.transientFile) fs.rmSync(inv.transientFile, { force: true });
  });
  // `codex exec --json` prints thread totals only. A failed or killed attempt has still grown the thread, so it is read then too.
  if (inv.cmd === "codex" && !input.classifyOnly) {
    const thread = result.sessionId ?? result.killedUsage?.sessionId ?? input.sessionId;
    if (thread) Object.assign(result, codexContext(thread, inv.env?.CODEX_HOME, startedAt));
  }
  sanitizeFailure(input, result, inv.cmd);
  if (input.classifyOnly && result.ok) {
    result.invokedRuntime = inv.cmd === "claude" ? "claude-code" : inv.cmd;
    result.invokedModel = input.agent.model;
  }
  return result;
};

export { runInvocation };

export type { Invoker, WakeInput, WakeResult } from "./types.js";
