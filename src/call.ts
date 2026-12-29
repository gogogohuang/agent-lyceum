import { selectDelivery } from "../packages/lyceum-ctx-tool/src/core/context-delivery.js";
import { belowTopK, type CallSource, type ContextCall, noteVersion, repoInstructionSources, retrievalGaps, wakeSources, wholeSource } from "./context-calls.js";
import { type Classifier, lookupClassifier } from "./context-lookups.js";
import { recordCalls } from "./context-record.js";
import { memoryRetrievalIds, memoryRetrievalItems } from "./memory-retrieval-context.js";
import { retrieveMemory, splitTopK, withNearMisses } from "./memory-retrieval.js";
import { requireRuntimeAccess } from "./runtime-access.js";
import fs from "node:fs";
import path from "node:path";
import { invokeWithSandboxChecks, type SandboxSink } from "./sandbox-invocation.js";
import { realInvoker, type Invoker, type WakeResult } from "./adapters/index.js";
import { must } from "./assert.js";
import { ConfigError, resolveMemoryRetrievalSettings, loadGlobal, loadProjectRaw, resolveProjectFrom, type ResolvedAgent, type ResolvedProject } from "./config.js";
import { agentForCandidate, type Candidate, candidatesFor, Cooldowns, runWithFallback, type Tried } from "./fallback.js";
import { atomicWrite } from "./fs-util.js";
import { otherCallPrefixes, ProtectedGuard, runsStartedAfter } from "./guard.js";
import { assertName, configPath, homePaths, isInside, projectPaths, type ProjectPaths } from "./paths.js";
import { memoryDirs, osSandboxAvailable, readOnlyPolicy, type WritePolicy } from "./policy.js";
import { acquireProjectLock, listRunLocks, lockHolderAlive, type LockInfo, type ProjectLease } from "./project-lock.js";
import { shortIdOf } from "./proposals.js";
import { buildSoloSystemPrompt, callSystemSources, callUserPrompt } from "./prompt.js";
import { newRunId } from "./run-store.js";
import { DISPATCHER_DEFAULTS, RUN_WAKE_TIMEOUT_SEC } from "./schema.js";

export const CALL_PROJECT = "(call)";

export const callsDir = (home: string): string => path.join(home, "calls");

export interface CallOptions {
  /**
   * An explicit timeout (including 0 for unlimited) takes precedence over the
   * referenced project's dispatcher.wake_timeout_sec, then the 600-second default.
   * Review and classification pass this override when using a synthetic project.
   */
  timeoutSec?: number;
  isolatedReview?: boolean;
  sandboxSink?: SandboxSink;
  /** Enforce the Solo runtime policy on the primary and each fallback. */
  allowRuntime?: (runtime: string) => boolean;
  home: string;
  agent: string;
  task: string;
  /** Working directory; must exist. */
  dir: string;
  /** `call -p`: a registered project this call may write proposals to (spec 30). Without it a call reads and writes no project. */
  project?: string;
  /** Resolve the agent as this registered project does when it lists it (`review submit`, #281). Gives no access to the project. */
  agentProject?: string;
  invoker?: Invoker;
  signal?: AbortSignal;
  say?: (line: string) => void;
  /** Only used with a fallback chain, to wait out a cooldown; tests pass one that does not wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * The agent may read `dir` but write nothing: not `dir`, not its memory, not the call's own folders, no proposal. It starts in an
   * empty scratch folder and reads `dir` by path. Unset: the call is exactly what it always was.
   */
  readOnly?: boolean;
  screenshotDir?: string;
  /** Set by a run that makes this call: where its record goes and what the task text is made of. Unset: the call's own folder. */
  record?: CallRecord;
}

