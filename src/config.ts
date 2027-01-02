import { isDeepStrictEqual } from "node:util";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { priorCommands, rebuildApproval } from "./local-verification.js";
import type { RunState } from "./run-store.js";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { packageRootFrom } from "./package-layout.js";
import { z } from "zod";
import {
  canonicalPath,
  configRoot,
  escapesParent,
  expandHome,
  configPath,
  homePaths,
  projectPaths,
  type ProjectPaths,
} from "./paths.js";
import type { AgentWorkspace } from "./worktree.js";
import { availableTiers } from "./tiers.js";
import {
  TRUSTED,
  DISPATCHER_DEFAULTS,
  RUN_WAKE_TIMEOUT_SEC,
  GlobalConfig,
  REMOVED_AGENT_KEYS,
  REMOVED_DISPATCHER_KEYS,
  ProjectConfig,
  VERIFY_DEFAULTS,
  type VerifySettings,
  type AgentPartialT,
  type DispatcherSettings,
  type Effort,
  type FallbackEntry,
  type FallbackEntryPartialT,
  type SandboxPartialT,
  inferRuntime,
  RUNTIMES,
  type Runtime,
  type TidySettings,
  type WebLevel,
} from "./schema.js";
import { MEMORY_RETRIEVAL_DEFAULTS, type MemoryRetrievalSettings } from "./memory-retrieval.js";

export class ConfigError extends Error {}

export type Source = "global" | "project" | "default" | "model";

export interface SandboxAllowances {
  write: string[];
  network: string[];
  localBinding: boolean;
  unixSockets: string[];
}

export interface ResolvedAgent {
  name: string;
  runtime?: Runtime; // undefined => validate() reports an error
  model?: string;
  effort?: Effort;
  agentMd: string;
  memory: { global?: string; project?: string; task?: string };
  /** A retry or redo of the same mail may reload that mail's session. */
  resume: boolean;
  /** New mail continues the agent's session (#376). Lead and implementation work on Claude Code or Codex only. */
  resumeAcrossMail: boolean;
  canMessage: "all" | string[];
  canEditAgentMd: boolean;
  /** May send `type: ask` mail to the user (the run then waits for the answer). */
  canAskUser: boolean;
  /** Web access for this agent; undefined = not configured, so the runtime keeps its own default. */
  allowWeb?: WebLevel;
  /** Exact MCP tool names added to the Claude Code allow list (agents run in dontAsk mode, so an unlisted MCP tool is denied). Unset = none. */
  allowMcp?: string[];
  /** Spec 25 allowances; unset when none is requested (the only switch that keeps output identical). Paths are absolute, `~` expanded, not yet canonical. */
  sandbox?: SandboxAllowances;
  /** Ordered failover chain (runtime and model filled in); empty = no fallback. */
  fallback: FallbackEntry[];
  /** True when the chain came from `dispatcher.fallback` rather than the agent's own setting. */
  fallbackShared: boolean;
  /** Entries of the chain that could not be resolved (left out of `fallback`); `validate` reports them. */
  fallbackInvalid: { index: number; reason: "empty" | "no-runtime" }[];
  /** Where each field's value came from (for `validate` output). */
  sources: Record<string, Source>;
  /** Spec 24: the tiers this agent can run on (its runtime's ladder up to and including `model`); unset when nothing is below `model`. */
  tiers?: string[];
  /** Set when the run bound this agent as an instance of a role that has several (spec 23): which role, and the instance number. */
  instance?: { role: string; k: number };
  /** Original role runtime for sandbox comparisons on configurable slots. */
  sandboxBaselineRuntime?: Runtime;
  /** Instances 2 and up: the role's global/project memory, which only instance 1 may write. */
  sharedMemory?: { global?: string; project?: string };
  /** Opt-in ship CLI on Claude Code and Codex wakes; absent = off. */
  ship?: { verify?: string; timeoutSec?: number };
}

