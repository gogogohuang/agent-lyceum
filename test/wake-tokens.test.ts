import { recordScope } from "../src/wake-effects.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import { buildCodexInvocation } from "../src/adapters/codex.js";
import { runInvocation } from "../src/process-runner.js";
import type { Invocation, Invoker, Parsed, WakeResult } from "../src/adapters/types.js";
import { runTeam } from "../src/dispatcher.js";
import type { EvalRun } from "../src/eval-metrics.js";
import { aggregateWakeMetrics, formatWakes } from "../src/eval-wakes.js";
import { outboxDir } from "../src/policy.js";
import { deliver, listUnread } from "../src/mailbox.js";
import { beginAttempt, claimMessages } from "../src/message-store.js";
import { bindRunProject, loadRunState, newRunState, saveRunState, type RunState } from "../src/run-store.js";
import { normalizeUsage } from "../src/usage-normalize.js";
import { prepareTask } from "../src/task.js";
import { readWakeMetricsForRun } from "../src/wake-metrics-read.js";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { FULL_DONE, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv | undefined;
afterEach(() => {
  env?.cleanup();
  env = undefined;
});

// Real records captured 2026-12-14 (trivial prompt). Claude Code 2.1.346 result event, codex-cli 0.177.4 `exec --json`.
const CLAUDE_RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  usage: {
    input_tokens: 2,
    cache_creation_input_tokens: 32981,
    cache_read_input_tokens: 11693,
    output_tokens: 4,
    output_tokens_details: { thinking_tokens: 0 },
    iterations: [{ input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 11693, cache_creation_input_tokens: 32981, type: "message" }],
  },
};
const CODEX_TURN = {
  type: "turn.completed",
  usage: { input_tokens: 20405, cached_input_tokens: 12928, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 },
};

function invocation(runtime: "claude" | "codex", sessionId?: string): Invocation {
  env = env ?? makeEnv();
  const project = env.project();
  const build = runtime === "claude" ? buildClaudeInvocation : buildCodexInvocation;
  return build({
    project,
    agent: project.agents.lead!,
    workDir: path.join(env.root, "work"),
    systemPrompt: "SYS",
    userPrompt: "USER",
    timeoutSec: 10,
    sessionId,
  });
}

/** Both the whole-output and the line-by-line parser must agree. */
function parseBoth(inv: Invocation, lines: object[], code = 0): Parsed {
  const stdout = lines.map((l) => JSON.stringify(l)).join("\n");
  const stream = inv.stream!();
  for (const l of stdout.split("\n")) stream.line(l);
  const streamed = stream.finish({ code, stdoutTail: stdout, stderrTail: "" });
  expect(inv.parse({ stdout, stderr: "", code })).toEqual(streamed);
  return streamed;
}

describe("Claude usage", () => {
  it("takes usage once (never adding iterations) with input excluding cache", () => {
    expect(parseBoth(invocation("claude"), [CLAUDE_RESULT])).toMatchObject({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadTokens: 11693,
      cacheWriteTokens: 32981,
    });
  });

  it("keeps usage of a failed result and leaves unreported fields absent", () => {
    const failed = parseBoth(invocation("claude"), [{ type: "result", is_error: true, result: "boom", usage: { input_tokens: 9 } }], 1);
    expect(failed).toMatchObject({ ok: false, inputTokens: 9 });
    expect(failed.outputTokens).toBeUndefined();
    const none = parseBoth(invocation("claude"), [{ type: "result", result: "hi" }]);
    expect(none.inputTokens).toBeUndefined();
  });
});

