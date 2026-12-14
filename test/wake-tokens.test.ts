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
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { readWakeMetricsForRun } from "../src/wake-metrics-read.js";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { FULL_DONE, makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv | undefined;
afterEach(() => {
  env?.cleanup();
  env = undefined;
});

// Real records captured 2026-12-14 (trivial prompt). Claude Code 2.1.346 result event, codex-cli 0.177.3 `exec --json`.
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
    expect(parsed.sessionCumulative).toBeUndefined();
  });

  it("sums over turn.completed events, also on failure", () => {
    const parsed = parseBoth(invocation("codex"), [CODEX_TURN, CODEX_TURN, { type: "turn.failed", error: { message: "x" } }], 1);
    expect(parsed).toMatchObject({ ok: false, inputTokens: 14954, cacheReadTokens: 25856, outputTokens: 10 });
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

  it("records cache writes as reported, without subtracting them from input", () => {
    const turn = { type: "turn.completed", usage: { ...CODEX_TURN.usage, cache_write_input_tokens: 40 } };
    expect(parseBoth(invocation("codex"), [turn, turn])).toMatchObject({ inputTokens: 14954, cacheWriteTokens: 80 });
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

  it("flags a resumed session, whose counts may include earlier invocations", () => {
    expect(parseBoth(invocation("codex", "t-1"), [CODEX_TURN]).sessionCumulative).toBe(true);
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

  it("writes no token fields for a session-cumulative result", async () => {
    const { rows } = await failThenDone("codex", { sessionCumulative: true });
    for (const row of rows) {
      for (const key of Object.keys(usage)) expect(row).not.toHaveProperty(key);
    }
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
    const script = `process.stdout.write(${JSON.stringify(`${JSON.stringify(CODEX_TURN)}\n`)}); setInterval(() => {}, 1000);`;
    const read = vi.spyOn(fs, "readFileSync");
    try {
      const res = await runInvocation({ ...inv, cmd: process.execPath, args: ["-e", script], cwd: env.root }, { timeoutSec: 3, logDir: path.join(env.root, "logs") });
      expect(res).toMatchObject({ timedOut: true, killedUsage: { inputTokens: 7477, outputTokens: 5, cacheReadTokens: 12928, cacheWriteTokens: 0 } });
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

  it("reaches the wake-metrics row and not state.json", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-a");
    const task = prepareTask({ text: "go", cwd: env.root, runDir });
    let calls = 0;
    const invoker: Invoker = async (i) => {
      if (calls++ === 0) return result({ ok: false, exitCode: null, timedOut: true, error: "timed out", kind: "timeout", killedUsage: usage });
      write(path.join(outboxDir(i.project, "lead"), "done.md"), `---\nto: lead\ntype: done\nsubject: s\noutcome: completed\n---\n\n${FULL_DONE}\n`);
      return result({});
    };
    await runTeam({ project, task, runDir, invoker, log: () => {}, sleep: async () => {} });
    const state = loadRunState(runDir);
    const rows = readWakeMetricsForRun(runDir, { knownRounds: new Set(state.wakes.map((w) => w.round)), runId: state.run_id }).rows;
    expect(rows[0]).toMatchObject(usage);
    expect(state.output_tokens).toBe(0);
    expect(state.cache_read_tokens).toBe(0);
  });
});
