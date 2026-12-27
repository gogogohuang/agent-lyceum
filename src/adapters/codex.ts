import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { codexProfileApplies, outboxDir, projectCommonDir, projectCommonDirAllowed, repoDirFor, scratchCwd, writePolicy } from "../policy.js";
import type { LookupEvent } from "../context-lookups.js";
import type { ErrorKind } from "../schema.js";
import { applyShipToWake } from "../ship-wire.js";
import type { Invocation, Parsed, StreamParser, WakeInput } from "./types.js";

export function codexWritableRoots(input: WakeInput): string[] {
  const pol = input.policy ?? writePolicy(input.project, input.agent);
  const work = input.policy ? scratchCwd(input.workDir) : repoDirFor(input.project, input.agent.name);
  const common = projectCommonDir(input.project);
  const withholdCommon = !input.policy && !projectCommonDirAllowed(input.project, input.agent);
  const fileRoots = pol.allowFiles.map((f) => path.dirname(f)).filter((d) => !withholdCommon || (d !== common && !d.startsWith(common + path.sep)));
  const roots = [...pol.allowDirs, ...fileRoots].filter((d) => !(d === work || d.startsWith(work + path.sep)));
  return [...new Set(roots)];
}

function sessionIdOf(line: string): string | undefined {
  if (!line.trim().startsWith("{")) return undefined;
  try {
    const j = JSON.parse(line);
    const id = j.thread_id ?? j.session_id ?? j.conversation_id ?? j.msg?.session_id ?? j.msg?.thread_id;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined; // not json
  }
}

function findSessionId(jsonl: string): string | undefined {
  for (const line of jsonl.split("\n")) {
    const id = sessionIdOf(line);
    if (id) return id;
  }
  return undefined;
}

/** `null`: not a `turn.completed` line. `undefined`: one without a numeric `output_tokens`. */
function tokensOf(line: string): number | undefined | null {
  if (!line.trim().startsWith("{")) return null;
  try {
    const j = JSON.parse(line);
    if (j.type !== "turn.completed") return null;
    return typeof j.usage?.output_tokens === "number" ? j.usage.output_tokens : undefined;
  } catch {
    return null; // not json
  }
}

/** `output_tokens` of the last `turn.completed` event in `codex exec --json` output: the counts are cumulative, so summing double-counts. */
export function codexOutputTokens(jsonl: string): number | undefined {
  let last: number | undefined;
  for (const line of jsonl.split("\n")) {
    const n = tokensOf(line);
    if (n !== null) last = n;
  }
  return last;
}

interface CodexInputUsage {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  usageUnreported?: true;
}

/**
 * Keeps the last `turn.completed` input usage: the counts are cumulative for the thread, so several turns are not added.
 * Codex `input_tokens` includes `cached_input_tokens`, so uncached input is the difference. A turn that lacks a number a
 * field needs (or reports more cached than input) leaves that field unknown for the whole invocation, whichever turn is
 * last. `cache_write_input_tokens` is taken as reported; whether `input_tokens` includes it is unverified, so nothing is
 * subtracted. `reasoning_output_tokens` is not read.
 * A usage object whose numbers are all zero is what codex prints when it got no token-usage notification: it marks the
 * whole invocation's usage as not reported.
 */
function inputUsageAdder(): { line(text: string): void; usage(): CodexInputUsage } {
  let turns = 0;
  let input: number | undefined;
  let cached: number | undefined;
  let written: number | undefined;
  let inputMissing = false;
  let cacheMissing = false;
  let writeMissing = false;
  let unreported = false;
  return {
    line(text) {
      if (!text.trim().startsWith("{")) return;
      try {
        const j = JSON.parse(text);
        if (j.type !== "turn.completed") return;
        turns++;
        const counts = Object.values(j.usage ?? {});
        if (counts.length && counts.every((n) => n === 0)) unreported = true;
        const write: unknown = j.usage?.cache_write_input_tokens;
        written = typeof write === "number" && !writeMissing ? write : undefined;
        writeMissing ||= typeof write !== "number";
        const all: unknown = j.usage?.input_tokens;
        const hit: unknown = j.usage?.cached_input_tokens;
        cached = typeof hit === "number" && !cacheMissing ? hit : undefined;
        cacheMissing ||= typeof hit !== "number";
        const inputOk = typeof all === "number" && typeof hit === "number" && hit <= all;
        input = inputOk && !inputMissing ? all - hit : undefined;
        inputMissing ||= !inputOk;
      } catch {
        /* not json */
      }
    },
    usage: () => {
      if (unreported) return { usageUnreported: true };
      return turns ? { inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: written } : {};
    },
  };
}

const CODEX_PROFILE = "agent-lyceum";