describe("Codex usage", () => {
  it("subtracts cached input, keeps a reported zero cache write and does not add reasoning output", () => {
    const parsed = parseBoth(invocation("codex"), [CODEX_TURN]);
    expect(parsed).toMatchObject({ inputTokens: 7477, cacheReadTokens: 12928, outputTokens: 5 });
    expect(parsed.cacheWriteTokens).toBe(0);
    expect(parsed.sessionCumulative).toBe(true);
  });

  it("takes the last turn.completed event (counts are cumulative), also on failure", () => {
    const parsed = parseBoth(invocation("codex"), [CODEX_TURN, CODEX_TURN, { type: "turn.failed", error: { message: "x" } }], 1);
    expect(parsed).toMatchObject({ ok: false, inputTokens: 7477, cacheReadTokens: 12928, outputTokens: 5 });
    const growing = { type: "turn.completed", usage: { input_tokens: 30000, cached_input_tokens: 20000, output_tokens: 11 } };
    expect(parseBoth(invocation("codex"), [CODEX_TURN, growing])).toMatchObject({ inputTokens: 10000, cacheReadTokens: 20000, outputTokens: 11 });
  });

  it("leaves a field absent when any turn lacks it, never a partial sum", () => {
    const noCached = { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 1 } };
    const parsed = parseBoth(invocation("codex"), [CODEX_TURN, noCached]);
    expect(parsed.inputTokens).toBeUndefined();
    expect(parsed.cacheReadTokens).toBeUndefined();
    const impossible = parseBoth(invocation("codex"), [{ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 5 } }]);
    expect(impossible.inputTokens).toBeUndefined();
    expect(parseBoth(invocation("codex"), [{ type: "turn.failed", error: { message: "x" } }], 1).inputTokens).toBeUndefined();
  });

  it("records the last turn's cache writes as reported, without subtracting them from input", () => {
    const turn = { type: "turn.completed", usage: { ...CODEX_TURN.usage, cache_write_input_tokens: 40 } };
    expect(parseBoth(invocation("codex"), [turn, turn])).toMatchObject({ inputTokens: 7477, cacheWriteTokens: 40 });
    const noWrite = { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 1, output_tokens: 1 } };
    expect(parseBoth(invocation("codex"), [turn, noWrite]).cacheWriteTokens).toBeUndefined();
  });

  it("treats an all-zero usage object as not reported", () => {
    const zero = { type: "turn.completed", usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 } };
    for (const turns of [[zero], [CODEX_TURN, zero]]) {
      const parsed = parseBoth(invocation("codex"), turns);
      expect(parsed.usageUnreported).toBe(true);
      expect(parsed.inputTokens).toBeUndefined();
      expect(parsed.cacheReadTokens).toBeUndefined();
      expect(parsed.cacheWriteTokens).toBeUndefined();
    }
    // state.json keeps counting output exactly as before
    expect(parseBoth(invocation("codex"), [zero]).outputTokens).toBe(0);
  });

  it("flags fresh and resumed sessions alike: the counts are cumulative for the thread", () => {
    expect(parseBoth(invocation("codex", "t-1"), [CODEX_TURN]).sessionCumulative).toBe(true);
    expect(parseBoth(invocation("codex"), [CODEX_TURN]).sessionCumulative).toBe(true);
  });
});

const usage = { inputTokens: 10, outputTokens: 3, cacheReadTokens: 7, cacheWriteTokens: 1 };
const result = (over: Partial<WakeResult>): WakeResult => ({ ok: true, text: "", exitCode: 0, timedOut: false, ...over });

/** One failed attempt then a successful `done`, both reporting usage. */
async function failThenDone(runtime: "claude-code" | "codex", extra: Partial<WakeResult> = {}) {
  env = makeEnv();
  const project = env.project();
  project.agents.lead!.runtime = runtime;
  const runDir = path.join(project.paths.runs, "run-a");
  const task = prepareTask({ text: "go", cwd: env.root, runDir });
  let calls = 0;
  const invoker: Invoker = async (i) => {
    if (calls++ === 0) return result({ ok: false, exitCode: 1, error: "boom", ...usage, ...extra });
    write(path.join(outboxDir(i.project, "lead"), "done.md"), `---\nto: lead\ntype: done\nsubject: s\noutcome: completed\n---\n\n${FULL_DONE}\n`);
    return result({ ...usage, ...extra });
  };
  await runTeam({ project, task, runDir, invoker, log: () => {}, sleep: async () => {} });
  const state = loadRunState(runDir);
  const rows = readWakeMetricsForRun(runDir, { knownRounds: new Set(state.wakes.map((w) => w.round)), runId: state.run_id }).rows;
  return { state, rows };
}

