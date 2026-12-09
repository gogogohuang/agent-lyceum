/**
 * #213 S3 — Context Resolver measurement: wake-metrics field, eval aggregates, off/on fixture.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WakeResult } from "../src/adapters/index.js";
import { contextItemBytes } from "../src/context-select.js";
import { setContextGitRunnerForTest } from "../src/context-resolve.js";
import { runTeam } from "../src/dispatcher.js";
import type { EvalRun } from "../src/eval-metrics.js";
import { loadEvalRuns } from "../src/eval-metrics.js";
import { aggregateWakeMetrics, formatWakes } from "../src/eval-wakes.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import {
  buildWakeMetricRow,
  WAKE_METRICS_FILE,
  type ContextResolutionMetric,
  type WakeMetricRow,
} from "../src/wake-metrics.js";
import { parseWakeMetricRow, readWakeMetricsForRun } from "../src/wake-metrics-read.js";
import { FULL_DONE, initGitRepo, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };

let env: TestEnv;
let tmp: string | undefined;

afterEach(() => {
  setContextGitRunnerForTest(undefined);
  env?.cleanup();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function send(
  project: ReturnType<TestEnv["project"]>,
  from: string,
  to: string,
  type: string,
  subject: string,
): void {
  write(
    path.join(outboxDir(project, from), `${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}.md`),
    `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}---\n\n${type === "done" ? FULL_DONE : withSections(type, subject)}\n`,
  );
}

function rawMetrics(runDir: string): string {
  const file = path.join(runDir, WAKE_METRICS_FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function parsedWakeRows(runDir: string): WakeMetricRow[] {
  return readWakeMetricsForRun(runDir, { knownRounds: undefined }).rows;
}

function reportFor(runDir: string) {
  const project = env.project();
  const loaded = loadEvalRuns(project.paths.runs, project.lead, project);
  const id = loadRunState(runDir).run_id;
  const run = loaded.runs.find((r) => r.id === id || r.runDir === runDir);
  expect(run, `finished eval run for ${id}`).toBeDefined();
  return aggregateWakeMetrics({ runs: [run!], skipped: loaded.skipped, inFlight: loaded.inFlight });
}

function mkSyntheticRun(id: string, rounds: number[], rows: string): EvalRun {
  tmp = tmp ?? fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-crm-"));
  const runDir = path.join(tmp, id);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, WAKE_METRICS_FILE), rows);
  return {
    id,
    clean: true,
    rounds: rounds.length,
    outputTokens: 0,
    wakes: rounds.length,
    failedWakes: 0,
    playbook: "unknown",
    runDir,
    wakeRounds: rounds.map((round) => ({ round, interrupted: false })),
  };
}

const resolution = (over: Partial<ContextResolutionMetric> = {}): ContextResolutionMetric => ({
  providers: over.providers ?? [
    { provider: "repository", outcome: "resolved", durationMs: 3 },
  ],
  factBytes: over.factBytes ?? 42,
});

describe("buildWakeMetricRow contextResolution", () => {
  it("omits the field when not provided (legacy byte shape)", () => {
    const row = buildWakeMetricRow({
      runId: "r",
      round: 1,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 1,
      ok: true,
    });
    expect(row).not.toHaveProperty("contextResolution");
    expect(JSON.stringify(row)).not.toContain("contextResolution");
    expect(JSON.stringify(row)).not.toContain("cache");
  });

  it("includes providers + factBytes and never invents cache fields", () => {
    const row = buildWakeMetricRow({
      runId: "r",
      round: 1,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 1,
      ok: true,
      contextResolution: resolution({ factBytes: 0 }),
    });
    expect(row.contextResolution).toEqual({
      providers: [{ provider: "repository", outcome: "resolved", durationMs: 3 }],
      factBytes: 0,
    });
    expect(row.contextResolution).not.toHaveProperty("cacheHit");
    expect(row.contextResolution).not.toHaveProperty("cacheMiss");
  });
});

describe("parseWakeMetricRow contextResolution", () => {
  it("keeps old rows without the field and accepts a well-formed field", () => {
    const legacy = buildWakeMetricRow({
      runId: "old",
      round: 1,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 1,
      ok: true,
    });
    expect(parseWakeMetricRow(legacy)).toEqual(legacy);

    const withField = buildWakeMetricRow({
      runId: "new",
      round: 2,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 2,
      ok: true,
      contextResolution: resolution({
        providers: [
          { provider: "repository", outcome: "unavailable", durationMs: 1 },
          { provider: "repository", outcome: "ambiguous", durationMs: 2 },
        ],
        factBytes: 0,
      }),
    });
    expect(parseWakeMetricRow(withField)).toEqual(withField);
  });

  it("rejects a malformed contextResolution object", () => {
    const base = buildWakeMetricRow({
      runId: "bad",
      round: 1,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 1,
      ok: true,
    });
    expect(
      parseWakeMetricRow({
        ...base,
        contextResolution: { providers: "nope", factBytes: 1 },
      }),
    ).toBeUndefined();
    expect(
      parseWakeMetricRow({
        ...base,
        contextResolution: {
          providers: [{ provider: "repository", outcome: "maybe", durationMs: 1 }],
          factBytes: 0,
        },
      }),
    ).toBeUndefined();
  });
});

describe("aggregateWakeMetrics contextResolution", () => {
  it("shows n/a when no row carries the field; aggregates when present", () => {
    const legacy = mkSyntheticRun(
      "legacy",
      [1],
      `${JSON.stringify(
        buildWakeMetricRow({
          runId: "legacy",
          round: 1,
          agentId: "lead",
          reason: "init",
          attempt: 0,
          durationMs: 1,
          ok: true,
        }),
      )}\n`,
    );
    const zero = aggregateWakeMetrics({ runs: [legacy], skipped: 0, inFlight: 0 });
    expect(zero.contextResolution.wakesWithResolution).toBe(0);
    expect(zero.contextResolution.factBytes).toEqual({ total: null, average: null, n: 0 });
    expect(zero.contextResolution.providerDurationMs).toEqual({ total: null, average: null, n: 0 });
    expect(zero.contextResolution.toolCalls).toBeNull();
    expect(zero.contextResolution.llmInferences).toBeNull();
    const zeroText = formatWakes(zero);
    expect(zeroText).toMatch(/contextResolution\s+n\/a/);
    expect(zeroText).toMatch(/toolCalls=n\/a/);
    expect(zeroText).toMatch(/llmInferences=n\/a/);

    const enabled = mkSyntheticRun(
      "on",
      [1, 2],
      `${JSON.stringify(
        buildWakeMetricRow({
          runId: "on",
          round: 1,
          agentId: "lead",
          reason: "init",
          attempt: 0,
          durationMs: 10,
          ok: true,
          contextResolution: resolution({
            providers: [{ provider: "repository", outcome: "resolved", durationMs: 4 }],
            factBytes: 100,
          }),
        }),
      )}\n${JSON.stringify(
        buildWakeMetricRow({
          runId: "on",
          round: 2,
          agentId: "lead",
          reason: "mail:task",
          attempt: 0,
          durationMs: 20,
          ok: true,
          contextResolution: resolution({
            providers: [{ provider: "repository", outcome: "unavailable", durationMs: 6 }],
            factBytes: 0,
          }),
        }),
      )}\n`,
    );
    const report = aggregateWakeMetrics({ runs: [enabled], skipped: 0, inFlight: 0 });
    expect(report.contextResolution.wakesWithResolution).toBe(2);
    expect(report.contextResolution.factBytes).toEqual({ total: 100, average: 50, n: 2 });
    expect(report.contextResolution.providerDurationMs).toEqual({ total: 10, average: 5, n: 2 });
    expect(report.contextResolution.outcomesByProvider.repository).toEqual({
      resolved: 1,
      unavailable: 1,
      ambiguous: 0,
    });
    const text = formatWakes(report);
    expect(text).toContain("contextResolution  wakesWithResolution=2");
    expect(text).toContain("repository  resolved=1  unavailable=1  ambiguous=0");
    expect(JSON.parse(JSON.stringify(report)).contextResolution.factBytes.total).toBe(100);
  });
});

describe("fake-invoker off/on context resolution fixture", () => {
  it("off rows omit the field; on rows record outcome/bytes; non-git is unavailable; resume does not double-count; secrets stay out of jsonl", async () => {
    env = makeEnv();
    initGitRepo(env.repo);

    const SECRET = "https://user:s3cret-token@github.com/acme/widgets.git";
    setContextGitRunnerForTest((cwd, args) => {
      if (args[0] === "rev-parse") {
        // Non-git workspace path used for the dedicated unavailable probe.
        if (cwd.includes("not-a-git-workspace")) return { ok: false };
        return { ok: true, stdout: "true" };
      }
      if (args[0] === "remote" && args[1] === "get-url") {
        return { ok: true, stdout: SECRET };
      }
      return { ok: false };
    });

    // --- feature off ---
    const offDir = path.join(env.project().paths.runs, "ctx-off");
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "go", cwd: env.root, runDir: offDir }),
      runDir: offDir,
      log: () => {},
      invoker: async (i) => {
        expect(i.userPrompt).not.toContain("environment_facts");
        send(i.project, "lead", "lead", "done", "off");
        return OK;
      },
    });
    const offRows = parsedWakeRows(offDir);
    expect(offRows.length).toBeGreaterThan(0);
    for (const row of offRows) {
      expect(row).not.toHaveProperty("contextResolution");
    }
    const offReport = reportFor(offDir);
    expect(offReport.contextResolution.wakesWithResolution).toBe(0);
    expect(formatWakes(offReport)).toMatch(/contextResolution\s+n\/a/);

    // --- feature on (resolved with credentials in remote) ---
    env.editProjectYaml((t) =>
      t.replace("wake_timeout_sec: 600", 'wake_timeout_sec: 600\n  context_providers: ["repository"]'),
    );
    const onDir = path.join(env.project().paths.runs, "ctx-on");
    let firstPrompt = "";
    const FAIL: WakeResult = { ok: false, text: "", exitCode: 1, timedOut: false, error: "boom" };
    // lead → fe-member → lead(done): several wakes, each resolves once.
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "go", cwd: env.root, runDir: onDir }),
      runDir: onDir,
      log: () => {},
      invoker: async (i) => {
        if (!firstPrompt && i.agent.name === "lead") firstPrompt = i.userPrompt;
        expect(i.userPrompt).toContain("<environment_facts>");
        expect(i.userPrompt).toContain("repository: github.com/acme/widgets");
        expect(i.userPrompt).not.toContain("s3cret-token");
        expect(i.userPrompt).not.toContain("user:s3cret");
        if (i.agent.name === "lead") {
          if (i.userPrompt.includes("fe finished")) {
            send(i.project, "lead", "lead", "done", "on");
            return OK;
          }
          send(i.project, "lead", "fe-member", "task", "job");
          return OK;
        }
        send(i.project, "fe-member", "lead", "reply", "fe finished");
        return OK;
      },
    });
    const onRaw = rawMetrics(onDir);
    expect(onRaw).not.toContain("s3cret-token");
    expect(onRaw).not.toContain("user:s3cret");
    expect(onRaw).not.toMatch(/https:\/\/[^"\s]+@/);
    const onRows = parsedWakeRows(onDir);
    expect(onRows.length).toBeGreaterThanOrEqual(3);
    for (const row of onRows) {
      expect(row.contextResolution).toBeDefined();
      expect(row.contextResolution!.providers).toEqual([
        expect.objectContaining({
          provider: "repository",
          outcome: "resolved",
          durationMs: expect.any(Number),
        }),
      ]);
      expect(row.contextResolution).not.toHaveProperty("cacheHit");
      expect(row.contextResolution!.factBytes).toBeGreaterThan(0);
    }
    const factBlock = firstPrompt.match(/<environment_facts>[\s\S]*?<\/environment_facts>/)?.[0];
    expect(factBlock).toBeTruthy();
    expect(factBlock!).toContain("repository: github.com/acme/widgets");
    // Charged size = content UTF-8 + framingBytes (1) for the join newline before the block.
    const expectedFactBytes = Buffer.byteLength(factBlock!, "utf8") + 1;
    expect(onRows[0]!.contextResolution!.factBytes).toBe(expectedFactBytes);
    expect(
      contextItemBytes({
        id: "environment:repository",
        source: "project",
        content: factBlock!,
        required: false,
        priority: 1500,
        framingBytes: 1,
      }),
    ).toBe(expectedFactBytes);
    const onReport = reportFor(onDir);
    expect(onReport.contextResolution.wakesWithResolution).toBe(onRows.length);
    expect(onReport.contextResolution.outcomesByProvider.repository.resolved).toBe(onRows.length);
    expect(onReport.contextBytes.n).toBeGreaterThan(0);
    expect(onRows.every((r) => r.includedContext?.some((c) => c.id === "environment:repository"))).toBe(true);
    expect(offRows.every((r) => !r.includedContext?.some((c) => c.id === "environment:repository"))).toBe(true);

    // --- resume after a failed wake: new row, still one provider (no double-count) ---
    const resumeDir = path.join(env.project().paths.runs, "ctx-resume");
    let resumeLead = 0;
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "go", cwd: env.root, runDir: resumeDir }),
      runDir: resumeDir,
      log: () => {},
      invoker: async (i) => {
        if (i.agent.name !== "lead") return OK;
        resumeLead++;
        if (resumeLead === 1) return FAIL;
        send(i.project, "lead", "lead", "done", "after-fail");
        return OK;
      },
    });
    // First segment may end without done if retries exhaust; resume to finish.
    const beforeResume = parsedWakeRows(resumeDir);
    expect(beforeResume.length).toBeGreaterThan(0);
    await runTeam({
      project: env.project(),
      resume: loadRunState(resumeDir),
      runDir: resumeDir,
      log: () => {},
      invoker: async (i) => {
        if (i.agent.name === "lead") send(i.project, "lead", "lead", "done", "resume");
        return OK;
      },
    });
    const afterResume = parsedWakeRows(resumeDir);
    expect(afterResume.length).toBeGreaterThanOrEqual(beforeResume.length);
    for (const row of afterResume) {
      expect(row.contextResolution?.providers).toHaveLength(1);
    }
    const resumeReport = reportFor(resumeDir);
    expect(resumeReport.contextResolution.wakesWithResolution).toBe(afterResume.length);

    // --- non-git workspace → unavailable, wake still succeeds ---
    setContextGitRunnerForTest((_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: false };
      return { ok: false };
    });
    const unDir = path.join(env.project().paths.runs, "ctx-unavailable");
    const unSummary = await runTeam({
      project: env.project(),
      task: prepareTask({ text: "go", cwd: env.root, runDir: unDir }),
      runDir: unDir,
      log: () => {},
      invoker: async (i) => {
        expect(i.userPrompt).not.toContain("environment_facts");
        send(i.project, "lead", "lead", "done", "unavail");
        return OK;
      },
    });
    expect(unSummary.endReason).toBe("done");
    const unRows = parsedWakeRows(unDir);
    expect(unRows.length).toBeGreaterThan(0);
    for (const row of unRows) {
      expect(row.contextResolution?.providers[0]).toMatchObject({
        provider: "repository",
        outcome: "unavailable",
      });
      expect(row.contextResolution?.factBytes).toBe(0);
    }
  });
});