/**
 * A named permission profile opens only what the agent's `sandbox` asks for: the legacy keys know all network or none.
 * It wins over `sandbox_mode` from any config layer (probed on codex-cli 0.179.0, macOS) but not over `-s`, so the caller
 * must not pass `-s`. The proxy feature is what enforces the domain list; without it every host is reachable.
 */
function codexProfileArgs(sandbox: NonNullable<WakeInput["agent"]["sandbox"]>, roots: string[]): string[] {
  const table = (keys: string[], value: string) => `{${keys.map((k) => `${JSON.stringify(k)}=${JSON.stringify(value)}`).join(",")}}`;
  const p = `permissions.${CODEX_PROFILE}`;
  const settings = [
    `default_permissions="${CODEX_PROFILE}"`,
    `${p}.extends=":workspace"`,
    ...(roots.length ? [`${p}.filesystem=${table(roots, "write")}`] : []),
    `${p}.network={enabled=true,allow_local_binding=${sandbox.localBinding},domains=${table(sandbox.network, "allow")}}`,
    "features.network_proxy=true",
  ];
  return settings.flatMap((s) => ["-c", s]);
}

/** Items that are no tool call. */
const NO_TOOL = new Set(["agent_message", "user_message", "reasoning", "error"]);
/** Tools that read no local source. A kind neither list knows counts as a possible read. */
const SOURCELESS = new Set(["file_change", "web_search", "todo_list"]);
const gap = (reason: string): LookupEvent => ({ type: "gap", reason });

/** What a line says about tool calls; undefined when it is understood and says nothing. Anything else is a gap, without its text. */
function lookupEvent(line: string): LookupEvent | undefined {
  if (!line.trim()) return undefined;
  let event: { type?: unknown; thread_id?: unknown; item?: Record<string, unknown> } | null;
  try {
    event = JSON.parse(line);
  } catch {
    return gap("a line could not be read as an event");
  }
  const type = event?.type;
  if (type === "thread.started") return typeof event?.thread_id === "string" ? { type: "thread", id: event.thread_id } : gap("a thread has no id");
  if (type === "turn.started") return { type: "turn", state: "started" };
  if (type === "turn.completed") return { type: "turn", state: "completed" };
  if (type === "turn.failed") return gap("a turn failed");
  if (type === "error") return undefined;
  if (type !== "item.started" && type !== "item.updated" && type !== "item.completed") return gap("an event is of an unknown kind");
  const item = event?.item;
  if (!item || typeof item.type !== "string") return gap("an item has no kind");
  if (NO_TOOL.has(item.type) || type === "item.updated") return undefined;
  const call = { ...(typeof item.id === "string" ? { id: item.id } : {}), tool: item.type };
  if (type === "item.started") return { type: "started", ...call };
  return {
    type: "completed", ...call,
    ...(SOURCELESS.has(item.type) ? { sourceless: true } : {}),
    ...(item.type === "command_execution" && typeof item.command === "string" ? { command: item.command } : {}),
    ...(typeof item.aggregated_output === "string" ? { output: item.aggregated_output } : {}),
    ...(typeof item.exit_code === "number" ? { exit: item.exit_code } : {}),
  };
}

/** Codex has one `web_search` setting: `cached` answers from an index, `live` browses. */
const CODEX_WEB_SEARCH = { none: "disabled", search: "cached", fetch: "live" } as const;