describe("usage through RunSession", () => {
  it("records every attempt, including the failed one, without changing state", async () => {
    const { state, rows } = await failThenDone("claude-code");
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ runtime: "claude-code", ...usage });
    expect(state.wakes[0]).not.toHaveProperty("input_tokens");
    expect(state).not.toHaveProperty("input_tokens");
    expect(state.cache_read_tokens).toBe(14);
  });

  it("keeps codex cache usage out of state.json and status", async () => {
    const { state, rows } = await failThenDone("codex");
    expect(rows[0]).toMatchObject({ runtime: "codex", inputTokens: 10, cacheReadTokens: 7 });
    expect(state.cache_read_tokens).toBe(0);
    expect(state.cache_write_tokens).toBe(0);
    expect(state.wakes[0]!.cache_read_tokens).toBeUndefined();
    expect(state.output_tokens).toBe(3 * state.wakes.length);
  });

  it("writes no token fields for an unreported (all-zero) usage", async () => {
    const { rows } = await failThenDone("codex", { usageUnreported: true, outputTokens: 0 });
    for (const row of rows) {
      for (const key of Object.keys(usage)) expect(row).not.toHaveProperty(key);
    }
  });

  it("reports a fresh session-cumulative result as the attempt's own usage", async () => {
    const { state, rows } = await failThenDone("codex", { sessionCumulative: true });
    for (const row of rows) expect(row).toMatchObject({ inputTokens: 10, outputTokens: 3, cacheReadTokens: 7 });
    expect(state.wakes.every((w) => w.output_tokens === 3)).toBe(true);
  });
});

function evalRun(rows: Array<Partial<Parameters<typeof buildWakeMetricRow>[0]>>, rounds = rows.length): EvalRun {
  env = env ?? makeEnv();
  const runDir = path.join(env!.root, "eval-run");
  const text = rows
    .map((over, i) => JSON.stringify(buildWakeMetricRow({ runId: "r1", round: i + 1, agentId: "lead", reason: "init", attempt: 0, ok: true, ...over })))
    .join("\n");
  write(path.join(runDir, WAKE_METRICS_FILE), `${text}\n`);
  return {
    id: "r1",
    clean: true,
    rounds,
    outputTokens: 0,
    wakes: rounds,
    failedWakes: 0,
    playbook: "unknown",
    runDir,
    wakeRounds: Array.from({ length: rounds }, (_, i) => ({ round: i + 1, interrupted: false })),
  };
}

const aggregate = (run: EvalRun, skipped = 0) => aggregateWakeMetrics({ runs: [run], skipped, inFlight: 0 });

describe("eval wakes token totals", () => {
  it("sums all attempts, failed ones included, and breaks down mixed runtimes", () => {
    const report = aggregate(evalRun([{ runtime: "claude-code", ...usage, ok: false }, { runtime: "codex", inputTokens: 5, outputTokens: 1 }]));
    expect(report.tokens.inputTokens).toEqual({ total: 15, average: 7.5, n: 2, attempts: 2, complete: true });
    expect(report.tokens.cacheReadTokens).toEqual({ total: 7, average: 7, n: 1, attempts: 2, complete: false });
    expect(report.tokens.byRuntime.codex).toMatchObject({ attempts: 1, inputTokens: { total: 5, n: 1, complete: true }, cacheReadTokens: { total: null, n: 0 } });
    const text = formatWakes(report);
    expect(text).toContain("tokens.input  total 15  n=2/2 attempts");
    expect(text).toContain("tokens.cacheRead  total 7  n=1/2 attempts  (partial)");
    expect(text).toContain("tokens[codex].cacheRead  n/a (n=0/1 attempts)");
    expect(text).toContain("mixed runtimes");
  });

  it("is n/a with no samples and reads old rows", () => {
    const report = aggregate(evalRun([{}]));
    expect(report.totalWakes).toBe(1);
    expect(report.tokens.inputTokens).toEqual({ total: null, average: null, n: 0, attempts: 1, complete: false });
    expect(Object.keys(report.tokens.byRuntime)).toEqual(["unknown"]);
    expect(formatWakes(report)).toContain("tokens.input  n/a (n=0/1 attempts)");
  });

  it("is partial when attempts are missing from the metrics, even if every row has a value", () => {
    expect(aggregate(evalRun([{ ...usage }], 2)).tokens.inputTokens).toMatchObject({ n: 1, attempts: 1, complete: false });
    expect(aggregate(evalRun([{ ...usage }]), 1).tokens.inputTokens.complete).toBe(false);
    const broken = evalRun([{ ...usage }]);
    fs.appendFileSync(path.join(broken.runDir!, WAKE_METRICS_FILE), "not json\n");
    expect(aggregate(broken).tokens.inputTokens.complete).toBe(false);
  });

  it("drops an unusable token value instead of the whole row", () => {
    const report = aggregate(evalRun([{ inputTokens: -1, outputTokens: 1.5, cacheReadTokens: 3 }]));
    expect(report.totalWakes).toBe(1);
    expect(report.tokens.inputTokens.n).toBe(0);
    expect(report.tokens.outputTokens.n).toBe(0);
    expect(report.tokens.cacheReadTokens.total).toBe(3);
  });
});