export interface CallRecord {
  dir: string;
  purpose: Extract<ContextCall["purpose"], "classify" | "review">;
  phase: ContextCall["phase"];
  /** Prefix of the record's `call`; unique in `dir`. */
  id: string;
  /** What `task` was put together from, in place of the task as one source. */
  sources: readonly CallSource[];
  gaps: readonly string[];
  /** What the agent may read by itself, when that is not what a plain call may. */
  classifier?: () => Classifier;
  /** Re-evaluate reviewer-only capabilities for the actual runtime, including retries. */
  reviewSkills?: (runtime: string, model?: string) => Promise<ReturnType<typeof import("./runtime-skills.js").runtimeSkills> & { classifier: () => Classifier; pending?: (row: ContextCall) => void }>;
  /** Where a lost source or an unwritten record is reported. Default: `say`. */
  log?: (event: string, data: Record<string, unknown>) => void;
}

/** Token counts the runtime reported for the attempt that answered; a field the runtime did not report is left out. */
export interface CallUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface CallResult {
  callId: string;
  callDir: string;
  ok: boolean;
  cancelled: boolean;
  /** The agent's final reply (empty when the call failed). */
  text: string;
  error?: string;
  /** With a fallback chain: each model that failed, in order. */
  tried?: Tried[];
  /** Protected files the agent changed and agent-lyceum put back. */
  reverted: string[];
  /** The runtime and model that produced `text`: the attempt that succeeded, after any fallback. Absent when no attempt succeeded. `model` is absent when the runtime's own default ran. */
  used?: { runtime: string; model?: string };
  /** Absent when the runtime reported no usage. */
  usage?: CallUsage;
  /** Only with `readOnly` and an attempt that succeeded: `off` when nothing but the agent's own tool rules stops a write (cursor, or no OS sandbox), so the caller must check afterwards. */
  sandbox?: "on" | "off";
}

/** What `readOnly` hands the invoker: `readOnlyPolicy` with every writable path made read-only (it keeps memory and the call's own dirs writable). */
export function callReadOnlyPolicy(project: ResolvedProject, agent: ResolvedAgent): WritePolicy {
  const p = readOnlyPolicy(project, agent);
  return { allowDirs: [], allowFiles: [], readDirs: [...new Set([...p.readDirs, ...p.allowDirs])], deny: p.deny };
}

function usageOf(r: WakeResult): CallUsage | undefined {
  if (r.usageUnreported) return undefined;
  const u: CallUsage = {};
  if (r.inputTokens !== undefined) u.inputTokens = r.inputTokens;
  if (r.outputTokens !== undefined) u.outputTokens = r.outputTokens;
  if (r.cacheReadTokens !== undefined) u.cacheReadTokens = r.cacheReadTokens;
  if (r.cacheWriteTokens !== undefined) u.cacheWriteTokens = r.cacheWriteTokens;
  return Object.keys(u).length ? u : undefined;
}

const readOnlyNotice = (dir: string): string =>
  ["", "<read_only>", `This call is read-only. The directory to work on is \`${dir}\`; you start in an empty scratch folder, so read it by path. Write nothing: not in that directory, not in your memory, not anywhere else.`, "</read_only>"].join("\n");

/**
 * A global agent (from team.yaml) as a `call` uses it: global persona and memory, nobody to mail, nothing to ask, nothing to edit.
 * With `projectName`, the project's entry for the agent (`reviewers`, else `agents`; one whole entry, never a mix) is layered
 * over the global one, so it is resolved as the
 * project resolves it (runtime, model, persona, fallback, permissions), and may exist only there. A global agent keeps its
 * global memory either way.
 */
