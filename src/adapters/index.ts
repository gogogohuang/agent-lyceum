import { reviewScratch } from "./review-scratch.js";
import { isolatedWake } from "./isolated.js";
import { resetTime } from "../quota-resume.js";
import { requireRuntimeAccess } from "../runtime-access.js";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath, isInside } from "../paths.js";
import { scratchCwd, writePolicy } from "../policy.js";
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

// Use only a directory already writable by this invocation. A read-only
// reviewer owns its per-wake scratch cwd, never the checkout under review.
function claudeTemp(input: WakeInput, inv: Invocation): (() => void) | undefined {
  if (inv.cmd !== "claude") return;
  // Leave coordination and Solo policy overrides unchanged. Neither may allocate a Team reviewer directory.
  if (input.policy && (input.agent.name === input.project.lead || input.project.solo)) return;
  const workspace = input.project.workspaces?.[input.agent.name];
  if (!input.policy && !workspace) return;
  const root = input.policy ? input.workDir : workspace!.root;
  const expected = input.policy ? scratchCwd(input.workDir) : workspace!.dir;
  const cwd = fs.realpathSync(inv.cwd);
  const policy = input.policy ?? writePolicy(input.project, input.agent);
  if (path.resolve(expected) !== path.resolve(inv.cwd) || fs.lstatSync(inv.cwd).isSymbolicLink()
    || !isInside(fs.realpathSync(root), cwd) || policy.deny.some(d => isInside(canonicalPath(d), cwd))) {
    throw new Error("No authorized Claude temporary directory");
  }
  const dir = fs.mkdtempSync(path.join(cwd, ".lyceum-tmp-"));
  const owner = fs.lstatSync(dir);
  inv.env = { ...inv.env, TMPDIR: dir, TEMP: dir, TMP: dir, CLAUDE_CODE_TMPDIR: dir };
  return () => {
    const current = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!current) return;
    if (!current.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino || fs.realpathSync(dir) !== dir) {
      throw new Error("Claude temporary directory changed during invocation");
    }
    fs.rmSync(dir, { recursive: true });
  };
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
  let scoped: ReturnType<typeof reviewScratch>;
  try {
    scoped = reviewScratch(input);
    inv = !scoped ? buildInvocation(input) : input.agent.runtime === "claude-code"
      ? buildClaudeInvocation(input, scoped.dir) : buildCodexInvocation(input, scoped.dir);
    if (inv.env) delete inv.env.LYCEUM_REVIEW_SCRATCH_SCOPE;
  } catch (e) {
    scoped?.close();
    // kind "config" stops at once and is not retried with backoff; the same oversized prompt would fail again.
    if (e instanceof CursorPromptTooLongError) return { ok: false, text: "", exitCode: null, timedOut: false, error: e.message, kind: "config" };
    throw e;
  }
  let cleanup: (() => void) | undefined;
  try {
    if (scoped) {
      const dir = scoped.dir;
      inv.env = { ...inv.env, TMPDIR: dir, TEMP: dir, TMP: dir, CLAUDE_CODE_TMPDIR: dir };
      cleanup = scoped.close;
    } else cleanup = claudeTemp(input, inv);
  } catch {
    if (inv.transientFile) fs.rmSync(inv.transientFile, { force: true });
    return { ok: false, text: "", exitCode: null, timedOut: false, error: "Cannot prepare Claude temporary directory", kind: "config" };
  }
  const startedAt = Date.now();
  const result = await runInvocation(inv, {
    onStarted: scoped?.started,
    timeoutSec: input.timeoutSec,
    signal: input.signal,
    logDir: input.logDir ?? path.join(input.workDir, "logs"),
  }).finally(() => {
    cleanup?.();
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