describe("usage of a killed attempt", () => {
  it("keeps usage printed before a timeout, apart from the fields state.json counts", async () => {
    env = makeEnv();
    const inv = invocation("claude");
    const script = `process.stdout.write(${JSON.stringify(`${JSON.stringify(CLAUDE_RESULT)}\n`)}); setInterval(() => {}, 1000);`;
    const res = await runInvocation({ ...inv, cmd: process.execPath, args: ["-e", script], cwd: env.root }, { timeoutSec: 3, logDir: path.join(env.root, "logs") });
    expect(res).toMatchObject({ ok: false, timedOut: true, killedUsage: { inputTokens: 2, outputTokens: 4, cacheReadTokens: 11693, cacheWriteTokens: 32981 } });
    expect(res.outputTokens).toBeUndefined();
    expect(res.cacheReadTokens).toBeUndefined();
  }, 15_000);

  it("never reads the codex last-message file for a killed process", async () => {
    env = makeEnv();
    const inv = invocation("codex");
    const script = `process.stdout.write(${JSON.stringify(`${JSON.stringify({ type: "thread.started", thread_id: "t-9" })}\n${JSON.stringify(CODEX_TURN)}\n`)}); setInterval(() => {}, 1000);`;
    const read = vi.spyOn(fs, "readFileSync");
    try {
      const res = await runInvocation({ ...inv, cmd: process.execPath, args: ["-e", script], cwd: env.root }, { timeoutSec: 3, logDir: path.join(env.root, "logs") });
      expect(res).toMatchObject({ timedOut: true, killedUsage: { sessionId: "t-9", sessionCumulative: true, inputTokens: 7477, outputTokens: 5, cacheReadTokens: 12928, cacheWriteTokens: 0 } });
      expect(read.mock.calls.filter(([p]) => String(p).endsWith("codex-last-message.txt"))).toEqual([]);
    } finally {
      read.mockRestore();
    }
  }, 15_000);

  it("does not run result finalization of an invocation that did not opt in", async () => {
    env = makeEnv();
    const parse = vi.fn(() => ({ ok: true, text: "" }));
    const res = await runInvocation(
      { cmd: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], stdin: "", cwd: env.root, parse },
      { timeoutSec: 1, logDir: path.join(env.root, "logs") },
    );
    expect(res.timedOut).toBe(true);
    expect(parse).not.toHaveBeenCalled();
  }, 15_000);

  it("reaches the wake-metrics row and state.json alike", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-a");
    const task = prepareTask({ text: "go", cwd: env.root, runDir });
    let calls = 0;
    const invoker: Invoker = async (i) => {
      if (calls++ === 0) return result({ ok: false, exitCode: null, timedOut: true, error: "timed out", kind: "timeout", noExternalEffects: true, killedUsage: usage });
      write(path.join(outboxDir(i.project, "lead"), "done.md"), `---\nto: lead\ntype: done\nsubject: s\noutcome: completed\n---\n\n${FULL_DONE}\n`);
      return result({});
    };
    await runTeam({ project, task, runDir, invoker, log: () => {}, sleep: async () => {} });
    const state = loadRunState(runDir);
    const rows = readWakeMetricsForRun(runDir, { knownRounds: new Set(state.wakes.map((w) => w.round)), runId: state.run_id }).rows;
    expect(rows[0]).toMatchObject(usage);
    expect(state.output_tokens).toBe(3);
    expect(state.cache_read_tokens).toBe(7);
    expect(state.wakes[0]).toMatchObject({ output_tokens: 3, cache_read_tokens: 7 });
  });
});

// #264: Codex prints thread-cumulative counts (output 5, 11, 17 over three invocations of one thread); state, status and
// metrics must all carry the per-attempt delta (5 / 6 / 6) and agree.
const THREAD = "S-mail";
const cumulative = (output: number, over: Partial<WakeResult> = {}): WakeResult =>
  result({ sessionId: THREAD, sessionCumulative: true, inputTokens: output * 100, cacheReadTokens: output * 10, outputTokens: output, ...over });
const FAILED = { ok: false, exitCode: 1, error: "boom" } as const;