export function resolveCallAgent(home: string, name: string, projectName?: string): ResolvedAgent {
  assertName("agent", name);
  const g = loadGlobal(home, projectName);
  const raw = projectName === undefined ? undefined : loadProjectRaw(home, projectName);
  const own = <T>(m: Record<string, T> | undefined): T | undefined => (m && Object.hasOwn(m, name) ? m[name] : undefined);
  const entry = own(raw?.reviewers) ?? own(raw?.agents);
  const listed = entry !== undefined;
  const global = Object.hasOwn(g.agents, name);
  if (!global && !listed) {
    const inProject = projectName === undefined ? "" : ` and not listed in project ${projectName}`;
    throw new ConfigError(`"${name}" is not an agent of the global library (${homePaths(home).globalConfig})${inProject}. Global agents: ${Object.keys(g.agents).join(", ") || "(none)"}.`);
  }
  const resolve = (projName: string, p: ReturnType<typeof loadProjectRaw>): ResolvedAgent => must(resolveProjectFrom(home, projName, g, p).agents[name], "the resolved agent");
  const alone = (): ResolvedAgent => resolve(CALL_PROJECT, { dir: home, team: { lead: name }, dispatcher: {}, agents: { [name]: {} } });
  const a = entry ? resolve(projectName!, { ...raw!, agents: { [name]: entry } }) : alone();
  if (!a.runtime) throw new ConfigError(`Agent "${name}" has no runtime: set runtime (or a model) for it in team.yaml${listed ? " or project.yaml" : ""}.`);
  if (!fs.existsSync(a.agentMd)) throw new ConfigError(`AGENT.md of "${name}" not found: ${a.agentMd}`);
  return {
    ...a,
    memory: global ? { global: (listed ? alone() : a).memory.global ?? path.join(home, "memory", name) } : a.memory,
    resume: false,
    resumeAcrossMail: false,
    canMessage: [],
    canAskUser: false,
    canEditAgentMd: false,
  };
}

/** The registered project a `call -p` proposes to: where its trees are and its repository. Reads only `project.yaml`; no members, no permissions, never a guess from the current directory. */
export function resolveProjectRef(home: string, name: string) {
  assertName("project", name);
  const paths = projectPaths(home, name);
  const raw = loadProjectRaw(home, name); // throws a ConfigError when there is no such project
  return { paths, dir: configPath(raw.dir, paths.root), dispatcher: raw.dispatcher };
}

/** The made-up project a call runs in: the working directory is its repo, and every other path is inside the call's own folder. */
export function callProject(home: string, agent: ResolvedAgent, dir: string, callDir: string): ResolvedProject {
  const paths: ProjectPaths = {
    root: callDir,
    config: path.join(callDir, "call.yaml"),
    agentsDir: path.join(callDir, "agents"),
    skillsDir: path.join(callDir, "skills"),
    shared: path.join(callDir, "shared"),
    inboxRoot: path.join(callDir, "mail", "inbox"),
    outboxRoot: path.join(callDir, "mail", "outbox"),
    runs: path.join(callDir, "runs"),
    taskMemory: path.join(callDir, "task-memory"),
  };
  return {
    home,
    name: CALL_PROJECT,
    dir,
    lead: agent.name,
    dispatcher: DISPATCHER_DEFAULTS,
    runWakeTimeoutSec: RUN_WAKE_TIMEOUT_SEC,
    agents: { [agent.name]: agent },
    modelTiers: {},
    modelTiersFrom: {},
    pipeline: { enabled: false, maxReviewRounds: 2 },
    paths,
    solo: "call",
  };
}

interface Holder {
  pid: number;
  call_id: string;
}

function readHolder(file: string): Holder | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof j?.pid === "number" && typeof j?.call_id === "string" ? j : undefined;
  } catch {
    return undefined;
  }
}

export class AgentBusyError extends Error {}

export function callLockKey(home: string, name: string, project?: string) {
  return project && !Object.hasOwn(loadGlobal(home, project).agents, name) ? `${project}.${name}` : name;
}

/** One call per `agent` key at a time (two would write the same global memory); a project-only agent's key is `<project>.<name>`. A lock whose process is gone, or that cannot be read, is taken over. */
export function lockAgent(home: string, agent: string, callId: string): { release(): void } {
  const dir = callsDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `.lock-${agent}`);
  const mine = JSON.stringify({ pid: process.pid, call_id: callId });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(file, mine, { flag: "wx" });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const cur = readHolder(file);
      if (cur && lockHolderAlive({ pid: cur.pid } as LockInfo)) throw new AgentBusyError(`${agent} is already being called (call ${cur.call_id}, pid ${cur.pid}). Wait for it to finish.`);
      if (attempt >= 1) throw new Error(`Could not take ${file}; try again.`);
      fs.rmSync(file, { force: true });
    }
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.off("exit", release);
    if (readHolder(file)?.call_id === callId) fs.rmSync(file, { force: true });
  };
  process.on("exit", release);
  return { release };
}

