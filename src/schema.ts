import { NAME_RE } from "./paths.js";
import { z } from "zod";
import { CONTEXT_PROVIDERS, type ContextProviderName } from "./context-resolve.js";

export const RUNTIMES = ["claude-code", "codex", "cursor"] as const;
export type Runtime = (typeof RUNTIMES)[number];

/** Union of both runtimes' levels; `validate` rejects the ones a given runtime does not accept. */
export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** Levels each runtime's CLI accepts (`claude --effort`, codex `model_reasoning_effort`). */
export const RUNTIME_EFFORTS: Record<Runtime, readonly Effort[]> = {
  "claude-code": ["low", "medium", "high", "xhigh", "max"],
  codex: ["minimal", "low", "medium", "high", "xhigh"],
  cursor: [],
};

export function isGrokModel(model: string | undefined): boolean {
  return !!model && model.trim().toLowerCase().startsWith("grok");
}

/** Models the cursor runtime accepts: grok-* or Cursor's own `auto` router (never inferred; needs an explicit `runtime: cursor`). */
export function isCursorModel(model: string | undefined): boolean {
  return isGrokModel(model) || model?.trim().toLowerCase() === "auto";
}

/** Guess the runtime from a model name: Claude aliases/IDs -> claude-code, GPT/o-series/codex names -> codex. */
export function inferRuntime(model: string | undefined): Runtime | undefined {
  if (!model) return undefined;
  const m = model.trim().toLowerCase();
  if (/^(claude|anthropic|opus|sonnet|haiku|fable|best|default|opusplan)\b/.test(m) || m.includes("claude")) return "claude-code";
  if (/^(gpt|codex|o\d)/.test(m) || m.includes("codex")) return "codex";
  if (isGrokModel(m)) return "cursor";
  return undefined;
}

/** How much of the web an agent may use: nothing, search only, or search plus fetching pages. Unset leaves each runtime's own default alone. */
export const WEB_LEVELS = ["none", "search", "fetch"] as const;
export type WebLevel = (typeof WEB_LEVELS)[number];

/** Why a wake failed, as far as the CLI's output reveals; decides whether to retry, fall back, or stop. */
export const ERROR_KINDS = ["rate_limit", "quota", "timeout", "network", "crash", "auth", "config", "unknown"] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

/** One link of a fallback chain after resolution: runtime and model are filled in (model "" = the runtime's own default). */
export interface FallbackEntry {
  runtime: Runtime;
  model: string;
  effort?: Effort;
}

const Memory = z
  .object({
    global: z.string().optional(),
    project: z.string().optional(),
  })
  .strict();

/** A fallback entry as written in a file: `runtime` may be omitted (inferred from `model`, else the agent's). */
export const FallbackEntryPartial = z
  .object({
    runtime: z.enum(RUNTIMES).optional(),
    model: z.string().optional(),
    effort: z.enum(EFFORTS).optional(),
  })
  .strict();
export type FallbackEntryPartialT = z.infer<typeof FallbackEntryPartial>;

