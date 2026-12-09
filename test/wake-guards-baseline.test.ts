import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { loadEvalRuns } from "../src/eval-metrics.js";
import { aggregateWakeMetrics, type WakeEvalReport } from "../src/eval-wakes.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { readWakeMetricsForRun } from "../src/wake-metrics-read.js";
import { setDuplicateRejectionForTest } from "../src/wake-skip.js";
import { FULL_DONE, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };

/** Distinct long bodies so W0 never trips T16; W1 reuses FE_TASK on purpose. */
const FE_TASK = "implement the demo-shaped feature work for fe-member carefully xx";
const QA_TASK = "review the demo-shaped change set for qa-member carefully xx";

let env: TestEnv;

afterEach(() => {
  setDuplicateRejectionForTest(undefined);
  env?.cleanup();
});

function outboxTask(project: ReturnType<TestEnv["project"]>, from: string, to: string, body: string, file?: string) {
  write(
    path.join(outboxDir(project, from), file ?? `t-${Math.random().toString(16).slice(2)}.md`),
    `---\nto: ${to}\ntype: task\nsubject: job\n---\n\n${withSections("task", body)}\n`,
  );
}

function outboxReply(project: ReturnType<TestEnv["project"]>, from: string, to: string, body: string) {
  write(
    path.join(outboxDir(project, from), `r-${Math.random().toString(16).slice(2)}.md`),
    `---\nto: ${to}\ntype: reply\nsubject: done\n---\n\n${withSections("reply", body)}\n`,
  );
}

function outboxDone(project: ReturnType<TestEnv["project"]>) {
  write(
    path.join(outboxDir(project, "lead"), "done.md"),
    `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
  );
}

function countByRole(calls: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of calls) out[name] = (out[name] ?? 0) + 1;
  return out;
}

function reportForRun(runDir: string): WakeEvalReport {
  const project = env.project();
  const loaded = loadEvalRuns(project.paths.runs, project.lead, project);
  const id = loadRunState(runDir).run_id;
  const run = loaded.runs.find((r) => r.id === id || r.runDir === runDir);
  expect(run, `finished eval run for ${id}`).toBeDefined();
  return aggregateWakeMetrics({ runs: [run!], skipped: loaded.skipped, inFlight: loaded.inFlight });
}

type Workload = "W0" | "W1";

interface RunOutcome {
  endReason: string;
  calls: string[];
  byRole: Record<string, number>;
  report: WakeEvalReport;
  executionRows: number;
  skipRows: number;
  skipReasons: string[];
  earlierValues: Array<string | undefined>;
  /** Aggregate JSON fields the handoff must quote (not literal CLI stdout). */
  json: {
    totalWakes: number;
    skips: WakeEvalReport["skips"];
  };
}

/**
 * Shared demo-shaped scripted fixture (spec 33 §4 W0/W1).
 * W0: lead → fe → lead → qa → lead(done) = 5 wakes.
 * W1: after fe's first reply, lead re-sends the exact same FE task, then continues to qa.
 */
async function runWorkload(workload: Workload, rejectDuplicates: boolean): Promise<RunOutcome> {
  env = makeEnv();
  setDuplicateRejectionForTest(rejectDuplicates);
  const runDir = path.join(
    env.project().paths.runs,
    `baseline-${workload}-${rejectDuplicates ? "on" : "off"}`,
  );
  const calls: string[] = [];
  let leadN = 0;
  let feN = 0;
  let qaN = 0;

  const summary = await runTeam({
    project: env.project(),
    task: prepareTask({ text: "go", cwd: env.root, runDir }),
    runDir,
    invoker: async (i) => {
      calls.push(i.agent.name);
      if (calls.length > 20) {
        throw new Error(`unexpected invocation #${calls.length}: ${calls.join(",")}`);
      }
      if (i.agent.name === "lead") {
        leadN++;
        if (leadN === 1) {
          outboxTask(i.project, "lead", "fe-member", FE_TASK, "fe-task.md");
          return OK;
        }
        if (workload === "W1" && leadN === 2) {
          outboxTask(i.project, "lead", "fe-member", FE_TASK, "fe-task-again.md");
          return OK;
        }
        const qaAt = workload === "W0" ? 2 : 3;
        const doneAt = workload === "W0" ? 3 : 4;
        if (leadN === qaAt) {
          outboxTask(i.project, "lead", "qa-member", QA_TASK, "qa-task.md");
          return OK;
        }
        if (leadN === doneAt) {
          outboxDone(i.project);
          return OK;
        }
        throw new Error(`unexpected lead wake #${leadN} for ${workload}`);
      }
      if (i.agent.name === "fe-member") {
        feN++;
        const maxFe = workload === "W1" && !rejectDuplicates ? 2 : 1;
        if (feN > maxFe) throw new Error(`fe-member woken too often (${feN}) under ${workload} reject=${rejectDuplicates}`);
        outboxReply(i.project, "fe-member", "lead", `fe-member finished pass ${feN} of the assigned work`);
        return OK;
      }
      if (i.agent.name === "qa-member") {
        qaN++;
        if (qaN > 1) throw new Error(`qa-member woken too often (${qaN})`);
        outboxReply(i.project, "qa-member", "lead", "qa-member finished the assigned review pass");
        return OK;
      }
      throw new Error(`unexpected agent ${i.agent.name}`);
    },
    log: () => {},
    sleep: async () => {},
  });

  const metrics = readWakeMetricsForRun(runDir);
  const report = reportForRun(runDir);
  return {
    endReason: summary.endReason,
    calls,
    byRole: countByRole(calls),
    report,
    executionRows: metrics.rows.length,
    skipRows: metrics.skips.length,
    skipReasons: metrics.skips.map((s) => s.reason),
    earlierValues: metrics.skips.map((s) => s.earlier),
    json: { totalWakes: report.totalWakes, skips: report.skips },
  };
}

