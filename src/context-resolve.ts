/**
 * Opt-in environment Context Resolver (#213 S1).
 *
 * Only `resolved` facts become optional `ContextItem`s for #211 selection.
 */
import { isCommitId, type ReviewTarget } from "./attribution.js";
import { describeTaskReferences } from "./task-references.js";
import { describeVerificationEnvironment, describeVerificationExecution, type VerificationContext } from "./verification-environment.js";
import {
  type ContextFact as CoreContextFact,
  type ContextFactReason,
  type ContextGitRunner,
  defaultContextGitRunner,
  failureReason,
  resolveRepository,
} from "../packages/lyceum-ctx-tool/src/core/context-resolve.js";

export {
  environmentFactItems,
  parseGithubStyleRemote,
  resolveRepository,
  setContextGitRunnerForTest,
} from "../packages/lyceum-ctx-tool/src/core/context-resolve.js";
export type { ContextFactReason, ContextFactStatus, ContextGitResult, ContextGitRunner, ParsedRemote } from "../packages/lyceum-ctx-tool/src/core/context-resolve.js";

export const CONTEXT_PROVIDERS = ["repository", "verification_environment", "workspace", "run_baseline", "task_references"] as const;
export type ContextProviderName = (typeof CONTEXT_PROVIDERS)[number];

export type ContextFact = CoreContextFact<ContextProviderName>;

/** Optional #209 metrics clock for per-provider timing (best-effort; never throws). */
export interface ContextResolveMetricsClock {
  now: () => number | undefined;
  durationMs: (start: number | undefined) => number | undefined;
}

/** One configured provider's fact plus optional timing when a clock was supplied. */
export interface ResolvedProviderResult {
  fact: ContextFact;
  /** Absent when no clock was passed or the measurement failed. */
  durationMs?: number;
}

interface ProviderContext {
  projectDir: string;
  readOnly: boolean;
  verification?: VerificationContext;
  baseline?: {
    baseRef?: string;
    baseSha?: string;
    workspaceBase?: string;
    reviewTarget?: ReviewTarget;
  };
  references?: Parameters<typeof describeTaskReferences>[0];
}

function describeRunBaseline(baseline: NonNullable<ProviderContext["baseline"]>): string | undefined {
  const { baseRef, baseSha, workspaceBase, reviewTarget } = baseline;
  const parts: string[] = [];
  const ref = baseRef && /^[\w./-]{1,200}$/.test(baseRef) ? `${baseRef} @ ` : "";
  if (isCommitId(baseSha)) parts.push(`recorded run base=${ref}${baseSha}`);
  if (isCommitId(workspaceBase) && workspaceBase !== baseSha) parts.push(`workspace start commit=${workspaceBase}`);
  if (isCommitId(reviewTarget?.base) && isCommitId(reviewTarget?.head) && reviewTarget.base.length === reviewTarget.head.length) {
    parts.push(`pinned review comparison: base=${reviewTarget.base}, head=${reviewTarget.head}`);
  }
  return parts.length ? parts.join(" | ") : undefined;
}

/**
 * Run only the providers listed in config. Unset/empty → no calls (legacy).
 * Unknown names are rejected by the config schema before this runs.
 * When `clock` is set, time each provider inside this loop (single dispatch point).
 */
export function resolveConfiguredProviders(
  providers: readonly string[] | undefined,
  dir: string,
  run: ContextGitRunner = defaultContextGitRunner,
  now: () => Date = () => new Date(),
  clock?: ContextResolveMetricsClock,
  context?: ProviderContext,
): ResolvedProviderResult[] {
  if (!providers?.length) return [];
  const out: ResolvedProviderResult[] = [];
  for (const name of providers) {
    if (!isContextProvider(name)) continue;
    let start: number | undefined;
    try {
      start = clock?.now();
    } catch {
      // Metrics must not fail the wake.
    }
    let fact: ContextFact;
    if (name === "repository") {
      fact = resolveRepository(dir, run, now);
    } else {
      let value: string | undefined;
      let reason: ContextFactReason | undefined;
      try {
        if (name === "verification_environment") {
          try {
            const observation = describeVerificationEnvironment(dir);
            value = observation.value;
            if (observation.truncated) reason = "truncated";
          } catch (error) {
            // Keep the execution facts below when only the package scan fails.
            if (!context?.verification) throw error;
            reason = failureReason(error);
          }
          if (context?.verification) {
            value = [value, `agent cwd=${JSON.stringify(dir)}`, describeVerificationExecution(context.verification)]
              .filter(Boolean).join(" | ");
          }
        } else if (name === "run_baseline") {
          if (context?.baseline) value = describeRunBaseline(context.baseline);
        } else if (name === "task_references") {
          if (context?.references) value = describeTaskReferences(context.references);
        } else {
          const head = run(dir, ["rev-parse", "--verify", "HEAD"]);
          reason = head.reason;
          if (head.ok && /^[0-9a-f]{40,64}$/.test(head.stdout ?? "")) {
            const access = context?.readOnly ? "read-only repository" : "writes subject to run policy";
            value = `cwd=${JSON.stringify(dir)}, HEAD=${head.stdout}, ${access}`;
            if (context) value += `, project checkout=${JSON.stringify(context.projectDir)}`;
          }
        }
      } catch (error) {
        reason = failureReason(error);
      }
      fact = { provider: name, status: value ? "resolved" : "unavailable", ...(reason || !value ? { reason: reason ?? "missing" } : {}), value, source: name, observedAt: now().toISOString(), scope: dir };
    }
    const entry: ResolvedProviderResult = { fact };
    try {
      const durationMs = clock?.durationMs(start);
      if (durationMs !== undefined) entry.durationMs = durationMs;
    } catch {
      // Metrics must not fail the wake.
    }
    out.push(entry);
  }
  return out;
}

function isContextProvider(name: string): name is ContextProviderName {
  return (CONTEXT_PROVIDERS as readonly string[]).includes(name);
}