export interface ResolvedProject {
  crossRuntimeSetting?: boolean;
  home: string;
  name: string;
  /** The repo agents work in. */
  dir: string;
  lead: string;
  dispatcher: DispatcherSettings;
  /** Run wakes and independent reviews share a longer default only when the YAML key is absent. */
  runWakeTimeoutSec: number;
  agents: Record<string, ResolvedAgent>;
  /** Spec 24: non-empty model ladders per runtime, lowest first (project.yaml replaces team.yaml's per runtime). */
  modelTiers: Partial<Record<Runtime, string[]>>;
  /** Spec 27: dispatcher-run verification commands from project.yaml; absent = off. Read once when the project is loaded. */
  verify?: VerifySettings;
  screenshots?: boolean;
  defaultSoloAgent?: string;
  domains?: ReturnType<typeof loadProjectRaw>["domains"];
  /** Solo pipeline switch (`solo.pipeline` in project.yaml). */
  pipeline: { enabled: boolean; maxReviewRounds: number; reviewer?: string; commonAgent?: { runtime?: Runtime; model?: string; effort?: Effort } };
  /** Runtime/model/effort for maintenance wakes (project.yaml over team.yaml, per field); absent = each agent's runtime default. */
  tidy?: TidySettings;
  /** Which file each ladder in `modelTiers` came from. */
  modelTiersFrom: Partial<Record<Runtime, "global" | "project">>;
  paths: ProjectPaths;
  /** Removed settings still present in config files (ignored); `validate` warns once per file. */
  ignoredSettings?: { file: string; keys: string[] }[];
  /** Set once the project is bound to one run (see `bindRunProject`): which run, and where its mail lives. */
  run?: { id: string; dir: string; layout: "run" | "legacy"; /** Set by the run when same-role instances are possible: the lead's prompt then explains `parallel: true`. */ instances?: { max: number } };
  /** Agents working in their own git worktree instead of `dir` (set by the dispatcher for the wake-ups in progress). */
  workspaces?: Record<string, AgentWorkspace>;
  /** Set for a single agent working alone: "run" = inside a run of this project (`run --agent`), "call" = outside any project (`call`). */
  solo?: "run" | "call";
  /**
   * Set only for `call -p <project>` (spec 30): the real project a `call` may propose to. A `call` project is a temporary
   * one whose `paths.root` is the call's own directory, so the proposals and records of the real project are named here.
   */
  proposalsRef?: { projectRoot: string; recordsRoot: string; proposalsRoot: string; /** the project's repository (`project.yaml` `dir`) */ dir: string; /** the file-name prefix of this call's proposals */ shortId: string };
}

function readYaml<T extends z.ZodTypeAny>(file: string, schema: T, label: string): z.infer<T> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new ConfigError(`${label} not found: ${file}`);
  }
  let raw: unknown;
  try {
    raw = YAML.parse(text) ?? {};
  } catch (e) {
    throw new ConfigError(`${label} is not valid YAML (${file}): ${(e as Error).message}`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new ConfigError(`${label} is invalid (${file}):\n${msg}`);
  }
  return parsed.data;
}

const privateLibrary = new AsyncLocalStorage<{home: string; settings: z.infer<typeof GlobalConfig>}>();
export function withPrivateLibrary<T>(home: string, settings: unknown, run: () => T): T {
  return privateLibrary.run({ home, settings: GlobalConfig.parse(settings) }, run);
}

type RunModels = Record<string, Pick<AgentPartialT, "model" | "runtime" | "effort">>;
const runModels = new AsyncLocalStorage<{ home: string; project: string; agents: RunModels }>();
export function withRunModels<T>(home: string, project: string, agents: RunModels, run: () => T): T {
  return runModels.run({ home, project, agents }, run);
}

export function loadGlobal(home: string, project?: string) {
  const library = privateLibrary.getStore();
  if (library?.home === home) return library.settings;
  const file = homePaths(home).globalConfig;
  const preferences = fs.existsSync(file) ? readYaml(file, GlobalConfig, "Preferences") : GlobalConfig.parse({});
  const pins = runModels.getStore();
  if (pins?.home === home && pins.project === project) {
    if (fs.lstatSync(configRoot(), { throwIfNoEntry: false })) throw new ConfigError("Config changed during recovery");
    preferences.agents = pins.agents;
  }
  const access = path.join(home, "access.json");
  const receipt = fs.existsSync(access)
    ? z.object({ version: z.literal(1), runtime_access: z.literal(TRUSTED) }).strict().parse(JSON.parse(fs.readFileSync(access, "utf8")))
    : undefined;
  return { ...preferences, runtime_access: preferences.runtime_access ?? receipt?.runtime_access };
}

export function loadProjectRaw(home: string, name: string) {
  return loadProjectSettings(home, name).raw;
}

const ApprovalModels = z.object({
  developer: z.string(), coordinator: z.string(), inspector: z.string(), reviewer: z.string(),
}).partial().strict();
export type ApprovalModels = z.infer<typeof ApprovalModels>;
const modelRoles = ApprovalModels.keyof().options;

function projectModels(settings: Pick<z.infer<typeof ProjectConfig>, "agents" | "reviewers">) {
  const models: ApprovalModels = {};
  for (const role of modelRoles) {
    const model = (role === "reviewer" ? settings.reviewers : settings.agents)?.[role]?.model;
    if (model !== undefined) models[role] = model;
  }
  return models;
}

// Before registration there is no preset to merge. Read only project role settings.
export function initialApprovalModels(home: string, name: string) {
  const file = projectPaths(home, name).config;
  return fs.existsSync(file)
    ? projectModels(readYaml(file, ProjectConfig.pick({ agents: true, reviewers: true }).strip(), "Project settings"))
    : {};
}