interface SeedOpts {
  baseline?: RunState["usage_baselines"];
  tokens?: number;
  /** Mutates the saved state before the run resumes, e.g. to drop `usage_baselines`. */
  edit?: (s: RunState) => void;
  signal?: AbortSignal;
  /** Attempts the saved state still lists as running (an interrupted wake). */
  active?: RunState["active"];
}

/** A run whose `fe-member` (codex, resume) has a session saved for its pending mail, so every attempt is a resume of THREAD. */
async function resumedRun(member: (call: number, i: Parameters<Invoker>[0], runDir: string) => Promise<WakeResult> | WakeResult, opts: SeedOpts = {}) {
  env = makeEnv();
  const project = env.project();
  project.agents["fe-member"]!.resume = true;
  project.agents["fe-member"]!.runtime = "codex";
  const runDir = path.join(project.paths.runs, "run-a");
  const p = bindRunProject(project, runDir, "run");
  fs.mkdirSync(runDir, { recursive: true });
  saveRunState(
    runDir,
    newRunState({ run_id: "run-a", project: project.name, max_rounds: 10, rounds: 1, pid: 1, task_summary: "t", active: opts.active ?? {} }),
  );
  deliver(p, { from: "lead", to: "fe-member", type: "task", subject: "job", body: "x" });
  const claim = claimMessages(runDir, "fe-member", listUnread(p, "fe-member"));
  recordScope(runDir, beginAttempt(runDir, claim.id), "local");
  write(path.join(outboxDir(p, "fe-member"), "parked.md"), `---\nto: lead\ntype: reply\nsubject: parked\n---\n\n${withSections("reply", "PARKED")}\n`);
  const seeded = loadRunState(runDir);
  seeded.sessions = { "fe-member": THREAD };
  seeded.session_mail = { "fe-member": [...claim.message_ids].sort().join("\n") };
  seeded.output_tokens = opts.tokens ?? 5;
  if (opts.baseline) seeded.usage_baselines = opts.baseline;
  seeded.usage_wakes = seeded.wakes.length; // this version saved it; `edit` models an older binary
  opts.edit?.(seeded);
  saveRunState(runDir, seeded);

  let call = 0;
  await runTeam({
    project,
    resume: loadRunState(runDir),
    runDir,
    log: () => {},
    sleep: async () => {},
    signal: opts.signal,
    invoker: async (i) => {
      if (i.agent.name === "lead") {
        write(path.join(outboxDir(i.project, "lead"), "done.md"), `---\nto: lead\ntype: done\nsubject: s\noutcome: completed\n---\n\n${FULL_DONE}\n`);
        return result({});
      }
      const n = call++;
      const r = await member(n, i, runDir);
      if (r.ok) write(path.join(outboxDir(i.project, "fe-member"), "r.md"), `---\nto: lead\ntype: reply\nsubject: r\n---\n\n${withSections("reply", "done")}\n`);
      return r;
    },
  });
  const state = loadRunState(runDir);
  const rows = readWakeMetricsForRun(runDir, { knownRounds: new Set(state.wakes.map((w) => w.round)), runId: state.run_id }).rows.filter((r) => r.agentId === "fe-member");
  // The resumed run first records the attempt it found interrupted; that is not an invoker call.
  const wakes = state.wakes.filter((w) => w.agent === "fe-member" && w.error !== "interrupted");
  return { state, rows, wakes };
}

const S0_BASELINE = { "fe-member": { thread_id: THREAD, input_tokens: 500, output_tokens: 5, cache_read_tokens: 50 } };