const DOMAIN_RE = /^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Per-agent sandbox allowances (spec 25); every key is optional and absent = none. */
export const SandboxPartial = z
  .object({
    write: z.array(z.string().trim().min(1)).optional(),
    network: z
      .array(z.string().trim().toLowerCase().regex(DOMAIN_RE, "expected a host name like registry.npmjs.org or *.example.com (no scheme, port, path or IP)"))
      .optional(),
    local_binding: z.boolean().optional(),
    unix_sockets: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();
export type SandboxPartialT = z.infer<typeof SandboxPartial>;

/** Per-agent ship tool (search/replace + verify + rollback). `true` = on with defaults; object may set verify. */
export const ShipPartial = z.union([
  z.boolean(),
  z
    .object({
      verify: z.string().min(1).optional(),
      timeout_sec: z.number().int().min(1).max(7200).optional(),
    })
    .strict(),
]);
export type ShipPartialT = z.infer<typeof ShipPartial>;

export const AgentPartial = z
  .object({
    runtime: z.enum(RUNTIMES).optional(),
    model: z.string().optional(),
    effort: z.enum(EFFORTS).optional(),
    agent_md: z.string().optional(),
    memory: Memory.optional(),
    resume: z.boolean().optional(),
    /** Continue the agent's session when new mail arrives. `resume` covers retries and redos of one mail only. */
    resume_across_mail: z.boolean().optional(),
    can_message: z.union([z.literal("all"), z.array(z.string())]).optional(),
    can_edit_agent_md: z.boolean().optional(),
    can_ask_user: z.boolean().optional(),
    allow_web: z.enum(WEB_LEVELS).optional(),
    /** Exact MCP tool names (`mcp__<server>__<tool>`) the agent may call without a prompt (Claude Code only). No wildcards, so write tools stay out unless named. */
    allow_mcp: z.array(z.string().regex(/^mcp__[\w.-]+__[\w.-]+$/, "must be an exact MCP tool name like mcp__<server>__<tool> (no wildcards)")).optional(),
    fallback: z.array(FallbackEntryPartial).optional(),
    sandbox: SandboxPartial.optional(),
    /** Opt-in: wake writes a ship session and documents the `agent-lyceum ship` CLI (Claude Code and Codex). */
    ship: ShipPartial.optional(),
    /** Removed setting: still accepted (any value) so old files load; ignored, with a warning from `validate`. */
    owns: z.unknown().optional(),
  })
  .strict();
export type AgentPartialT = z.infer<typeof AgentPartial>;

/** Opt-in memory keyword retrieval (#212). Defaults for omitted `top_k`/`weights` match `MEMORY_RETRIEVAL_DEFAULTS`. */
export const MemoryRetrievalPartial = z
  .object({
    enabled: z.boolean(),
    top_k: z.number().int().min(1).max(50).optional(),
    weights: z
      .object({
        title: z.number().int().min(0).max(100).optional(),
        tag: z.number().int().min(0).max(100).optional(),
        path: z.number().int().min(0).max(100).optional(),
        content: z.number().int().min(0).max(100).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const title = v.weights?.title ?? 3;
    const tag = v.weights?.tag ?? 3;
    const pathW = v.weights?.path ?? 3;
    const content = v.weights?.content ?? 1;
    if (title <= 0 && tag <= 0 && pathW <= 0 && content <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["weights"],
        message: "at least one of title/tag/path/content must be > 0 after defaults (3/3/3/1)",
      });
    }
  });
export type MemoryRetrievalConfig = z.infer<typeof MemoryRetrievalPartial>;

export const DispatcherPartial = z
  .object({
    max_rounds: z.number().int().min(0).optional(),
    max_parallel: z.unknown().optional(),
    max_concurrent_runs: z.unknown().optional(),
    /** Zero disables the timer. Omission selects the default for each purpose. */
    wake_timeout_sec: z.number().int().min(0).optional(),
    retry: z.number().int().min(0).optional(),
    strict: z.boolean().optional(),
    workspace_mode: z.unknown().optional(),
    log_max_bytes: z.number().int().min(0).optional(),
    fallback: z.array(FallbackEntryPartial).optional(),
    quota_resume: z.object({ enabled: z.boolean() }).strict().optional(),
    fallback_cooldown_sec: z.number().int().min(0).optional(),
    /** Most instances of one role at a time (spec 23); 1 turns parallel tasks off. Unset = `DEFAULT_MAX_INSTANCES`. */
    max_instances: z.number().int().min(1).max(8).optional(),
    /** Most non-lead agents woken in one worktree round. Unset = `DEFAULT_MAX_AWAKE`. */
    max_awake: z.number().int().min(1).max(16).optional(),
    /**
     * Cap on optional context UTF-8 bytes per wake (#211). `null` or unset = legacy (include every optional item).
     * Does not remove required context. Not in `DISPATCHER_DEFAULTS` (doctor lists it only when written).
     */
    session_budget: z.object({
      prepare_percent: z.number().int().min(1).max(100).optional(),
      rotate_percent: z.number().int().min(1).max(100).optional(),
      output_reserve: z.number().int().positive().optional(),
    }).strict().optional(),
    max_optional_bytes: z.number().int().min(0).nullable().optional(),
    /**
     * Opt-in memory keyword retrieval (#212). Unset = off. Not in `DISPATCHER_DEFAULTS`
     * (doctor lists it only when written). `enabled: false` equals omitting the key at resolve time.
     */
    memory_retrieval: MemoryRetrievalPartial.optional(),
    /**
     * Opt-in environment Context Resolver providers (#213). Unset/empty = legacy (no resolution).
     * Unknown names fail to load. Not in `DISPATCHER_DEFAULTS` (doctor lists it only when written).
     */
    context_providers: z
      .array(z.enum(CONTEXT_PROVIDERS))
      .superRefine((arr, ctx) => {
        const seen = new Set<string>();
        arr.forEach((name, i) => {
          if (seen.has(name)) {
            ctx.addIssue({
              code: "custom",
              path: [i],
              message: `"${name}" is used twice; names must be unique`,
            });
          }
          seen.add(name);
        });
      })
      .optional(),
  })
  .strict();

/** Settings that no longer exist; files that still carry them load, and `validate` warns. */
export const REMOVED_DISPATCHER_KEYS = ["max_parallel", "max_concurrent_runs", "workspace_mode"] as const;
export const REMOVED_AGENT_KEYS = ["owns"] as const;

/** One runtime's model ladder, lowest first; `[]` = no ladder for that runtime (overrides team.yaml). */
export const ModelTiersPartial = z
  .object({
    "claude-code": z.array(z.string().trim().min(1)).optional(),
    codex: z.array(z.string().trim().min(1)).optional(),
    cursor: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();

/** The model maintenance wakes (`tidy`, proposals review, from-pr) run on, whatever the agent's own model is. Unset fields = the runtime's own default. */
export const TidyPartial = z
  .object({
    runtime: z.enum(RUNTIMES).optional(),
    model: z.string().trim().min(1).optional(),
    effort: z.enum(EFFORTS).optional(),
  })
  .strict();
export type TidySettings = z.infer<typeof TidyPartial>;

export const TIERS = ["low", "mid", "high"] as const;
export type Tier = (typeof TIERS)[number];

export const TRUSTED = "i-trust-this-host-and-providers-without-read-isolation";
export const GlobalConfig = z
  .object({
    runtime_access: z.enum([TRUSTED, "require-read-isolation"]).optional(),
    model_tiers: ModelTiersPartial.optional(),
    tidy: TidyPartial.optional(),
    agents: z.record(z.string(), AgentPartial).default({}),
  })
  .strict();

/** Spec 27: commands the dispatcher runs before it accepts a lead's `completed` done. Only the user writes them (project.yaml). */
export const VerifyCommandPartial = z
  .object({
    name: z.string().regex(/^[a-z0-9-]+$/, "must be lowercase letters, digits and '-'"),
    run: z.string().min(1),
    timeout_sec: z.number().int().min(0).max(7200).optional(),
  })
  .strict();

export const VerifyPartial = z
  .object({
    max_rejections: z.number().int().min(0).max(5).optional(),
    /** When true, a completed done notes checks named in the task that are not already a verify command. It does not change the outcome. */
    bind_task: z.boolean().optional(),
    /** When false, a completed done does not need a cross-runtime `verdict: pass`. Default true. */
    cross_runtime: z.boolean().optional(),
    commands: z.array(VerifyCommandPartial).default([]),
  })
  .strict()
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.commands.forEach((c, i) => {
      if (seen.has(c.name)) ctx.addIssue({ code: "custom", path: ["commands", i, "name"], message: `"${c.name}" is used twice; names must be unique` });
      seen.add(c.name);
    });
  });

export interface VerifySettings {
  approval?: import("./local-verification.js").LocalApproval;
  max_rejections: number;
  /** Compare the task's Verification section to `commands`. Default false. A mismatch is a note; it does not change the outcome. */
  bind_task: boolean;
  /** A completed done needs a cross-runtime pass when this is true. Default true. */
  cross_runtime: boolean;
  /** An explicit cross_runtime: true on a project that defaults to Solo requires independent review. */
  require_solo_review?: true;
  commands: { name: string; run: string; timeout_sec: number; approvalDigest?: string }[];
}
export const VERIFY_DEFAULTS = { max_rejections: 2, timeout_sec: 0 } as const;

const domainName = z.string().regex(NAME_RE);
const domains = z.array(z.object({
  name: domainName,
  reviewers: z.array(domainName).default([]),
}).strict()).max(32).refine(rows => new Set(rows.map(r => r.name)).size === rows.length, "Duplicate domain");

export const ProjectConfig = z
  .object({
    dir: z.string(),
    screenshots: z.boolean().optional(),
    domains: domains.optional(),
    team: z.object({ lead: z.string() }).strict(),
    model_tiers: ModelTiersPartial.optional(),
    tidy: TidyPartial.optional(),
    verify: VerifyPartial.optional(),
    dispatcher: DispatcherPartial.default({}),
    agents: z.record(z.string(), AgentPartial).default({}),
    /** Settings `review submit` resolves a reviewer with, without making it a member of the team (#281). Looked up before `agents`. */
    reviewers: z.record(z.string(), AgentPartial).optional(),
    /** Solo pipeline (docs/superpowers/specs/2026-12-17-solo-pipeline-design.md). Off unless `enabled: true`. */
    solo: z
      .object({
        default_agent: z.string().trim().min(1).optional(),
        pipeline: z
          .object({
            enabled: z.boolean().default(false),
            common_agent: z.object({
              runtime: z.enum(RUNTIMES).optional(),
              model: z.string().trim().min(1).optional(),
              effort: z.enum(EFFORTS).optional(),
            }).strict().optional(),
            max_review_rounds: z.number().int().min(1).max(2).default(2),
            /** The agent that reviews a finished solo run: a name `review submit --reviewer` accepts (a project `reviewers` entry, a project agent or a global-library agent). Required when `enabled`. */
            reviewer: z.string().min(1).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export interface DispatcherSettings {
  max_rounds: number;
  /** Shared override, defaulting to the call/classification/tidy limit. Zero disables the timer. */
  wake_timeout_sec: number;
  retry: number;
  strict: boolean;
  /** log.jsonl is rotated to log.1.jsonl past this size; 0 = never. */
  log_max_bytes: number;
  quota_resume?: { enabled: boolean };
  /** How long a primary that hit rate_limit/quota is skipped within a run, unless the CLI says when to come back. */
  fallback_cooldown_sec: number;
  /** Most instances of one role at a time. Not in `DISPATCHER_DEFAULTS`, so `doctor --resolved` lists it only when written; the default lives in `instances.ts`. */
  max_instances?: number;
  /** Most non-lead agents woken in one worktree round. Not in `DISPATCHER_DEFAULTS`; the default lives in `wake-cap.ts`. */
  max_awake?: number;
  /**
   * Optional-context budget in UTF-8 bytes (#211). Unset = legacy. Explicit `null` also means legacy.
   * Not in `DISPATCHER_DEFAULTS`, so `doctor --resolved` lists it only when written.
   */
  session_budget?: import("./session-budget.js").SessionBudgetPolicy;
  max_optional_bytes?: number | null;
  /**
   * Opt-in memory keyword retrieval (#212). Unset = off. Not in `DISPATCHER_DEFAULTS`.
   * Resolve with `resolveMemoryRetrievalSettings` (`null` when absent or `enabled: false`).
   */
  memory_retrieval?: MemoryRetrievalConfig;
  /**
   * Opt-in Context Resolver providers (#213). Unset/empty = legacy. Not in `DISPATCHER_DEFAULTS`.
   */
  context_providers?: ContextProviderName[];
}

export const RUN_WAKE_TIMEOUT_SEC = 1800;

export const DISPATCHER_DEFAULTS: DispatcherSettings = {
  max_rounds: 0,
  wake_timeout_sec: 600,
  retry: 2,
  strict: false,
  log_max_bytes: 8 * 1024 * 1024,
  fallback_cooldown_sec: 300,
};

/** How a run turned out, independent of why it stopped (`EndReason`). Only "completed" means success. */
export const RUN_OUTCOMES = ["completed", "partial", "blocked", "failed", "waiting", "cancelled"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

export function exitCodeForOutcome(outcome: RunOutcome): 0 | 1 | 2 | 3 | 130 {
  switch (outcome) {
    case "completed":
      return 0;
    case "failed":
      return 1;
    case "waiting":
      return 3;
    case "cancelled":
      return 130;
    default:
      return 2;
  }
}