export function readRegistration(home: string, name: string) {
  const registration = path.join(projectPaths(home, name).root, "registration.json");
  if (!fs.existsSync(registration)) throw new ConfigError(`Project "${name}" config not found: missing v1 registration`);
  const data = readRegularFileCappedNoFollow(registration, 1024 * 1024, { singleLink: true });
  if (!data.ok || data.truncated) throw new ConfigError("Unreadable project registration");
  const engine = z.enum(["codex", "claude-code"]);
  const registrationFields = {
    dir: z.string().min(1), developer: engine, reviewer: engine.nullable(),
    commands: z.array(z.object({ name: z.string(), run: z.string() }).strict()),
  };
  return z.discriminatedUnion("version", [
    z.object({ version: z.literal(1), ...registrationFields }).strict(),
    z.object({ version: z.literal(2), ...registrationFields, models: ApprovalModels.optional(), reuse: z.object({
      sourceCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
      reason: z.literal("unchanged_commands_hooks_npmrc"),
      node: z.string(), npm: z.string(), dependencies: z.enum(["available", "missing", "unknown"]),
    }).strict().optional(), approval: z.object({
      project: z.literal(name), dir: z.string(), commit: z.string(), tree: z.string(),
      commonDir: z.string(), digest: z.string().regex(/^[0-9a-f]{64}$/),
    }).strict() }).strict(),
  ]).parse(JSON.parse(data.buf.toString("utf8")));
}

type ApprovalCommands = { name: string; run: string }[];

export function registrationForUpdate(home: string, name: string, commands?: ApprovalCommands) {
  return loadProjectSettings(home, name, { commands }).record;
}

export function settingsForReapproval(home: string, name: string, commands: ApprovalCommands) {
  const { record, raw } = loadProjectSettings(home, name, { commands, allowModelChanges: true });
  return { models: projectModels(raw), previousModels: record.version === 2 ? record.models ?? {} : {} };
}

function changedField(field: string, actual: unknown, expected: unknown): string {
  if (actual && expected && typeof actual === "object" && typeof expected === "object") {
    for (const key of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
      const value = Reflect.get(actual, key), base = Reflect.get(expected, key);
      if (!isDeepStrictEqual(value, base)) return changedField(field + "." + key, value, base);
    }
  }
  return field;
}

function loadProjectSettings(home: string, name: string, updating?: { commands?: ApprovalCommands; allowModelChanges?: boolean }) {
  const file = projectPaths(home, name).config;
  const record = readRegistration(home, name);
  const personaSources = new Map<string, SourceInfo>();
  const role = (runtime: string, id: string) => {
    const packaged = path.join(packageRootFrom(import.meta.url), "defaults", id, "AGENT.md");
    const persona = [path.join(path.dirname(file), "agents", id, "AGENT.md"), path.join(configRoot(), "agents", id, "AGENT.md")].find(f => fs.existsSync(f));
    personaSources.set(id, persona ? { file: persona, key: `agents.${id}.agent_md` } : { default: true });
    return { runtime, agent_md: persona ?? packaged, can_edit_agent_md: false };
  };
  const reviewer = record.reviewer;
  const overrides = fs.existsSync(file) ? readYaml(file, z.record(z.string(), z.unknown()), "Project settings") : {};
  const preset = {
    dir: record.dir, team: { lead: "coordinator" }, dispatcher: { max_instances: 4 },
    agents: {
      developer: { ...role(record.developer, "developer"), resume: true, can_message: ["coordinator"] },
      coordinator: { ...role(record.developer, "coordinator"), resume: true, can_message: "all" },
      ...(reviewer ? { inspector: { ...role(reviewer, "inspector"), can_message: ["coordinator"] } } : {}),
    },
    solo: { default_agent: "developer", pipeline: reviewer ? { enabled: true, reviewer: "reviewer" } : { enabled: false } },
    reviewers: reviewer ? { reviewer: role(reviewer, "reviewer") } : undefined,
    verify: record.commands.length ? { commands: record.commands } : undefined,
  };
  const parsed = ProjectConfig.safeParse({
    ...preset,
    ...(overrides.agents ? { solo: {}, reviewers: {} } : {}),
    ...overrides, dir: record.dir,
  });
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => i.path.join(".") + ": " + i.message);
    throw new ConfigError("Invalid project " + file + "\n" + issues.join("\n"));
  }
  const verifyOverride = overrides.verify !== undefined;
  if (updating) {
    const base = ProjectConfig.parse(preset);
    const actual = parsed.data;
    // Extend only existing preset roles. Missing models still use the preset.
    const models = projectModels(actual);
    for (const role of modelRoles) {
      const model = models[role];
      if (model === undefined) continue;
      const expected = (role === "reviewer" ? base.reviewers : base.agents)?.[role];
      if (expected && (updating.allowModelChanges || (record.version === 2 && record.models?.[role] === model))) {
        expected.model = model;
      }
    }
    const changed = (field: string) => { throw new ConfigError("project.yaml changes managed approval field " + field); };
    for (const key of ["agents", "reviewers", "team", "solo", "verify", "model_tiers"] as const) {
      if (!isDeepStrictEqual(actual[key], base[key])) changed(changedField(key, actual[key], base[key]));
    }
    if (verifyOverride && updating.commands && !isDeepStrictEqual(record.commands,
      updating.commands.map(({ name, run }) => ({ name, run })))) changed("verify.commands");
    if (actual.dispatcher.fallback?.length) changed("dispatcher.fallback");
    if (actual.dispatcher.strict) changed("dispatcher.strict");
    if (actual.screenshots) changed("screenshots");
  }
  // An explicit agents block replaces the entire preset.
  const approval = record.version === 2 ? record.approval : undefined;
  if (approval && (approval.dir !== record.dir || !record.commands.length ||
      (verifyOverride && !isDeepStrictEqual(parsed.data.verify, ProjectConfig.parse(preset).verify)))) {
    throw new ConfigError("Cannot replace approved local verification (project.yaml verify). Reconfirm the project and scripts.");
  }
  return { record, raw: { ...parsed.data, ...(approval ? { approval } : {}) }, personaSources: overrides.agents ? undefined : personaSources };
}

