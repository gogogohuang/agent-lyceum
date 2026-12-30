import { reviewerLocation, ReviewerLocationError } from "./reviewer-location.js";
import { privateDirectory, soloTemporaryDirectory } from "./temporary-lifecycle.js";
import { reviewScratch } from "./review-scratch.js";
import { isolatedWake } from "./isolated.js";
import { resetTime } from "../quota-resume.js";
import { requireRuntimeAccess } from "../runtime-access.js";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath, isInside } from "../paths.js";
import { scratchCwd, writePolicy } from "../policy.js";
import { isolatedLifecycle, leader } from "../runtime-ownership.js";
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
function invocationTemp(input: WakeInput, inv: Invocation): ReturnType<typeof privateDirectory> | undefined {
  if (inv.cmd !== "claude" && !(inv.cmd === "codex" && !input.policy && !input.classifyOnly)) return;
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
    throw new Error("No authorized runtime temporary directory");
  }
  const temp = privateDirectory(input, cwd, ".lyceum-tmp-");
  const dir = temp.dir;
  inv.env = { ...inv.env, TMPDIR: dir, TEMP: dir, TMP: dir, CLAUDE_CODE_TMPDIR: dir };
  return temp;
}

async function trackedIsolatedWake(input: WakeInput) {
  if (input.isolated === "review") return isolatedWake(input, buildInvocation);
  fs.mkdirSync(input.workDir, { recursive: true });
  const files = privateDirectory(input, fs.realpathSync(input.workDir), ".invocation-");
  let interrupted = true;
  try {
    return await isolatedLifecycle.run({
      onStarted: pid => files.started(pid),
      onStopped(normal) { files.stopped(normal); interrupted = !normal; },
    }, () => isolatedWake(input, buildInvocation));
  } finally { files.close(interrupted); }
}

export const realInvoker: Invoker = async (input) => {
  let inv: Invocation;
  try {
    requireRuntimeAccess(input.project.home, !!input.isolated);
    if (input.isolated) {
      const result = await trackedIsolatedWake(input);
      sanitizeFailure(input, result, "Isolated CLI");
      return result;
    }
  } catch (e) {
    return { ok: false, text: "", exitCode: null, timedOut: false, error: (e as Error).message, kind: "config" };
  }
  let scoped: ReturnType<typeof reviewScratch>;
  let temp: ReturnType<typeof privateDirectory> | undefined;
  let files: ReturnType<typeof privateDirectory> | undefined;
  let interrupted = true;
  const discardFiles = () => {
    if (files) files.close(interrupted);
    else if (inv?.transientFile) fs.rmSync(inv.transientFile, { force: true });
  };
  try {
    const reviewerParent = reviewerLocation(input);
    scoped = reviewScratch(input);
    // A child allow cannot override a protected agents/ ancestor. Report the
    // missing grant before creating control files or launching the reviewer.
    if (reviewerParent && !scoped && input.agent.runtime === "claude-code" &&
        input.policy?.deny.some(d => isInside(canonicalPath(d), scratchCwd(reviewerParent)))) {
      throw new ReviewerLocationError("Claude reviewer needs an authorized temporary directory. The run protects its working directory and no matching scratch grant was found.");
    }
    // Keep runtime control files outside child scratch without changing policy or ship paths.
    if (input.agent.runtime === "claude-code" || input.agent.runtime === "codex") {
      fs.mkdirSync(input.workDir, { recursive: true });
      if (reviewerParent) reviewerLocation(input, reviewerParent);
      files = privateDirectory(input, reviewerParent ?? fs.realpathSync(input.workDir), ".invocation-");
      temp = soloTemporaryDirectory(input);
      inv = input.agent.runtime === "claude-code"
        ? buildClaudeInvocation(input, scoped?.dir, files.dir, temp?.dir)
        : buildCodexInvocation(input, scoped?.dir, files.dir, temp?.dir);
    } else {
      if (input.project.run?.layout === "run") {
        fs.mkdirSync(input.workDir, { recursive: true });
        files = privateDirectory(input, fs.realpathSync(input.workDir), ".invocation-");
      }
      inv = buildInvocation(input);
    }
    if (inv.env) delete inv.env.LYCEUM_REVIEW_SCRATCH_SCOPE;
  } catch (e) {
    try { scoped?.close(); temp?.close(); } finally { discardFiles(); }
    // kind "config" stops at once and is not retried with backoff; the same oversized prompt would fail again.
    if (e instanceof ReviewerLocationError || e instanceof CursorPromptTooLongError) return { ok: false, text: "", exitCode: null, timedOut: false, error: e.message, kind: "config" };
    throw e;
  }
  try {
    const dir = scoped?.dir ?? temp?.dir;
    if (dir) {
      inv.env = { ...inv.env, TMPDIR: dir, TEMP: dir, TMP: dir, CLAUDE_CODE_TMPDIR: dir };
    } else temp = invocationTemp(input, inv);
  } catch {
    discardFiles();
    return { ok: false, text: "", exitCode: null, timedOut: false, error: "Cannot prepare runtime temporary directory", kind: "config" };
  }
  const startedAt = Date.now();
  const result = await runInvocation(inv, {
    onNormalClose() { if (process.platform === "win32") interrupted = false; },
    onStarted(pid) {
      const observed = leader(pid);
      files?.started(pid, observed);
      temp?.started(pid, observed);
      scoped?.started(pid);
    },
    onStopped(normal) {
      files?.stopped(normal);
      temp?.stopped(normal);
      interrupted = !normal;
    },
    timeoutSec: input.timeoutSec,
    signal: input.signal,
    logDir: input.logDir ?? path.join(input.workDir, "logs"),
  }).finally(() => {
    try { scoped?.close(interrupted); temp?.close(interrupted); } finally { discardFiles(); }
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
