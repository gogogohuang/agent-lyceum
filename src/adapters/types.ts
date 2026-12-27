import type { ErrorKind } from "../schema.js";
import type { ResolvedAgent, ResolvedProject } from "../config.js";
import type { WritePolicy } from "../policy.js";
import type { AgentWorkspace } from "../worktree.js";

export interface WakeInput {
  isolated?: "implement" | "review";
  recoveryFile?: string;
  observeSandbox?: (applied: ReturnType<typeof import("../isolation.js").isolatedProcess>["applied"]) => void;
  observePrompt?: (system: string, user: string) => void;
  observeTool?: (event: unknown) => void;
  /** What the agent runs during the call, output included. Only an adapter whose runtime reports it calls this. */
  observeLookup?: (event: import("../context-lookups.js").LookupEvent) => void;
  /** Isolated, prompt-only classification or independent proposal review. */
  classifyOnly?: boolean;
  project: ResolvedProject;
  agent: ResolvedAgent;
  /** Scratch dir for generated per-agent files (inside the run dir, never in the repo). */
  workDir: string;
  systemPrompt: string;
  userPrompt: string;
  sessionId?: string;
  timeoutSec: number;
  /** The agent's own git worktree, when it does not work in the main repo. */
  workspace?: AgentWorkspace;
  /** Stop the wake-up (kill its process tree) when this fires. */
  signal?: AbortSignal;
  /** Invocation directory. Raw streams are never persisted by the runner. */
  logDir?: string;
  /**
   * Replaces the agent's normal write policy (memory tidy: only the dirs being tidied). The repo is then not writable
   * either: the runtime starts in an empty scratch dir inside `workDir` and may only read the repo.
   */
  policy?: WritePolicy;
}

export interface WakeResult {
  quotaResetMs?: number;
  /** CLI selected by the adapter, independent of any claim in the reply. */
  invokedRuntime?: string;
  invokedModel?: string;
  ok: boolean;
  text: string;
  sessionId?: string;
  /**
   * Token usage as reported by the runtime; absent = not reported (never 0, never estimated). `inputTokens` is uncached
   * input: it excludes cache reads and, for Claude, cache writes. For Codex, whether it includes cache writes is unverified.
   */
  inputTokens?: number;
  outputTokens?: number;
  /** Prompt-cache usage: input tokens read from / written to the cache. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /**
   * The counts are cumulative for the session's thread (Codex, fresh or resumed), not this attempt's own. Read them only
   * through `normalizeUsage`, which subtracts the stored baseline. A process that did not exit by itself (`exitCode` null)
   * never sets a new baseline, and `state.usage_wakes` marks baselines stale after wakes an older binary added.
   */
  sessionCumulative?: true;
  /** The runtime printed its all-zero placeholder instead of measured usage, so wake metrics record no tokens. */
  usageUnreported?: true;
  /**
   * Usage printed before a timeout or cancel killed the process, with the thread id seen so far. Kept apart from the
   * fields above, which stay empty for a killed attempt; `normalizeUsage` prefers it, so state and wake metrics agree.
   */
  killedUsage?: ParsedUsage;
  /** Tokens in the session's context after the last model call (its input, cache and output), not the invocation total. Absent = unknown. */
  contextTokens?: number;
  /** The context window of the model that made that call. Absent = unknown. */
  contextWindow?: number;
  contextCompacted?: true;
  /** Runtime usage attribution. null means ambiguous, never fall back to a configured model. */
  reportedModel?: string | null;
  exitCode: number | null;
  timedOut: boolean;
  /** Trusted invoker evidence only. A missing receipt or empty output is not proof. */
  noExternalEffects?: true;
  error?: string;
  /** Stopped because the run was cancelled, not because it failed. */
  cancelled?: boolean;
  /** Why it failed, for the fallback decision. Unset on success and on cancellation. */
  kind?: ErrorKind;
}

export type Parsed = {
  /** A complete runtime receipt that the turn failed before any action. */
  noExternalEffects?: true;
  ok: boolean;
  text: string;
  sessionId?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  sessionCumulative?: true;
  usageUnreported?: true;
  contextTokens?: number;
  contextWindow?: number;
  contextCompacted?: true;
  /** Runtime usage attribution. null means ambiguous, never fall back to a configured model. */
  reportedModel?: string | null;
  error?: string;
  /** Set on failure only; `unknown` when no rule recognizes the output. */
  kind?: ErrorKind;
};

export type ParsedUsage = Pick<Parsed, "sessionId" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "sessionCumulative" | "usageUnreported">;

/** Reads a runtime's stdout line by line while it runs, keeping only what it needs. */
export interface StreamParser {
  line(text: string): void;
  /** A line was longer than is kept: `line` will not see it. */
  skipped?(): void;
  /** completeOutput requires EOF on both pipes and no loss from either tail. */
  finish(out: { code: number | null; stdoutTail: string; stderrTail: string; completeOutput?: boolean }): Parsed;
  /**
   * Opt-in, for a killed process: the usage in the lines seen so far. It must not do any I/O, because it runs on the
   * dispatcher's thread after the timers are gone.
   */
  usage?(): ParsedUsage;
}

export interface Invocation {
  /** Runtime input/output file to discard after parsing, including failure and cancellation. */
  transientFile?: string;
  cmd: string;
  args: string[];
  stdin: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Interpret the finished process from its (tail of) output. Used when `stream` is absent. */
  parse(out: { stdout: string; stderr: string; code: number | null }): Parsed;
  /** Preferred over `parse`: sees every stdout line as it is read, so memory stays bounded however much the runtime prints. */
  stream?(): StreamParser;
}

export type Invoker = (input: WakeInput) => Promise<WakeResult>;