/** Wake one global agent once, alone, in `dir`. Leaves task.md, log/ and result.md in `<home>/calls/<call-id>/`. */
export async function callAgent(o: CallOptions): Promise<CallResult> {
  const say = o.say ?? ((s: string) => console.error(s));
  const agent = resolveCallAgent(o.home, o.agent, o.agentProject);
  const dir = path.resolve(o.dir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Working directory not found: ${dir}`);
  const real = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const realDir = real(dir);
  const realHome = real(o.home);
  // The called agent is the only one listed, so only its files are protected: nothing may run where the rest of the home is writable.
  if (isInside(realHome, realDir) || isInside(realDir, realHome)) {
    throw new Error(`Working directory ${dir} overlaps the agent-lyceum home ${o.home}: a call could change other agents' files there. Pass a --dir that is neither inside nor above the agent-lyceum home.`);
  }
  if (!o.task.trim()) throw new Error("No task given: pass it as text or with --task-file.");
  const ref = o.project ? resolveProjectRef(o.home, o.project) : undefined;

  requireRuntimeAccess(o.home, o.isolatedReview && o.readOnly);
  const callId = newRunId();
  const callDir = path.join(callsDir(o.home), callId);
  // Two projects may each define their own agent of one name; "." cannot occur in a name, so the keys never collide.
  const lockKey = callLockKey(o.home, agent.name, o.agentProject);
  const lease = lockAgent(o.home, lockKey, callId);
  let projectLease: ProjectLease | undefined;
  let stopWatching: (() => void) | undefined;
  try {
    // A `call -p` is active in the project like a run without being one: a memory tidy or `proposals review` must wait for it, other runs need not (spec 30, D-04).
    if (ref) projectLease = acquireProjectLock(ref.paths.root, callId, { call: true });
    fs.mkdirSync(path.join(callDir, "log"), { recursive: true });
    fs.writeFileSync(path.join(callDir, "task.md"), o.task);
    for (const d of memoryDirs(agent)) fs.mkdirSync(d, { recursive: true });
    const base = callProject(o.home, agent, dir, callDir);
    const project: ResolvedProject = ref
      ? { ...base, proposalsRef: { projectRoot: ref.paths.root, recordsRoot: path.join(ref.paths.shared, "common", "records"), proposalsRoot: path.join(ref.paths.root, "proposals"), dir: ref.dir, shortId: shortIdOf(callId) } }
      : base;
    if (project.proposalsRef) fs.mkdirSync(project.proposalsRef.proposalsRoot, { recursive: true });
    // Another run of the project that is live, or began and ended while this call worked, may have written the shared files legitimately; this call may not.
    const guard = ref
      ? new ProtectedGuard(
          project,
          () => listRunLocks(ref.paths.root).filter((l) => !l.call && lockHolderAlive(l)).map((l) => l.run_id),
          { recordsRoot: project.proposalsRef!.recordsRoot, proposalsRoot: project.proposalsRef!.proposalsRoot, shortId: project.proposalsRef!.shortId, violationsDir: path.join(callDir, "guard-violations"), startedAfter: (stamp) => runsStartedAfter(ref.paths.runs, stamp), otherPrefixes: otherCallPrefixes(o.home, ref.paths.root, callId) },
        )
      : new ProtectedGuard(project);
    if (ref) stopWatching = guard.watchConcurrentCalls();

    say(`Calling ${agent.name} in ${dir} (call ${callId})`);
    const invoke = o.invoker ?? realInvoker;
    const all = candidatesFor(agent).filter(candidate => {
      if (!o.allowRuntime || o.allowRuntime(candidate.runtime)) return true;
      if (candidate.primary) throw new Error("Reviewer runtime changed to an implementation runtime");
      say(`Skipping reviewer fallback ${candidate.runtime} to preserve independent review.`);
      return false;
    });
    const chain = all.length > 1;
    // The primary logs to log/ as always; each backup to a directory of its own, so its run does not overwrite the primary's logs.
    const logDirFor = (c: Candidate) => (c.primary ? path.join(callDir, "log") : path.join(callDir, "log", `fallback-${all.indexOf(c)}`));
    // A call is a single shot: no retries on one model, and cooldowns that live only as long as it does.
    const policy = o.readOnly ? callReadOnlyPolicy(project, agent) : undefined;
    // A project supplies preferences only. A review already selected its own pinned context.
    const dispatcher = { ...project.dispatcher, ...ref?.dispatcher };
    const settings = ref && !o.agentProject ? resolveMemoryRetrievalSettings({ ...project, dispatcher }) : null;
    const prompt = callUserPrompt(agent, o.task, project, { readOnly: o.readOnly });
    const notice = o.readOnly ? readOnlyNotice(dir) : "";
    const required = prompt.text + notice;
    const found = settings ? retrieveMemory(o.task, agent, withNearMisses(settings)) : undefined;
    const retrieved = found && settings ? splitTopK(found, settings.topK) : undefined;
    const optional = retrieved ? memoryRetrievalItems(retrieved.selected, "call") : [];
    let userPrompt = required;
    let dropped = new Set<string>();
    if (!o.agentProject) {
      const delivery = selectDelivery([
        { id: "call:" + agent.name, source: "protocol", required: true, priority: 0, content: required },
        ...optional,
      ], dispatcher.max_optional_bytes ?? null);
      userPrompt = delivery.included.map(item => item.content).join("\n");
      dropped = new Set(delivery.excluded.map(item => item.id));
      if (delivery.excluded.length) say(`Context excluded: budget (${delivery.excluded.length} items)`);
    }
    const record = o.record;
    const gaps = [...(record?.gaps ?? []), ...(found ? retrievalGaps(found) : [])];
    let sources: CallSource[] = [];
    try {
      const ids = found ? memoryRetrievalIds(found) : [];
      const chosen = optional.length;
      sources = wakeSources({
        built: {
          sources: [
            ...callSystemSources(project, agent, { readOnly: o.readOnly }),
            ...prompt.sources.filter(s => !record || s.id !== "task:original"),
            ...(notice ? [wholeSource("protocol:read-only", "protocol", notice.trim())] : []),
            ...(record?.sources ?? []),
          ],
          selection: { included: optional.filter(item => !dropped.has(item.id)), excluded: optional.filter(item => dropped.has(item.id)) },
        },
        facts: new Map((found?.entries ?? []).map((e, n) => [ids[n]!, { version: noteVersion(e), scope: e.scope }])),
        taskSkills: [],
        candidates: [
          ...(found?.entries ?? []).slice(chosen).map((e, n) => belowTopK(ids[chosen + n]!, e.scope, noteVersion(e), settings!.topK)),
          // A read-only call starts in an empty folder, where the runtime finds no instructions of the repo.
          ...(o.readOnly ? [] : repoInstructionSources(dir)),
        ],
      });
    } catch (e) {
      gaps.push(`the sources could not be collected: ${(e as Error).message.split("\n")[0]}`);
    }
    const purpose = record?.purpose ?? "call";
    let processes = 0;
    let lastTried: Candidate | undefined;
    let reverted: string[] = [];
    const outcome = await runWithFallback<WakeResult>({
      candidates: all,
      legacy: !chain,
      retry: 0,
      cooldowns: new Cooldowns(),
      cooldownSec: project.dispatcher.fallback_cooldown_sec,
      signal: o.signal,
      sleep: o.sleep,
      onSwitch: (_from, to, kind) => {
        if (o.signal?.aborted) return;
        say(`  ${agent.name} falling back to ${to.model ? `${to.runtime}/${to.model}` : to.runtime} (${kind ?? "unknown error"})`);
      },
      invoke: async (c, ctx) => {
        lastTried = c;
        const review = record?.reviewSkills ? await record.reviewSkills(c.runtime, c.model) : undefined;
        const extra = review?.sources.map(s => s.text).join("\n\n");
        const selected = new Set(review?.sources.map(s => s.id));
        return invokeWithSandboxChecks(
          recordCalls(invoke, {
            dir: record?.dir ?? callDir,
            call: () => `${purpose}:${record?.id ?? callId}/${++processes}`,
            meta: { purpose, round: 0, attempt: all.indexOf(c) + 1, agent: agent.name, runtime: c.runtime, model: c.model ?? null, phase: record?.phase ?? "start" },
            sources: review ? [...sources.filter(s => s.selected || !selected.has(s.id)), ...review.sources] : sources,
            expected: review?.expected,
            plans: review?.plans,
            pending: review?.pending,
            gaps,
            classifier: review?.classifier ?? record?.classifier ?? (() => lookupClassifier({ project, agent, extra: [], skillRoots: [] })),
            log: record?.log ?? ((event, data) => say(`warn   ${JSON.stringify({ event, ...data })}`)),
          }),
          {
            project,
            agent: agentForCandidate(agent, c),
            ...(o.isolatedReview ? { isolated: "review" as const } : {}),
            ...(o.readOnly && o.screenshotDir ? { screenshotDir: o.screenshotDir } : {}),
            workDir: callDir,
            systemPrompt: buildSoloSystemPrompt(project, agent, { readOnly: o.readOnly }),
            userPrompt: extra ? userPrompt + "\n\n" + extra : userPrompt,
            timeoutSec: o.timeoutSec ?? dispatcher.wake_timeout_sec,
            signal: o.signal,
            logDir: logDirFor(c),
            ...(policy ? { policy } : {}),
          },
          agent,
          o.sandboxSink ?? { event: (name, fields) => say(JSON.stringify({ event: name, ...fields })) },
          ctx.attempt,
        ).catch((e: Error) => ({ ok: false, text: "", exitCode: null, timedOut: false, error: e.message }));
      },
    }).finally(() => {
      reverted = guard.check([agent]).map((v) => v.file);
    });
    const result = must(outcome.result, "the call's result");
    const tried = chain ? outcome.tried : undefined;

    for (const f of reverted) say(`warn   ${agent.name} changed ${f}; it was put back.`);
    const cancelled = !!result.cancelled;
    const error = result.ok ? undefined : cancelled ? "cancelled" : (result.error ?? (result.timedOut ? "timed out" : "failed"));
    const triedList = !result.ok && !cancelled && tried?.length ? `\nTried:\n${tried.map((t) => `- ${t.model ? `${t.runtime}/${t.model}` : t.runtime} (${t.kind ?? "unknown"}): ${t.error ?? "failed"}`).join("\n")}\n` : "";
    atomicWrite(path.join(callDir, "result.md"), result.ok ? `${result.text.trimEnd()}\n` : `# Call ${cancelled ? "cancelled" : "failed"}\n\n${error}\n${triedList}`);
    // The last attempt is the one that answered; `runWithFallback` stops at the first success.
    const used = result.ok && lastTried ? { runtime: lastTried.runtime, ...(lastTried.model ? { model: lastTried.model } : {}) } : undefined;
    const usage = result.ok ? usageOf(result) : undefined;
    const sandboxOff = used?.runtime === "cursor" || ((used?.runtime === "claude-code" || used?.runtime === "codex") && !osSandboxAvailable());
    return {
      callId,
      callDir,
      ok: result.ok,
      cancelled,
      text: result.ok ? result.text : "",
      error,
      ...(tried ? { tried } : {}),
      reverted,
      ...(used ? { used } : {}),
      ...(usage ? { usage } : {}),
      // Only an attempt that answered ran under a sandbox worth reporting.
      ...(o.readOnly && used ? { sandbox: (sandboxOff ? "off" : "on") as "on" | "off" } : {}),
    };
  } finally {
    stopWatching?.();
    projectLease?.release();
    lease.release();
  }
}