describe("usage normalization through RunSession (#264)", () => {
  it("resume and retry report the delta in state.wakes and the metrics row; the run total is their sum", async () => {
    const { state, rows, wakes } = await resumedRun((n) => (n === 0 ? cumulative(11, FAILED) : cumulative(17)), { baseline: S0_BASELINE });
    expect(wakes.map((w) => w.output_tokens)).toEqual([6, 6]);
    expect(rows.map((r) => r.outputTokens)).toEqual([6, 6]);
    expect(rows.map((r) => r.inputTokens)).toEqual([600, 600]);
    expect(state.output_tokens).toBe(17);
    expect(state.usage_baselines?.["fe-member"]).toEqual({ thread_id: THREAD, input_tokens: 1700, output_tokens: 17, cache_read_tokens: 170 });
    // Codex cache goes to the wake metrics only.
    expect(state.cache_read_tokens).toBe(0);
    expect(wakes.map((w) => w.cache_read_tokens)).toEqual([undefined, undefined]);
    expect(rows.map((r) => r.cacheReadTokens)).toEqual([60, 60]);
  });

  it("marks the baseline stale before the invoke, so a crash there leaves it n/a", async () => {
    let onDisk: RunState | undefined;
    await resumedRun(
      (n, _i, runDir) => {
        if (n === 0) onDisk = loadRunState(runDir);
        return n === 0 ? cumulative(11, FAILED) : cumulative(17);
      },
      { baseline: S0_BASELINE },
    );
    expect(onDisk?.usage_baselines?.["fe-member"]).toMatchObject({ thread_id: THREAD, output_tokens: 5, stale: true });
    const crashed = normalizeUsage({ result: cumulative(11), resumed: true, baseline: onDisk!.usage_baselines!["fe-member"] });
    expect(crashed.usage).toEqual({});
  });

  it.each([
    ["a throwing invoker", (): WakeResult => {
      throw new Error("invoker blew up");
    }],
    ["a timeout", (): WakeResult => cumulative(11, { ok: false, exitCode: null, timedOut: true, error: "timed out", kind: "timeout", noExternalEffects: true, killedUsage: cumulative(11) })],
  ])("%s: the attempt after it is n/a on the same thread, the one after that is a delta again", async (_name, first) => {
    const { state, rows, wakes } = await resumedRun(
      (n) => {
        if (n === 0) return first();
        return n === 1 ? cumulative(17, FAILED) : cumulative(23);
      },
      { baseline: S0_BASELINE },
    );
    // The killed attempt itself keeps the usage it printed (6); a throw printed none.
    expect(wakes.map((w) => w.output_tokens)).toEqual([_name === "a timeout" ? 6 : undefined, undefined, 6]);
    expect(rows.map((r) => r.outputTokens)).toEqual(wakes.map((w) => w.output_tokens));
    expect(rows[1]).not.toHaveProperty("outputTokens");
    expect(state.output_tokens).toBe(_name === "a timeout" ? 17 : 11);
  });

  it("a state without usage_baselines loads; its first Codex resume is n/a and sets the baseline", async () => {
    const { state, wakes } = await resumedRun((n) => (n === 0 ? cumulative(11, FAILED) : cumulative(17)), {});
    expect(wakes.map((w) => w.output_tokens)).toEqual([undefined, 6]);
    expect(state.output_tokens).toBe(11);
    expect(state.usage_baselines?.["fe-member"]).toMatchObject({ output_tokens: 17 });
  });

  it("fresh Codex attempts report their raw counts and store the baseline for the thread", async () => {
    const { state, rows } = await failThenDone("codex", { sessionId: "T-fresh", sessionCumulative: true });
    expect(state.wakes.every((w) => w.output_tokens === 3)).toBe(true);
    expect(rows.every((r) => r.outputTokens === 3)).toBe(true);
    expect(state.output_tokens).toBe(3 * state.wakes.length);
    expect(state.usage_baselines?.lead).toMatchObject({ thread_id: "T-fresh", output_tokens: 3 });
  });

  it("bad usage cannot fail a wake: out-of-range numbers are absent, not 0", async () => {
    const { state, wakes } = await resumedRun((n) => (n === 0 ? cumulative(11, { ...FAILED, outputTokens: Number.NaN }) : cumulative(17)), { baseline: S0_BASELINE });
    expect(wakes[0]!.output_tokens).toBeUndefined();
    expect(state.end_reason).toBe("done");
  });
});