describe("wake-guards baseline comparison (spec 33 §4 / #210 AC7)", () => {
  it("production surface cannot disable duplicate rejection via args, env, or settings", () => {
    // Module seam only — no CLI flag, env var, or project.yaml key reads this toggle.
    const mailbox = fs.readFileSync(new URL("../src/mailbox.ts", import.meta.url), "utf8");
    const wakeSkip = fs.readFileSync(new URL("../src/wake-skip.ts", import.meta.url), "utf8");
    const schema = fs.readFileSync(new URL("../src/schema.ts", import.meta.url), "utf8");
    const cli = fs.readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    expect(wakeSkip).toMatch(/export function setDuplicateRejectionForTest/);
    expect(mailbox).toMatch(/isDuplicateRejectionEnabled\(\)/);
    expect(schema).not.toMatch(/duplicateRejection|duplicate_rejection|rejectDuplicates/i);
    expect(cli).not.toMatch(/duplicateRejection|duplicate_rejection|rejectDuplicates|setDuplicateRejectionForTest/i);
    expect(mailbox).not.toMatch(/process\.env\.[A-Z0-9_]*DUPLICATE/);
    expect(wakeSkip).not.toMatch(/process\.env/);
  });

  it("W0 demo-shaped: on and off both complete with 5 executed wakes and zero skips", async () => {
    const on = await runWorkload("W0", true);
    expect(on.endReason).toBe("done");
    expect(on.calls).toEqual(["lead", "fe-member", "lead", "qa-member", "lead"]);
    expect(on.byRole).toEqual({ lead: 3, "fe-member": 1, "qa-member": 1 });
    expect(on.json.totalWakes).toBe(5);
    expect(on.json.skips).toEqual({
      total: 0,
      byReason: { "no-actionable-work": 0, "already-running": 0, "already-processed": 0 },
    });
    expect(on.executionRows).toBe(5);
    expect(on.skipRows).toBe(0);
    expect(on.report.durationMs.n).toBe(5);

    env.cleanup();
    const off = await runWorkload("W0", false);
    expect(off.endReason).toBe("done");
    expect(off.calls).toEqual(["lead", "fe-member", "lead", "qa-member", "lead"]);
    expect(off.byRole).toEqual({ lead: 3, "fe-member": 1, "qa-member": 1 });
    expect(off.json.totalWakes).toBe(5);
    expect(off.json.skips.total).toBe(0);
    expect(off.executionRows).toBe(5);
    expect(off.skipRows).toBe(0);

    // Measured counts for the handoff (aggregate JSON path = eval wakes --json).
    console.log(
      JSON.stringify({
        W0_on: { ...on.json, byRole: on.byRole, calls: on.calls },
        W0_off: { ...off.json, byRole: off.byRole, calls: off.calls },
      }),
    );
  });

  it("W1 deliberate exact redelivery: on skips once; off delivers the repeat to the member", async () => {
    const on = await runWorkload("W1", true);
    expect(on.endReason).toBe("done");
    // Rejection notice wakes lead once between the duplicate attempt and the qa task.
    expect(on.calls).toEqual(["lead", "fe-member", "lead", "lead", "qa-member", "lead"]);
    expect(on.byRole["fe-member"]).toBe(1);
    expect(on.byRole.lead).toBe(4);
    expect(on.byRole["qa-member"]).toBe(1);
    expect(on.json.totalWakes).toBe(6);
    expect(on.json.skips.total).toBe(1);
    expect(on.json.skips.byReason["already-processed"]).toBe(1);
    expect(on.skipReasons).toEqual(["already-processed"]);
    expect(on.earlierValues).toEqual(["read"]);
    expect(on.executionRows).toBe(6);
    expect(on.skipRows).toBe(1);
    expect(on.report.durationMs.n).toBe(6);
    expect(on.report.durationMs.n + on.json.skips.total).toBe(on.executionRows + on.skipRows);

    env.cleanup();
    const off = await runWorkload("W1", false);
    expect(off.endReason).toBe("done");
    // Repeat reaches fe-member; its second reply wakes lead (no rejection notice).
    expect(off.calls).toEqual(["lead", "fe-member", "lead", "fe-member", "lead", "qa-member", "lead"]);
    expect(off.byRole["fe-member"]).toBe(2);
    expect(off.byRole.lead).toBe(4);
    expect(off.byRole["qa-member"]).toBe(1);
    expect(off.json.totalWakes).toBe(7);
    expect(off.json.skips.total).toBe(0);
    expect(off.executionRows).toBe(7);
    expect(off.skipRows).toBe(0);
    expect(off.json.totalWakes - on.json.totalWakes).toBe(1);

    console.log(
      JSON.stringify({
        W1_on: { ...on.json, byRole: on.byRole, calls: on.calls, earlier: on.earlierValues },
        W1_off: { ...off.json, byRole: off.byRole, calls: off.calls },
        delta_totalWakes_off_minus_on: off.json.totalWakes - on.json.totalWakes,
      }),
    );
  });
});