export function buildCodexInvocation(raw: WakeInput, scratch?: string, filesDir = raw.workDir): Invocation {
  const { input } = applyShipToWake(raw);
  input.observePrompt?.(input.systemPrompt, input.userPrompt);
  const { project, agent, workDir } = input;
  const repo = input.policy ? scratch ?? scratchCwd(workDir) : repoDirFor(project, agent.name);
  fs.mkdirSync(workDir, { recursive: true });
  if (input.policy) fs.mkdirSync(repo, { recursive: true });
  const lastFile = path.join(filesDir, "codex-last-message.txt");
  // Do not add workDir to writable_roots: the ship session must not become agent-writable.
  const roots = codexWritableRoots(input);
  const profile = !input.policy && !input.isolated && !input.classifyOnly && codexProfileApplies(agent.sandbox) ? agent.sandbox : undefined;
  const common = [
    "-c",
    'approval_policy="never"',
    "-c",
    `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`,
    // Spec 25 allowances never apply under a policy override. Without a profile Codex has one switch for all network access.
    ...(profile ? codexProfileArgs(profile, roots) : !input.policy && agent.sandbox?.network.length ? ["-c", "sandbox_workspace_write.network_access=true"] : []),
    "--json",
    "-o",
    lastFile,
  ];
  // A Solo Run is one agent doing the work itself: no native sub-agents (#282). codex-cli 0.177.4 removes the tool only
  // for `agents.enabled`; the feature flag alone leaves `spawn_agent` there.
  if (project.solo === "run") common.push("-c", "agents.enabled=false", "-c", "features.multi_agent=false");
  if (input.classifyOnly) common.push("--ignore-user-config", "--ignore-rules", "-c", "agents.enabled=false", "-c", "features.multi_agent=false",
    "-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.view_image=false");
  if (agent.model) common.push("-m", agent.model);
  if (agent.effort) common.push("-c", `model_reasoning_effort="${agent.effort}"`);
  if (agent.allowWeb) common.push("-c", `web_search="${CODEX_WEB_SEARCH[agent.allowWeb]}"`);

  // Independent reviews inspect a checkout under the OS temp directory. Workspace-write
  // can grant that directory even with an empty writable_roots list.
  const sandbox = input.classifyOnly || (input.policy && !input.policy.allowDirs.length && !input.policy.allowFiles.length) ? "read-only" : "workspace-write";
  const args = input.sessionId
    // A policy override runs in a non-Git scratch directory on both first use and resume.
    ? ["exec", "resume", input.sessionId, ...(input.policy ? ["--skip-git-repo-check"] : []),
       "-c", `sandbox_mode="${sandbox}"`, ...common, "-"]
    // With a profile, `sandbox_mode` is only the floor for a Codex that does not know profiles: it then opens nothing extra.
    : ["exec", "-C", repo, ...(profile ? ["-c", `sandbox_mode="${sandbox}"`] : ["-s", sandbox]), "--skip-git-repo-check", ...common, "-"];

  // `turn.completed` counts are cumulative for the thread, fresh or resumed (codex-cli 0.177.4): always flag it.
  const cumulative = { sessionCumulative: true } as const;

  return {
    cmd: "codex",
    transientFile: lastFile,
    args,
    // Codex has no flag for a custom instruction file, so the persona travels in the prompt.
    stdin: `${input.systemPrompt}\n\n=====\n\n${input.userPrompt}`,
    cwd: repo,
    env: { ...process.env, AGENT_LYCEUM_AGENT: agent.name },
    parse({ stdout, stderr, code }) {
      const inputs = inputUsageAdder();
      const lines = stdout.split("\n");
      for (const l of lines) inputs.line(l);
      return { ...finishCodex(lastFile, findSessionId(stdout), codexOutputTokens(stdout), stdout, stderr, code), ...inputs.usage(), ...cumulative, ...(lines.some(compactionEvent) ? { contextCompacted: true } : {}) };
    },
    stream(): StreamParser {
      // one pass over the events as they arrive; only the session id and the token totals are kept
      let compacted = false;
      let sessionId: string | undefined;
      let tokens: number | undefined;
      const inputs = inputUsageAdder();
      return {
        line(l) {
          compacted ||= compactionEvent(l);
          sessionId ??= sessionIdOf(l);
          const n = tokensOf(l);
          if (n !== null) tokens = n;
          inputs.line(l);
          if (input.observeLookup) {
            const event = lookupEvent(l);
            if (event) input.observeLookup(event);
          }
          if (input.observeTool) {
            try {
              const { type, item } = JSON.parse(l);
              if (["item.started", "item.completed"].includes(type) && ["command_execution", "mcp_tool_call", "file_change", "web_search"].includes(item?.type)) {
                input.observeTool({ type, tool: item.type, exit: item.exit_code, status: item.status,
                  digest: createHash("sha256").update(l).digest("hex"), content: "omitted" });
              }
            } catch { /* Not a tool event. */ }
          }
        },
        usage: () => ({ ...inputs.usage(), outputTokens: tokens, sessionId, ...cumulative }),
        skipped: () => input.observeLookup?.(gap("a line was too long to keep")),
        finish({ code, stdoutTail, stderrTail, completeOutput }) {
          if (code !== null) input.observeLookup?.({ type: "end" });
          const parsed = finishCodex(lastFile, sessionId, tokens, stdoutTail, stderrTail, code);
          if (completeOutput && code === 1 && !stderrTail && !input.sessionId && !parsed.text &&
              parsed.kind !== "network" && parsed.kind !== "crash" &&
              failedBeforeAction(stdoutTail, sessionId, lastFile, outboxDir(project, agent.name))) {
            parsed.noExternalEffects = true;
          }
          return { ...parsed, ...inputs.usage(), ...cumulative, ...(compacted ? { contextCompacted: true } : {}) };
        },
      };
    },
  };
}