function resolveLayer(p: AgentPartialT | undefined, base: string): AgentPartialT {
  if (!p) return {};
  const out: AgentPartialT = { ...p };
  if (p.agent_md) out.agent_md = configPath(p.agent_md, base);
  if (p.memory) {
    out.memory = {};
    if (p.memory.global) out.memory.global = configPath(p.memory.global, base);
    if (p.memory.project) out.memory.project = configPath(p.memory.project, base);
  }
  return out;
}

/** A replacement is valid consent for the project, never a source of commands for an older run. */
export function checkRegistration(project: ResolvedProject, requireCurrent = false) {
  const raw = loadProjectRaw(project.home, project.name);
  const live = raw.approval;
  const pin = project.verify?.approval;
  if (!pin || !live || live.dir !== project.dir || live.commonDir !== pin.commonDir ||
      (requireCurrent && live.digest !== pin.digest)) throw new ConfigError("Missing or changed local approval");
  // Callers have already checked the run pin against Git. Only a different
  // registration needs a second object lookup.
  const commands = isDeepStrictEqual(live, pin) ? project.verify?.commands : priorCommands(live, project.name, project.dir);
  if (!commands || !isDeepStrictEqual(commands.map(({ name, run }) => ({ name, run })),
    raw.verify?.commands.map(({ name, run }) => ({ name, run })))) throw new ConfigError("Invalid registered approval");
}

function approvedCommands(digest: string, commands: { name: string; run: string }[]) {
  // Preserve field order: existing verification records hash the serialized commands.
  return commands.map(({ name, run }) => ({ approvalDigest: digest, name, run, timeout_sec: VERIFY_DEFAULTS.timeout_sec }));
}

export function projectForRun(project: ResolvedProject, state: RunState): ResolvedProject {
  const { verify } = project;
  if (!state.local_approval && !verify?.approval) return project;
  if (!state.local_approval || !verify?.approval) throw new ConfigError("Missing run or project verification approval");
  if (state.project !== project.name || !state.lead_workspace || state.workspace_mode !== "worktree" ||
      !state.base_sha || state.base_ref !== state.base_sha || state.origin_url || state.task_branch) {
    throw new ConfigError("Run does not match the approved local base");
  }
  const receipt = rebuildApproval(project.name, project.dir, state.base_sha, state.local_approval);
  if (!receipt || receipt.approval.commonDir !== verify.approval.commonDir) throw new ConfigError("Cannot reconstruct run approval from its base");
  const bound = { ...project, verify: { ...verify, approval: receipt.approval, commands: approvedCommands(state.local_approval, receipt.commands) } };
  checkRegistration(bound);
  return bound;
}

export function resolveProject(home: string, name: string): ResolvedProject {
  return resolveProjectFrom(home, name, loadGlobal(home, name), loadProjectRaw(home, name));
}

/**
 * Map `dispatcher.memory_retrieval` onto retrieval settings (#212).
 * Absent key or `enabled: false` → `null` (off). Does not change retrieval logic.
 */
export function resolveMemoryRetrievalSettings(project: ResolvedProject): MemoryRetrievalSettings | null {
  const raw = project.dispatcher.memory_retrieval;
  if (raw?.enabled !== true) return null;
  return {
    topK: raw.top_k ?? MEMORY_RETRIEVAL_DEFAULTS.topK,
    weights: {
      title: raw.weights?.title ?? MEMORY_RETRIEVAL_DEFAULTS.weights.title,
      tag: raw.weights?.tag ?? MEMORY_RETRIEVAL_DEFAULTS.weights.tag,
      path: raw.weights?.path ?? MEMORY_RETRIEVAL_DEFAULTS.weights.path,
      content: raw.weights?.content ?? MEMORY_RETRIEVAL_DEFAULTS.weights.content,
    },
  };
}