describe("usage normalization: fallback and cancel (#264)", () => {
  it("a Codex fallback attempt reports one usage in state and metrics, with its baseline under the fallback's own key", async () => {
    env = makeEnv();
    const project = env.project();
    project.agents.lead!.runtime = "claude-code";
    project.agents.lead!.fallback = [{ runtime: "codex", model: "gpt-5" }];
    const runDir = path.join(project.paths.runs, "run-a");
    const task = prepareTask({ text: "go", cwd: env.root, runDir });
    const seen: string[] = [];
    const invoker: Invoker = async (i) => {
      seen.push(i.agent.runtime as string);
      if (i.agent.runtime !== "codex") return result({ ok: false, exitCode: 1, error: "limit", kind: "rate_limit", ...usage });
      write(path.join(outboxDir(i.project, "lead"), "done.md"), `---\nto: lead\ntype: done\nsubject: s\noutcome: completed\n---\n\n${FULL_DONE}\n`);
      return result({ sessionId: "T-fb", sessionCumulative: true, inputTokens: 700, cacheReadTokens: 70, outputTokens: 7 });
    };
    await runTeam({ project, task, runDir, invoker, log: () => {}, sleep: async () => {} });
    const state = loadRunState(runDir);
    const rows = readWakeMetricsForRun(runDir, { knownRounds: new Set(state.wakes.map((w) => w.round)), runId: state.run_id }).rows;
    expect(seen).toEqual(["claude-code", "codex"]);
    const wake = state.wakes.find((w) => w.runtime === "codex")!;
    const row = rows.find((r) => r.runtime === "codex")!;
    expect(wake.output_tokens).toBe(7);
    expect(row.outputTokens).toBe(7);
    expect(row.cacheReadTokens).toBe(70);
    // The run total is the sum of the attempts: claude's failed attempt (3) plus codex's (7).
    expect(state.output_tokens).toBe(10);
    expect(state.wakes.reduce((n, w) => n + (w.output_tokens ?? 0), 0)).toBe(10);
    // Only the Codex candidate has a baseline, under its own session key.
    expect(Object.keys(state.usage_baselines ?? {})).toEqual(["lead@codex/gpt-5"]);
    expect(state.usage_baselines?.["lead@codex/gpt-5"]).toMatchObject({ thread_id: "T-fb", output_tokens: 7, input_tokens: 700, cache_read_tokens: 70 });
    expect(state.usage_baselines?.["lead@codex/gpt-5"]).not.toHaveProperty("stale");
  });

  it("a cancelled resumed Codex attempt leaves its baseline stale and counts killedUsage once in state and metrics", async () => {
    const ctl = new AbortController();
    const { state, rows, wakes } = await resumedRun(
      () => {
        ctl.abort();
        return cumulative(11, { ok: false, exitCode: null, timedOut: false, error: "cancelled", killedUsage: cumulative(11) });
      },
      { baseline: S0_BASELINE, signal: ctl.signal },
    );
    expect(state.usage_baselines?.["fe-member"]).toMatchObject({ thread_id: THREAD, output_tokens: 5, stale: true });
    // Without a chain the call is retried after the cancel; the stale baseline makes those retries n/a, so 6 is counted once.
    expect(wakes[0]!.output_tokens).toBe(6);
    expect(wakes.slice(1).every((w) => w.output_tokens === undefined)).toBe(true);
    expect(rows.map((r) => r.outputTokens)).toEqual(wakes.map((w) => w.output_tokens));
    expect(state.output_tokens).toBe(11);
  });
});