// A fresh exec can report a terminal failure before the first item. Only
// accept the entire JSONL exchange, never an error classification or an empty
// tool observer. Extra events/fields and duplicate keys change the encoding.
function failedBeforeAction(raw: string, thread: string | undefined, last: string, outbox: string): boolean {
  if (!thread?.trim() || raw.includes("\uFFFD")) return false;
  const lines = raw.split(/\r?\n/);
  if (lines.length !== 4 || lines[3] !== "") return false;
  try {
    const message = JSON.parse(lines[2]!).error?.message;
    if (typeof message !== "string" || !message.trim() ||
        /disconnect|connection|timeout|timed out|lost stream|stream (?:lost|closed|ended|interrupted)|cancelled|aborted/i.test(message)) return false;
    if (lines[0] !== JSON.stringify({ type: "thread.started", thread_id: thread }) ||
        lines[1] !== JSON.stringify({ type: "turn.started" }) ||
        lines[2] !== JSON.stringify({ type: "turn.failed", error: { message } })) return false;
    if (fs.lstatSync(last, { throwIfNoEntry: false })) return false;
    const dir = fs.lstatSync(outbox, { throwIfNoEntry: false });
    if (!dir) return true;
    if (!dir.isDirectory()) return false;
    // Mailbox initialization creates an empty rejected directory.
    const entries = fs.readdirSync(outbox, { withFileTypes: true });
    return entries.length === 0 || (entries.length === 1 && entries[0]!.name === "rejected" &&
      entries[0]!.isDirectory() && fs.readdirSync(path.join(outbox, "rejected")).length === 0);
  } catch { return false; }
}

interface Rule {
  kind: ErrorKind;
  re: RegExp;
}

/**
 * Ordered, first match wins: put the more specific kind before the broader one (an exhausted quota also arrives as a 429).
 * Samples: observed = captured from a real `codex exec`, documented = from the CLI/API docs, not yet seen in a log.
 */
const CODEX_RULES: Rule[] = [
  // documented: `You exceeded your current quota` / `insufficient_quota`, ChatGPT plans: `You've hit your usage limit`
  { kind: "quota", re: /insufficient_quota|exceeded your current quota|hit your usage limit/i },
  // documented: `exceeded retry limit, last status: 429 Too Many Requests`, `rate_limit_exceeded`
  { kind: "rate_limit", re: /\bstatus:? 429\b|\b429 too many requests|rate_limit_exceeded|rate limit reached/i },
  // observed: `unexpected status 401 Unauthorized: Incorrect API key provided ... invalid_api_key`; documented: `Not logged in`
  { kind: "auth", re: /\bstatus:? 401\b|\b401 unauthorized|invalid_api_key|incorrect api key|not logged in|codex login/i },
  // `Reconnecting... waiting for network (Connection failed: error sending request)` is observed as a retry event only (a real codex with a dead
  // network never ends by itself: the runner times it out); a final-failure sample is documented-not-observed, as are DNS / Node error codes
  { kind: "network", re: /waiting for network|error sending request|dns error|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i },
  { kind: "crash", re: /segmentation fault|panicked at/i },
];

/** The message of the last `turn.failed` event: the final verdict, as opposed to the reconnect noise before it. */
function failureMessage(stdout: string): string | undefined {
  for (const line of stdout.split("\n").reverse()) {
    if (!line.includes('"turn.failed"')) continue;
    try {
      const m = JSON.parse(line).error?.message;
      if (typeof m === "string") return m;
    } catch {
      /* cut off by the tail window: not JSON */
    }
  }
  return undefined;
}

export function classifyCodexError(out: { code: number | null; stdout: string; stderr: string; result?: string }): ErrorKind {
  // Only error channels are read: the final turn.failed message, else stderr. stdout also carries command output and the agent's own words.
  const text = out.result ?? failureMessage(out.stdout) ?? out.stderr;
  const hit = CODEX_RULES.find((r) => r.re.test(text));
  if (hit) return hit.kind;
  return out.code === null ? "crash" : "unknown"; // killed by a signal; otherwise never guess crash
}

function compactionEvent(line: string): boolean {
  if (!line.includes("context_compaction")) return false;
  try {
    const event = JSON.parse(line);
    return event?.type === "item.completed" && event.item?.type === "context_compaction";
  } catch { return false; }
}

function finishCodex(lastFile: string, sessionId: string | undefined, outputTokens: number | undefined, stdout: string, stderr: string, code: number | null): Parsed {
  let text = "";
  try {
    text = fs.readFileSync(lastFile, "utf8");
  } catch {
    /* no last message */
  }
  const ok = code === 0;
  // `error` is the last 500 chars of stderr||stdout; `kind` comes from the classifier's own, narrower source preference
  return { ok, text, sessionId, outputTokens, error: ok ? undefined : (stderr || stdout || `exit code ${code}`).slice(-500), kind: ok ? undefined : classifyCodexError({ code, stdout, stderr }) };
}