/** The merge `resolveProject` does, from configs already read: `call` uses it with a made-up project that lists one global agent. */
export function resolveProjectFrom(home: string, name: string, g: ReturnType<typeof loadGlobal>, p: ReturnType<typeof loadProjectRaw>): ResolvedProject {
  const paths = projectPaths(home, name);
  const hp = homePaths(home);
  const lead = p.team.lead;
  const { max_parallel: _mp, max_concurrent_runs: _mc, workspace_mode: _wm, fallback: dispatcherFallback, ...liveDispatcher } = p.dispatcher;
  const dispatcher: DispatcherSettings = { ...DISPATCHER_DEFAULTS, ...stripUndef(liveDispatcher) };

  const modelTiers: Partial<Record<Runtime, string[]>> = {};
  const modelTiersFrom: Partial<Record<Runtime, "global" | "project">> = {};
  for (const rt of RUNTIMES) {
    const fromProject = p.model_tiers?.[rt] !== undefined;
    const ladder = fromProject ? p.model_tiers?.[rt] : g.model_tiers?.[rt];
    if (ladder?.length) {
      modelTiers[rt] = [...ladder];
      modelTiersFrom[rt] = fromProject ? "project" : "global";
    }
  }

  const requireSoloReview = p.verify?.cross_runtime === true && (Object.keys(p.agents).length === 1 || p.solo?.default_agent !== undefined);
  const verify: VerifySettings | undefined =
    p.verify && (p.verify.commands.length > 0 || p.verify.bind_task === true || p.verify.cross_runtime === false || requireSoloReview)
      ? {
          max_rejections: p.verify.max_rejections ?? VERIFY_DEFAULTS.max_rejections,
          bind_task: p.verify.bind_task === true,
          cross_runtime: p.verify.cross_runtime !== false,
          ...(requireSoloReview ? { require_solo_review: true } : {}),
          ...(p.approval ? { approval: p.approval } : {}),
          commands: p.approval ? approvedCommands(p.approval.digest, p.verify.commands) :
            p.verify.commands.map((c) => ({ name: c.name, run: c.run, timeout_sec: c.timeout_sec ?? VERIFY_DEFAULTS.timeout_sec })),
        }
      : undefined;

  const agents: Record<string, ResolvedAgent> = {};
  for (const agentName of Object.keys(p.agents)) {
    const gl = resolveLayer(g.agents[agentName], path.dirname(hp.globalConfig));
    const pl = resolveLayer(p.agents[agentName], path.dirname(paths.config));
    const sources: Record<string, Source> = {};

    const pick = <K extends keyof AgentPartialT>(key: K): AgentPartialT[K] | undefined => {
      if (pl[key] !== undefined) {
        sources[key] = "project";
        return pl[key];
      }
      if (gl[key] !== undefined) {
        sources[key] = "global";
        return gl[key];
      }
      return undefined;
    };

    const projectAgentMd = path.join(paths.agentsDir, agentName, "AGENT.md");
    let agentMd = pick("agent_md");
    if (agentMd === undefined) {
      if (fs.existsSync(projectAgentMd)) {
        agentMd = projectAgentMd;
        sources.agent_md = "project";
      } else {
        agentMd = path.join(hp.globalAgentsDir, agentName, "AGENT.md");
        sources.agent_md = "default";
      }
    }

    const memory = {
      project: path.join(paths.root, "memory", agentName),
      global: path.join(home, "memory", agentName),
    };
    sources["memory.project"] = "default";
    sources["memory.global"] = "default";

    const model = pick("model");
    // Precedence: project runtime > project model > global runtime > global model.
    // A project-level model must win over an inherited global runtime, or `model: gpt-5` would run on claude.
    let runtime = pl.runtime;
    if (runtime !== undefined) sources.runtime = "project";
    else {
      const candidates = [
        [inferRuntime(pl.model), "model"],
        [gl.runtime, "global"],
        [inferRuntime(gl.model), "model"],
      ] as const;
      for (const [r, from] of candidates) {
        if (!r) continue;
        runtime = r;
        sources.runtime = from;
        break;
      }
    }

    // Precedence: the agent's own chain (project > global), then dispatcher.fallback, then none. `[]` is a real value: no fallback.
    let rawFallback = pick("fallback");
    let fallbackShared = false;
    if (rawFallback === undefined) {
      fallbackShared = dispatcherFallback !== undefined;
      if (dispatcherFallback !== undefined) {
        rawFallback = dispatcherFallback;
        sources.fallback = "project";
      } else {
        rawFallback = [];
        sources.fallback = "default";
      }
    }
    const { entries: fallback, invalid: fallbackInvalid } = resolveFallback(rawFallback, runtime);

    const tiers = runtime ? availableTiers(modelTiers[runtime], model) : undefined;

    const isLead = agentName === lead;
    const resume = pick("resume");
    const resumeAcrossMail = pick("resume_across_mail");
    const canMessage = pick("can_message");
    const canEdit = pick("can_edit_agent_md");
    const canAsk = pick("can_ask_user");
    const allowWeb = pick("allow_web");
    const allowMcp = pick("allow_mcp");
    const sandbox = resolveSandbox(agentName, pick("sandbox"));
    const shipRaw = pick("ship");
    const ship =
      shipRaw === true
        ? {}
        : shipRaw && typeof shipRaw === "object"
          ? {
              ...(shipRaw.verify ? { verify: shipRaw.verify } : {}),
              ...(shipRaw.timeout_sec !== undefined ? { timeoutSec: shipRaw.timeout_sec } : {}),
            }
          : undefined;
    if (!ship) delete sources.ship;
    if (!allowMcp?.length) delete sources.allow_mcp; // an empty list is "off": keep sources ⊆ values
    // `ship: false` is explicit off (same as unset for resolution): `pick` recorded a source but no
    // `ship` value is flattened, so drop it to keep "sources ⊆ values". Do not invent a `sources.ship`
    // default when unset: doctor --resolved fixtures and "sources ⊆ values" assume absent optional keys stay absent.
    for (const [k, v] of [
      ["resume", resume],
      ["can_message", canMessage],
      ["can_edit_agent_md", canEdit],
      ["can_ask_user", canAsk],
    ] as const) {
      if (v === undefined) sources[k] = "default";
    }

    agents[agentName] = {
      name: agentName,
      runtime,
      model,
      effort: pick("effort"),
      agentMd,
      memory,
      resume: resume ?? isLead,
      resumeAcrossMail: resumeAcrossMail ?? true,
      canMessage: canMessage ?? (isLead ? "all" : [lead]),
      canEditAgentMd: false,
      canAskUser: canAsk ?? isLead,
      allowWeb,
      ...(allowMcp?.length ? { allowMcp } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(ship ? { ship } : {}),
      fallback,
      fallbackShared,
      fallbackInvalid,
      sources,
      ...(tiers ? { tiers } : {}),
    };
  }

  return {
    home,
    name,
    dir: configPath(p.dir, paths.root),
    lead,
    dispatcher,
    runWakeTimeoutSec: liveDispatcher.wake_timeout_sec ?? RUN_WAKE_TIMEOUT_SEC,
    agents,
    modelTiers,
    modelTiersFrom,
    ...(g.tidy || p.tidy ? { tidy: { ...stripUndef(g.tidy ?? {}), ...stripUndef(p.tidy ?? {}) } } : {}),
    ...(verify ? { verify } : {}),
    ...(p.verify?.cross_runtime !== undefined ? { crossRuntimeSetting: p.verify.cross_runtime } : {}),
    ...(p.screenshots !== undefined ? { screenshots: p.screenshots } : {}),
    ...(p.domains ? { domains: p.domains } : {}),
    defaultSoloAgent: p.solo?.default_agent,
    pipeline: {
      enabled: p.solo?.pipeline?.enabled ?? false,
      maxReviewRounds: p.solo?.pipeline?.max_review_rounds ?? 2,
      ...(p.solo?.pipeline?.common_agent ? { commonAgent: p.solo.pipeline.common_agent } : {}),
      ...(p.solo?.pipeline?.reviewer ? { reviewer: p.solo.pipeline.reviewer } : {}),
    },
    paths,
    ignoredSettings: collectIgnored(hp.globalConfig, g, paths.config, p),
  };
}

/** Fill each entry's runtime: `inferRuntime(model)`, else the agent's own. Entries with nothing to go on are set aside, not guessed. */
function resolveFallback(raw: FallbackEntryPartialT[], agentRuntime: Runtime | undefined): { entries: FallbackEntry[]; invalid: ResolvedAgent["fallbackInvalid"] } {
  const entries: FallbackEntry[] = [];
  const invalid: ResolvedAgent["fallbackInvalid"] = [];
  for (const [index, e] of raw.entries()) {
    if (e.runtime === undefined && !e.model) {
      invalid.push({ index, reason: "empty" });
      continue;
    }
    const runtime = e.runtime ?? inferRuntime(e.model) ?? agentRuntime;
    if (!runtime) {
      invalid.push({ index, reason: "no-runtime" });
      continue;
    }
    entries.push({ runtime, model: e.model ?? "", ...(e.effort ? { effort: e.effort } : {}) });
  }
  return { entries, invalid };
}

/** The removed keys present in the global and project files, by full path, per file (empty files omitted). */
function collectIgnored(globalFile: string, g: ReturnType<typeof loadGlobal>, projectFile: string, p: ReturnType<typeof loadProjectRaw>): { file: string; keys: string[] }[] {
  const out: { file: string; keys: string[] }[] = [];
  const scan = (file: string, dispatcher: Record<string, unknown> | undefined, agents: Record<string, Record<string, unknown>>) => {
    const keys: string[] = [];
    for (const k of REMOVED_DISPATCHER_KEYS) if (dispatcher?.[k] !== undefined) keys.push(`dispatcher.${k}`);
    for (const [name, a] of Object.entries(agents)) for (const k of REMOVED_AGENT_KEYS) if (a[k] !== undefined) keys.push(`agents.${name}.${k}`);
    if (keys.length) out.push({ file, keys });
  };
  scan(globalFile, undefined, g.agents);
  scan(projectFile, p.dispatcher, p.agents);
  return out;
}

function stripUndef<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Registered projects: name -> repo dir (best effort; skips broken configs). */
export function listProjects(home: string): { name: string; dir: string }[] {
  const root = homePaths(home).projectsDir;
  if (!fs.existsSync(root)) return [];
  const out: { name: string; dir: string }[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const raw = loadProjectRaw(home, entry.name);
      out.push({ name: entry.name, dir: configPath(raw.dir, projectPaths(home, entry.name).root) });
    } catch {
      /* ignore broken project */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Pick the registered project whose dir is the longest prefix of `cwd`. */
export function findProjectForCwd(home: string, cwd: string): string | undefined {
  let best: { name: string; len: number } | undefined;
  for (const pr of listProjects(home)) {
    const rel = path.relative(canonicalPath(pr.dir), canonicalPath(cwd));
    if (!escapesParent(rel)) {
      if (!best || pr.dir.length > best.len) best = { name: pr.name, len: pr.dir.length };
    }
  }
  return best?.name;
}


/** Where one resolved value came from. */
export type SourceInfo =
  | { file: string; key: string }
  /** The runtime was not written down: it was recognised from this `model` setting. */
  | { inferred_from: { file: string; key: string } }
  | { default: true };

const AGENT_FIELDS = ["runtime", "model", "effort", "agent_md", "memory.global", "memory.project", "resume", "resume_across_mail", "can_message", "can_edit_agent_md", "can_ask_user", "allow_web", "allow_mcp", "fallback", "sandbox", "ship"] as const;

/** Claude pattern metacharacters and control characters: refused in sandbox paths instead of escaped (spec 25.4.1). */
const PATH_CHARS = /[*?[\]{}()!\\]/;
const PATH_META = { test: (p: string) => PATH_CHARS.test(p) || [...p].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) };

function sandboxPath(agent: string, key: "write" | "unix_sockets", i: number, raw: string): string {
  const at = `agents.${agent}.sandbox.${key}.${i}`;
  if (PATH_META.test(raw)) throw new ConfigError(`${at}: must not contain pattern characters (* ? [ ] { } ( ) !), backslashes or control characters (got ${JSON.stringify(raw)})`);
  if (/^\$|\$\{?[A-Za-z_]/.test(raw)) throw new ConfigError(`${at}: environment variables are not expanded; write the absolute path (got "${raw}")`);
  const expanded = expandHome(raw);
  if (!path.isAbsolute(expanded)) throw new ConfigError(`${at}: must be an absolute path or start with ~/ (got "${raw}")`);
  const resolved = path.resolve(expanded);
  const canon = canonicalPath(resolved);
  for (const p of [resolved, canon]) if (PATH_META.test(p)) throw new ConfigError(`${at}: resolved path contains pattern characters (${JSON.stringify(p)})`);
  return resolved;
}

/** Spec 25.4.2: validated, deduplicated allowances; undefined when nothing is requested. */
export function resolveSandbox(agent: string, s: SandboxPartialT | undefined): SandboxAllowances | undefined {
  if (!s) return undefined;
  const uniq = (xs: string[]) => [...new Set(xs)];
  const write = uniq((s.write ?? []).map((p, i) => sandboxPath(agent, "write", i, p)));
  const unixSockets = uniq((s.unix_sockets ?? []).map((p, i) => sandboxPath(agent, "unix_sockets", i, p)));
  const network = uniq(s.network ?? []);
  const localBinding = s.local_binding === true;
  if (!write.length && !unixSockets.length && !network.length && !localBinding) return undefined;
  return { write, network, localBinding, unixSockets };
}

/** The resolved project plus, for every setting, the file and key it was taken from (or "default"). */
export function resolveProjectWithSources(home: string, name: string): { project: ResolvedProject; sources: Record<string, SourceInfo> } {
  const global = loadGlobal(home, name);
  const { raw, personaSources } = loadProjectSettings(home, name);
  const project = resolveProjectFrom(home, name, global, raw);
  const globalFile = homePaths(home).globalConfig;
  const projectFile = project.paths.config;
  const sources: Record<string, SourceInfo> = {
    dir: { file: projectFile, key: "dir" },
    "team.lead": { file: projectFile, key: "team.lead" },
  };
  if (project.pipeline.reviewer) sources["solo.pipeline.reviewer"] = { default: true };
  for (const key of ["solo.default_agent", "solo.pipeline.enabled"]) sources[key] = { default: true };
  if (raw.screenshots !== undefined) sources.screenshots = { file: projectFile, key: "screenshots" };
  sources["verify.cross_runtime"] = raw.verify?.cross_runtime === undefined ? { default: true } : { file: projectFile, key: "verify.cross_runtime" };
  sources["solo.cross_runtime_required"] = sources["verify.cross_runtime"]!;
  const anyFallback = Object.values(project.agents).some((a) => a.fallback.length > 0);
  for (const k of Object.keys(DISPATCHER_DEFAULTS) as (keyof DispatcherSettings)[]) {
    if (k === "fallback_cooldown_sec" && !anyFallback) continue;
    sources[`dispatcher.${k}`] = raw.dispatcher[k] !== undefined ? { file: projectFile, key: `dispatcher.${k}` } : { default: true };
  }
  // A single explicit setting covers all purposes. Show the additional default only when they differ.
  if (raw.dispatcher.wake_timeout_sec === undefined) sources["effective.run_and_review_timeout_sec"] = { default: true };
  if (raw.dispatcher.max_instances !== undefined) sources["dispatcher.max_instances"] = { file: projectFile, key: "dispatcher.max_instances" };
  if (raw.dispatcher.max_awake !== undefined) sources["dispatcher.max_awake"] = { file: projectFile, key: "dispatcher.max_awake" };
  if (raw.dispatcher.max_optional_bytes !== undefined) {
    sources["dispatcher.max_optional_bytes"] = { file: projectFile, key: "dispatcher.max_optional_bytes" };
  }
  if (raw.dispatcher.memory_retrieval !== undefined) {
    sources["dispatcher.memory_retrieval"] = { file: projectFile, key: "dispatcher.memory_retrieval" };
  }
  if (raw.dispatcher.context_providers !== undefined) {
    sources["dispatcher.context_providers"] = { file: projectFile, key: "dispatcher.context_providers" };
  }
  for (const rt of RUNTIMES) {
    const from = project.modelTiersFrom[rt];
    if (from) sources[`model_tiers.${rt}`] = { file: from === "project" ? projectFile : globalFile, key: `model_tiers.${rt}` };
  }
  for (const a of Object.values(project.agents)) {
    const at = (src: Source | undefined, field: string): SourceInfo => {
      const key = `agents.${a.name}.${field}`;
      if (src === "project") return { file: projectFile, key };
      if (src === "global") return { file: globalFile, key };
      return { default: true };
    };
    for (const f of AGENT_FIELDS) {
      const src = a.sources[f];
      if (src === undefined) continue; // not set anywhere (e.g. no effort)
      if (f === "fallback" && a.fallback.length === 0) continue;
      if (src === "model") sources[`agents.${a.name}.${f}`] = (() => {
        const m = at(a.sources.model, "model");
        return "file" in m ? { inferred_from: m } : { default: true };
      })();
      else if (f === "agent_md" && personaSources?.has(a.name)) sources[`agents.${a.name}.${f}`] = personaSources.get(a.name)!;
      // A project-level AGENT.md found by convention is not a setting in project.yaml.
      else if (f === "agent_md" && src === "project" && raw.agents[a.name]?.agent_md === undefined) sources[`agents.${a.name}.${f}`] = { default: true };
      // A chain inherited from dispatcher.fallback lives under that key, not under the agent.
      else if (f === "fallback" && src === "project" && raw.agents[a.name]?.fallback === undefined) sources[`agents.${a.name}.${f}`] = { file: projectFile, key: "dispatcher.fallback" };
      else sources[`agents.${a.name}.${f}`] = at(src, f);
    }
    // The ladder is the runtime's, so its source is the ladder's own key (spec 24.9).
    const ladderSrc = a.tiers ? sources[`model_tiers.${a.runtime}`] : undefined;
    if (ladderSrc) sources[`agents.${a.name}.model_tiers`] = ladderSrc;
  }
  return { project, sources };
}

/** Every effective setting under the same keys as `resolveProjectWithSources` reports sources for. */
export function flattenResolved(project: ResolvedProject): Record<string, unknown> {
  const v: Record<string, unknown> = { dir: project.dir, "team.lead": project.lead };
  v["solo.default_agent"] = project.defaultSoloAgent;
  v["solo.pipeline.enabled"] = project.pipeline.enabled;
  if (project.pipeline.reviewer) v["solo.pipeline.reviewer"] = project.pipeline.reviewer;
  if (project.screenshots !== undefined) v.screenshots = project.screenshots;
  v["verify.cross_runtime"] = project.crossRuntimeSetting ?? true;
  v["solo.cross_runtime_required"] = project.crossRuntimeSetting === true;
  const anyFallback = Object.values(project.agents).some((a) => a.fallback.length > 0);
  for (const rt of RUNTIMES) if (project.modelTiers[rt]) v[`model_tiers.${rt}`] = project.modelTiers[rt];
  if (project.runWakeTimeoutSec !== project.dispatcher.wake_timeout_sec) {
    v["effective.run_and_review_timeout_sec"] = project.runWakeTimeoutSec;
  }
  for (const [k, val] of Object.entries(project.dispatcher)) {
    if (k === "fallback_cooldown_sec" && !anyFallback) continue; // keep `doctor --resolved` unchanged without fallback
    v[`dispatcher.${k}`] = val;
  }
  for (const a of Object.values(project.agents)) {
    const p = `agents.${a.name}`;
    v[`${p}.runtime`] = a.runtime;
    v[`${p}.model`] = a.model;
    v[`${p}.effort`] = a.effort;
    v[`${p}.agent_md`] = a.agentMd;
    v[`${p}.memory.global`] = a.memory.global;
    v[`${p}.memory.project`] = a.memory.project;
    v[`${p}.resume`] = a.resume;
    if (a.sources.resume_across_mail) v[`${p}.resume_across_mail`] = a.resumeAcrossMail; // shown once written, like the other later keys
    v[`${p}.can_message`] = a.canMessage;
    v[`${p}.can_edit_agent_md`] = a.canEditAgentMd;
    v[`${p}.can_ask_user`] = a.canAskUser;
    v[`${p}.allow_web`] = a.allowWeb;
    if (a.allowMcp) v[`${p}.allow_mcp`] = a.allowMcp;
    if (a.ship) v[`${p}.ship`] = a.ship;
    if (a.fallback.length) v[`${p}.fallback`] = a.fallback;
    if (a.sandbox) v[`${p}.sandbox`] = { write: a.sandbox.write, network: a.sandbox.network, local_binding: a.sandbox.localBinding, unix_sockets: a.sandbox.unixSockets };
    if (a.tiers) v[`${p}.model_tiers`] = a.tiers;
  }
  return v;
}