describe("baseline trust after a signal kill and after an older binary (#264 review)", () => {
  const OLDER_WAKE = { round: 1, agent: "older-binary", at: "2026-12-15T00:00:00.000Z", duration_ms: 1, ok: true, handling: [] };
  const turn = (n: number) => JSON.stringify({ type: "turn.completed", usage: { input_tokens: n * 100, cached_input_tokens: n * 10, cache_write_input_tokens: 0, output_tokens: n } });

  it("a real child killed by SIGKILL after printing usage is counted once and leaves the baseline stale", async () => {
    const { state, rows, wakes } = await resumedRun(
      async (n) => {
        if (n > 0) return cumulative(17);
        const script = `process.stdout.write(${JSON.stringify(`${JSON.stringify({ type: "thread.started", thread_id: THREAD })}\n${turn(11)}\n`)}); setTimeout(() => process.kill(process.pid, "SIGKILL"), 50);`;
        const res = await runInvocation({ ...invocation("codex"), cmd: process.execPath, args: ["-e", script], cwd: env!.root }, { timeoutSec: 10, logDir: path.join(env!.root, "logs") });
        expect(res).toMatchObject({ ok: false, exitCode: null });
        return res;
      },
      { baseline: S0_BASELINE },
    );
    expect(wakes.map((w) => w.output_tokens)).toEqual([6, undefined]);
    expect(rows.map((r) => r.outputTokens)).toEqual([6, undefined]);
    expect(rows[1]).not.toHaveProperty("outputTokens");
    expect(state.output_tokens).toBe(11);
    expect(state.usage_baselines?.["fe-member"]).toEqual({ thread_id: THREAD, input_tokens: 1700, output_tokens: 17, cache_read_tokens: 170 });
  }, 30_000);

  it("a wake an older binary added is not counted twice: the next resume is n/a, the one after is a delta", async () => {
    const { state, rows, wakes } = await resumedRun((n) => (n === 0 ? cumulative(17, FAILED) : cumulative(23)), {
      baseline: S0_BASELINE,
      edit: (s) => s.wakes.push(OLDER_WAKE), // usage_wakes still says 0
    });
    expect(wakes.map((w) => w.output_tokens)).toEqual([undefined, 6]);
    expect(rows.map((r) => r.outputTokens)).toEqual([undefined, 6]);
    expect(state.output_tokens).toBe(11);
    expect(state.usage_baselines?.["fe-member"]).toMatchObject({ output_tokens: 23 });
    expect(state.usage_baselines?.["fe-member"]?.stale).toBeUndefined();
    expect(state.usage_wakes).toBe(state.wakes.length);
  });

  it("an older binary that left only `active`: that agent's keys are n/a; other agents, even sharing a prefix, keep their baseline", async () => {
    const fresh = { thread_id: "T-x", output_tokens: 9 };
    const { state, wakes } = await resumedRun((n) => (n === 0 ? cumulative(11, FAILED) : cumulative(17)), {
      baseline: { ...S0_BASELINE, "fe-member@other": { ...S0_BASELINE["fe-member"]! }, fe: fresh, "fe-member-2": fresh, "fe-memberx@m": fresh },
      active: { "fe-member": { round: 1, since: new Date().toISOString(), handling: [] } },
    });
    expect(wakes.map((w) => w.output_tokens)).toEqual([undefined, 6]);
    expect(state.usage_baselines?.["fe-member@other"]).toMatchObject({ stale: true });
    for (const k of ["fe", "fe-member-2", "fe-memberx@m"]) expect(state.usage_baselines?.[k]).toEqual(fresh);
  });

  it("guard: a stop and resume by this version alone keeps the delta", async () => {
    const { state, wakes } = await resumedRun((n) => (n === 0 ? cumulative(11, FAILED) : cumulative(17)), { baseline: S0_BASELINE });
    expect(wakes.map((w) => w.output_tokens)).toEqual([6, 6]);
    expect(state.usage_wakes).toBe(state.wakes.length);
  });

  it.each([
    ["missing", (s: RunState) => void delete s.usage_wakes],
    [
      "malformed",
      (s: RunState) => {
        (s as unknown as Record<string, unknown>).usage_wakes = "many";
      },
    ],
  ])("a %s usage_wakes loads; the first Codex resume is n/a", async (_n, edit) => {
    const { wakes } = await resumedRun((n) => (n === 0 ? cumulative(11, FAILED) : cumulative(17)), { baseline: S0_BASELINE, edit });
    expect(wakes.map((w) => w.output_tokens)).toEqual([undefined, 6]);
  });

  it("the stream and the one-shot parser both leave output absent when the last turn has none", () => {
    const withOut = { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 11 } };
    const later = { type: "turn.completed", usage: { input_tokens: 300, cached_input_tokens: 30 } };
    const parsed = parseBoth(invocation("codex"), [{ type: "thread.started", thread_id: "t" }, withOut, later]);
    expect(parsed.outputTokens).toBeUndefined();
    expect(parsed.inputTokens).toBe(270);
  });
});

describe("usage_baselines in state.json", () => {
  const load = (raw: unknown) => {
    env = makeEnv();
    const runDir = path.join(env.root, "run-s");
    fs.mkdirSync(runDir, { recursive: true });
    saveRunState(runDir, { ...newRunState({ run_id: "run-s", project: "p" }), usage_baselines: raw as RunState["usage_baselines"] });
    return loadRunState(runDir);
  };

  it("survives save and load with every field, including stale", () => {
    const entry = { thread_id: "t", input_tokens: 1, output_tokens: 2, cache_read_tokens: 3, cache_write_tokens: 4, stale: true as const };
    expect(load({ lead: entry }).usage_baselines).toEqual({ lead: entry });
  });

  it("drops a malformed entry and still loads the run", () => {
    const s = load({ good: { thread_id: "t", output_tokens: 2 }, bad1: { thread_id: "", output_tokens: 2 }, bad2: { thread_id: "t", output_tokens: -1 }, bad3: "x" });
    expect(s.usage_baselines).toEqual({ good: { thread_id: "t", output_tokens: 2 } });
    expect(load([1]).usage_baselines).toBeUndefined();
  });
});
