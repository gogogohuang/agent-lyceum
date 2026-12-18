import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/index.js";
import type { ResolvedProject } from "../src/config.js";
import { runTeam } from "../src/dispatcher.js";
import { deliver, listUnread } from "../src/mailbox.js";
import { outboxDir, writePolicy } from "../src/policy.js";
import { buildSystemPrompt, buildUserPrompt, pickMessages } from "../src/prompt.js";
import { collectDrafts, priorFailedAttempts, redoUserPrompt } from "../src/redo.js";
import { bindRunProject, loadRunState, newRunState, saveRunState } from "../src/run-store.js";
import { buildStatusReport } from "../src/status.js";
import type { ErrorKind, FallbackEntry } from "../src/schema.js";
import { prepareTask } from "../src/task.js";
import { loadEvalRuns } from "../src/eval-metrics.js";
import { aggregateWakeMetrics } from "../src/eval-wakes.js";
import {
  buildWakeMetricRow,
  setWakeMetricsAttributionHook,
  setWakeMetricsClock,
  setWakeMetricsFaultHook,
  WAKE_METRICS_FILE,
  type WakeMetricRow,
} from "../src/wake-metrics.js";
import { readWakeMetricsForRun } from "../src/wake-metrics-read.js";
import { FULL_DONE, initGitRepo, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => {
  setWakeMetricsFaultHook(undefined);
  setWakeMetricsClock(undefined);
  setWakeMetricsAttributionHook(undefined);
  env?.cleanup();
});

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
const FAIL: WakeResult = { ok: false, text: "", exitCode: 1, timedOut: false, error: "boom" };
const fail = (kind: ErrorKind, error = `${kind} error`): WakeResult => ({ ...FAIL, error, kind });
const CANCELLED: WakeResult = { ok: false, text: "", exitCode: null, timedOut: false, cancelled: true, error: "cancelled" };
const BACKUP: FallbackEntry = { runtime: "claude-code", model: "backup" };

const send = (p: Parameters<typeof outboxDir>[0], from: string, to: string, subject: string, type = "reply") =>
  write(
    path.join(outboxDir(p, from), `${subject.replace(/\W+/g, "-")}-${Math.random().toString(16).slice(2)}.md`),
    `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}---\n\n${type === "done" ? FULL_DONE : withSections(type, `body of ${subject}`)}\n`,
  );

const done = (p: Parameters<typeof outboxDir>[0]) => send(p, "lead", "lead", "shipped", "done");

function readMetrics(runDir: string): WakeMetricRow[] {
  const file = path.join(runDir, WAKE_METRICS_FILE);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as WakeMetricRow);
}

function withFallback(project: ResolvedProject, chain: FallbackEntry[] = [BACKUP]): ResolvedProject {
  project.agents.lead!.fallback = chain;
  return project;
}

async function soloLead(invoker: Invoker, o: { project?: ResolvedProject; sleep?: (ms: number) => Promise<void> } = {}) {
  env = makeEnv();
  const project = o.project ?? env.project();
  const runDir = path.join(project.paths.runs, "run-a");
  const task = prepareTask({ text: "go", cwd: env.root, runDir });
  const s = await runTeam({ project, task, runDir, invoker, log: () => {}, sleep: o.sleep ?? (async () => {}) });
  return { s, runDir, project, bound: bindRunProject(env.project(), runDir, "run") };
}

describe("wake-metrics through RunSession", () => {
  it("writes a success row with reason init, context bytes matching the fake invoker prompts, and runtimeMs <= durationMs", async () => {
    let captured: WakeInput | undefined;
    const { s, runDir } = await soloLead(async (i) => {
      captured = i;
      done(i.project);
      return OK;
    });
    expect(s.endReason).toBe("done");
    const rows = readMetrics(runDir);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      kind: "wake",
      runId: loadRunState(runDir).run_id,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      outcome: "success",
    });
    expect(row.wakeId).toBe(`${row.runId}:1`);
    expect(row).not.toHaveProperty("cancelled");
    expect(row.runtimeMs).toBeDefined();
    expect(row.durationMs).toBeDefined();
    expect(row.runtimeMs!).toBeLessThanOrEqual(row.durationMs!);
    expect(row.contextBytes).toBe(Buffer.byteLength(captured!.systemPrompt, "utf8") + Buffer.byteLength(captured!.userPrompt, "utf8"));
    const sum = Object.values(row.contextSources!).reduce((a, b) => a + b, 0);
    expect(sum).toBe(row.contextBytes);
    // Parts join stays byte-identical to the string APIs.
    const p = captured!.project;
    const agent = p.agents.lead!;
    const unread = [{ meta: { from: "user", type: "task" as const }, body: "x" }]; // shape unused; compare builders on same project
    void unread;
    expect(captured!.systemPrompt).toBe(buildSystemPrompt(p, agent));
  });

  it("records failed, cancelled, invoker throw, and sandbox refusal (no runtimeMs)", async () => {
    // failure then success on retry
    {
      let n = 0;
      const { runDir } = await soloLead(async (i) => {
        if (++n === 1) return FAIL;
        done(i.project);
        return OK;
      });
      const rows = readMetrics(runDir);
      expect(rows.map((r) => [r.attempt, r.outcome, r.reason])).toEqual([
        [0, "failed", "init"],
        [1, "success", "retry"],
      ]);
      expect(rows[0]!.wakeId).not.toBe(rows[1]!.wakeId);
    }

    // cancelled
    {
      env?.cleanup();
      const ac = new AbortController();
      env = makeEnv();
      const project = env.project();
      const runDir = path.join(project.paths.runs, "run-a");
      const s = await runTeam({
        project,
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        signal: ac.signal,
        invoker: async () => {
          ac.abort();
          return CANCELLED;
        },
        log: () => {},
      });
      expect(s.endReason).toBe("cancelled");
      const row = readMetrics(runDir)[0]!;
      expect(row.outcome).toBe("failed");
      expect(row.cancelled).toBe(true);
    }

    // invoker throw
    {
      env?.cleanup();
      let n = 0;
      const { runDir } = await soloLead(async (i) => {
        if (++n === 1) throw new Error("invoker exploded");
        done(i.project);
        return OK;
      });
      const rows = readMetrics(runDir);
      expect(rows[0]).toMatchObject({ outcome: "failed", reason: "init" });
      expect(rows[0]!.runtimeMs).toBeDefined();
      expect(rows.some((r) => r.outcome === "success")).toBe(true);
    }

    // sandbox refusal on a member: no spawn, no runtimeMs
    {
      env?.cleanup();
      env = makeEnv();
      const project = env.project();
      project.agents["fe-member"]!.sandbox = { write: [env.home], network: [], localBinding: false, unixSockets: [] };
      const runDir = path.join(project.paths.runs, "run-a");
      let feSpawned = 0;
      const s = await runTeam({
        project,
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        invoker: async (i) => {
          if (i.agent.name === "lead") {
            send(i.project, "lead", "fe-member", "job", "task");
            return OK;
          }
          feSpawned++;
          return OK;
        },
        log: () => {},
      });
      expect(s.endReason).toBe("agent_failed");
      expect(feSpawned).toBe(0);
      const row = readMetrics(runDir).find((r) => r.agentId === "fe-member")!;
      expect(row.outcome).toBe("failed");
      expect(row).not.toHaveProperty("runtimeMs");
      expect(row).not.toHaveProperty("cancelled");
    }
  });

  it("labels fallback (including first call after cooldown) and keeps distinct wakeIds per attempt", async () => {
    env = makeEnv();
    const project = withFallback(env.project());
    const until = new Date(Date.now() + 60_000).toISOString();
    const runDir = path.join(project.paths.runs, "run-a");
    // Seed a cooldown so the primary is skipped and the backup is the first call.
    saveRunState(runDir, {
      ...newRunState({ run_id: "run-a", project: project.name, max_rounds: 20, pid: 1, task_summary: "t" }),
      cooldowns: { "claude-code/": { until, kind: "rate_limit" } },
    });
    // Deliver the user task ourselves so resume path has mail; then run as resume.
    const bound = bindRunProject(project, runDir, "run");
    deliver(bound, { from: "user", to: "lead", type: "task", subject: "go", body: "go" });
    const calls: string[] = [];
    await runTeam({
      project,
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        calls.push(`${i.agent.model ?? ""}`);
        if (i.agent.model !== "backup") return fail("rate_limit");
        done(i.project);
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    expect(calls[0]).toBe("backup");
    const rows = readMetrics(runDir);
    expect(rows[0]!.reason).toBe("fallback");
    expect(rows[0]!.attempt).toBe(0);
    expect(new Set(rows.map((r) => r.wakeId)).size).toBe(rows.length);
  });

});

describe("wake-metrics fallback retry reason", () => {
  it("marks the backup attempt as fallback (not retry) and the primary failure as init", async () => {
    env = makeEnv();
    const project = withFallback(env.project());
    const runDir = path.join(project.paths.runs, "run-a");
    await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      invoker: async (i) => {
        if (i.agent.model !== "backup") return fail("rate_limit");
        done(i.project);
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    const rows = readMetrics(runDir);
    expect(rows.map((r) => [r.attempt, r.reason, r.outcome])).toEqual([
      [0, "init", "failed"],
      [1, "fallback", "success"],
    ]);
    expect(rows[0]!.wakeId).not.toBe(rows[1]!.wakeId);
  });
});

describe("wake-metrics redo / follow_up / dispatcher_failure / tier", () => {
  it("labels redo after resume of a failed attempt, and does not rewrite earlier rows", async () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("max_rounds: 0", "max_rounds: 1"));
    const project = env.project();
    project.agents.lead!.resume = true;
    const runDir = path.join(project.paths.runs, "run-a");
    await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      invoker: async () => FAIL,
      log: () => {},
    });
    const first = readMetrics(runDir);
    expect(first).toHaveLength(1);
    expect(first[0]!.reason).toBe("init");

    env.editProjectYaml((t) => t.replace("max_rounds: 1", "max_rounds: 10"));
    await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        done(i.project);
        return OK;
      },
      log: () => {},
    });
    const rows = readMetrics(runDir);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(first[0]);
    expect(rows[1]!.reason).toBe("redo");
    expect(rows[1]!.attempt).toBe(0);
  });

  it("labels lead follow_up when the user/task was created at/after the last reopen", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-a");
    const reopenAt = "2026-06-01T00:00:00.000Z";
    saveRunState(runDir, {
      ...newRunState({ run_id: "run-a", project: project.name, max_rounds: 20, pid: 1, task_summary: "t", ended_at: reopenAt, end_reason: "done" }),
      reopened: [{ at: reopenAt }],
      rounds: 2,
    });
    const bound = bindRunProject(project, runDir, "run");
    deliver(bound, {
      from: "user",
      to: "lead",
      type: "task",
      subject: "follow",
      body: "more",
      created: "2026-06-01T00:00:01.000Z",
    });
    await runTeam({
      project,
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        done(i.project);
        return OK;
      },
      log: () => {},
    });
    const rows = readMetrics(runDir);
    expect(rows.some((r) => r.reason === "follow_up")).toBe(true);
  });

  it("labels dispatcher_failure for a failure mail to a member", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-a");
    let dispatched = false;
    await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      invoker: async (i) => {
        if (i.agent.name === "lead" && !dispatched) {
          dispatched = true;
          send(i.project, "lead", "fe-member", "job", "task");
          return OK;
        }
        if (i.agent.name === "fe-member") return FAIL;
        if (i.agent.name === "lead") {
          // After fe fails the run may stop as agent_failed; if lead sees a dispatcher failure, record it.
          done(i.project);
          return OK;
        }
        return OK;
      },
      log: () => {},
    });
    const rows = readMetrics(runDir).filter((r) => r.agentId === "fe-member");
    expect(rows[0]?.reason).toBe("mail:task");
    // Force a dispatcher failure wake on fe-member via seeded mail after a short run
    env.cleanup();
    env = makeEnv();
    const p2 = env.project();
    const rd = path.join(p2.paths.runs, "run-b");
    saveRunState(rd, newRunState({ run_id: "run-b", project: p2.name, max_rounds: 5, pid: 1, task_summary: "t" }));
    const b = bindRunProject(p2, rd, "run");
    deliver(b, { from: "dispatcher", to: "fe-member", type: "failure", subject: "x", body: "broke" });
    await runTeam({
      project: p2,
      resume: loadRunState(rd),
      runDir: rd,
      invoker: async (i) => {
        if (i.agent.name === "fe-member") return OK;
        done(i.project);
        return OK;
      },
      log: () => {},
    });
    const fe = readMetrics(rd).find((r) => r.agentId === "fe-member");
    expect(fe?.reason).toBe("dispatcher_failure");
  });

  it("labels a first tiered call as mail:task and a step-up as retry", async () => {
    env = makeEnv();
    const project = env.project();
    project.agents["fe-member"]!.tiers = ["haiku", "sonnet", "opus"];
    project.agents["fe-member"]!.model = "opus";
    const runDir = path.join(project.paths.runs, "run-a");
    const models: string[] = [];
    await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      invoker: async (i) => {
        if (i.agent.name === "lead") {
          if (!i.userPrompt.includes("fe done")) {
            // One low-tier task only (no untiered deliver ahead of it).
            write(
              path.join(outboxDir(i.project, "lead"), "job.md"),
              `---\nto: fe-member\ntype: task\nsubject: job\ntier: low\n---\n\n${withSections("task", "x")}\n`,
            );
            return OK;
          }
          done(i.project);
          return OK;
        }
        models.push(i.agent.model ?? "");
        if (models.length === 1) return fail("rate_limit");
        send(i.project, "fe-member", "lead", "fe done");
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    expect(models).toEqual(["haiku", "opus"]);
    const fe = readMetrics(runDir).filter((r) => r.agentId === "fe-member");
    expect(fe.map((r) => [r.reason, r.attempt])).toEqual([
      ["mail:task", 0],
      ["retry", 1],
    ]);
  });
});

describe("wake-metrics isolation, kill gap, interrupted, status, policy", () => {
  it("metrics write failure does not change the wake result or routing; throwing metrics logger is unit-covered", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-a");
    // Occupy the metrics path with a directory so append fails (EISDIR).
    fs.mkdirSync(path.join(runDir, WAKE_METRICS_FILE), { recursive: true });
    const s = await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      invoker: async (i) => {
        done(i.project);
        return OK;
      },
      log: () => {},
    });
    expect(s.endReason).toBe("done");
    expect(s.outcome).toBe("completed");
    expect(loadRunState(runDir).wakes.some((w) => w.ok)).toBe(true);
    expect(fs.statSync(path.join(runDir, WAKE_METRICS_FILE)).isDirectory()).toBe(true);
    const logText = fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8");
    expect(logText).toMatch(/metrics_error/);
  });

  it("kill between state save and append leaves a wake in state, no row, and resume continues without double-count", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-a");
    const runId = "run-a";
    fs.mkdirSync(runDir, { recursive: true });
    // Seed a completed earlier row on a distinct round so the crash-gap wakeId cannot collide with it.
    const row1 = buildWakeMetricRow({
      runId,
      round: 99,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 1,
      ok: true,
    });
    const file = path.join(runDir, WAKE_METRICS_FILE);
    const incomplete = '{"kind":"wake","torn":true';
    // Valid earlier row plus an incomplete JSON tail (no LF).
    fs.writeFileSync(file, `${JSON.stringify(row1)}\n${incomplete}`);

    setWakeMetricsFaultHook(() => {
      throw new Error("killed before metrics");
    });
    await expect(
      runTeam({
        project,
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        invoker: async (i) => {
          done(i.project);
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow(/killed before metrics/);
    setWakeMetricsFaultHook(undefined);

    const st = loadRunState(runDir);
    expect(st.wakes.length).toBeGreaterThanOrEqual(1);
    expect(st.wakes[0]!.ok).toBe(true);
    const gapWakeId = `${st.run_id}:${st.wakes[0]!.round}`;
    // Crash-gap round has no metrics row; file still the seeded valid + incomplete bytes.
    expect(fs.readFileSync(file, "utf8")).toBe(`${JSON.stringify(row1)}\n${incomplete}`);
    expect(
      fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((l) => {
          try {
            const o = JSON.parse(l) as WakeMetricRow;
            return o.wakeId === gapWakeId ? [o] : [];
          } catch {
            return [];
          }
        }),
    ).toEqual([]);

    // Next successful append: LF separator, both complete objects, expected new wakeId.
    const reopenAt = new Date().toISOString();
    const st2 = loadRunState(runDir);
    st2.reopened = [...(st2.reopened ?? []), { at: reopenAt }];
    st2.ended_at = undefined;
    st2.end_reason = undefined;
    saveRunState(runDir, st2);
    const bound = bindRunProject(env.project(), runDir, "run");
    deliver(bound, {
      from: "user",
      to: "lead",
      type: "task",
      subject: "again",
      body: "x",
      created: new Date(Date.parse(reopenAt) + 1000).toISOString(),
    });
    await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        done(i.project);
        return OK;
      },
      log: () => {},
    });

    const text = fs.readFileSync(file, "utf8");
    expect(text.startsWith(`${JSON.stringify(row1)}\n${incomplete}\n`)).toBe(true);
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.split("\n").filter(Boolean);
    expect(lines[0]).toBe(JSON.stringify(row1));
    expect(lines[1]).toBe(incomplete);
    const last = JSON.parse(lines[lines.length - 1]!) as WakeMetricRow;
    expect(last.kind).toBe("wake");
    // Exact wakeId from the resumed round saved in state.json (not a loose regex that accepts +1000).
    const stFinal = loadRunState(runDir);
    const resumedWake = stFinal.wakes[stFinal.wakes.length - 1]!;
    const expectedWakeId = `${stFinal.run_id}:${resumedWake.round}`;
    expect(expectedWakeId).not.toBe(gapWakeId);
    expect(last.wakeId).toBe(expectedWakeId);
    expect(last.wakeId).not.toBe(gapWakeId);
    // Complete parseable row set: earlier valid row + new row; crash-gap round has none; torn line stays unparsed.
    const wakeIds = lines.flatMap((l) => {
      try {
        const o = JSON.parse(l) as WakeMetricRow;
        return o.wakeId ? [o.wakeId] : [];
      } catch {
        return [];
      }
    });
    expect(wakeIds).toEqual([row1.wakeId, expectedWakeId]);
    expect(wakeIds).not.toContain(gapWakeId);
  });

  it("does not fabricate a metrics row for an interrupted active wake on resume", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-a");
    const runId = "run-a";
    saveRunState(runDir, {
      ...newRunState({ run_id: runId, project: project.name, max_rounds: 20, rounds: 1, pid: 1, task_summary: "t" }),
      active: {
        lead: {
          round: 1,
          since: new Date(Date.now() - 1000).toISOString(),
          handling: [{ from: "user", type: "task", subject: "go", digest: "go" }],
        },
      },
    });
    const bound = bindRunProject(project, runDir, "run");
    deliver(bound, { from: "user", to: "lead", type: "task", subject: "go", body: "go" });
    await runTeam({
      project,
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        done(i.project);
        return OK;
      },
      log: () => {},
    });
    const st = loadRunState(runDir);
    expect(st.wakes.some((w) => w.error === "interrupted" && w.round === 1)).toBe(true);
    expect(readMetrics(runDir).every((r) => r.wakeId !== `${runId}:1`)).toBe(true);
  });

  it("leaves status --json and WakeRecord shape unchanged when wake-metrics.jsonl is present", async () => {
    const { runDir } = await soloLead(async (i) => {
      done(i.project);
      return OK;
    });
    const p = env.project();
    const withFile = JSON.stringify(buildStatusReport(p));
    const wakes = loadRunState(runDir).wakes.map((w) => Object.keys(w).sort());
    fs.unlinkSync(path.join(runDir, WAKE_METRICS_FILE));
    const without = JSON.stringify(buildStatusReport(p));
    expect(withFile).toBe(without);
    expect(wakes[0]).toEqual(loadRunState(runDir).wakes.map((w) => Object.keys(w).sort())[0]);
  });

  it("denies agents from writing wake-metrics.jsonl", () => {
    env = makeEnv();
    const base = env.project();
    const a = bindRunProject(base, path.join(base.paths.runs, "run-a"), "run");
    const pol = writePolicy(a, a.agents["fe-member"]!);
    expect(pol.deny).toContain(path.join(base.paths.runs, "run-a", WAKE_METRICS_FILE));
  });
});

describe("wake-metrics prompt string parity", () => {
  it("matches independently rebuilt buildSystemPrompt / redoUserPrompt(buildUserPrompt(...)) bytes", async () => {
    const bytes = (s: string) => Buffer.byteLength(s, "utf8");

    // --- initial ---
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-init");
    fs.mkdirSync(runDir, { recursive: true });
    saveRunState(runDir, newRunState({ run_id: "run-init", project: project.name, max_rounds: 20, pid: 1, task_summary: "t" }));
    const bound = bindRunProject(project, runDir, "run");
    const msg = deliver(bound, { from: "user", to: "lead", type: "task", subject: "go", body: "go body" });
    const agent = bound.agents.lead!;
    const unread = [msg];
    const expectedSystem = buildSystemPrompt(bound, agent);
    const baseUser = buildUserPrompt(bound, agent, unread, 1, false, undefined);
    const expectedInitial = redoUserPrompt(baseUser, { attempt: 0, prior: [], drafts: "" });
    let initial: WakeInput | undefined;
    await runTeam({
      project: bound,
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        initial = i;
        done(i.project);
        return OK;
      },
      log: () => {},
    });
    expect(initial!.systemPrompt).toBe(expectedSystem);
    expect(initial!.userPrompt).toBe(expectedInitial);
    expect(bytes(initial!.systemPrompt) + bytes(initial!.userPrompt)).toBe(bytes(expectedSystem) + bytes(expectedInitial));

    // --- retry ---
    env.cleanup();
    env = makeEnv();
    const pRetry = env.project();
    const rdRetry = path.join(pRetry.paths.runs, "run-retry");
    fs.mkdirSync(rdRetry, { recursive: true });
    saveRunState(rdRetry, newRunState({ run_id: "run-retry", project: pRetry.name, max_rounds: 20, pid: 1, task_summary: "t" }));
    const bRetry = bindRunProject(pRetry, rdRetry, "run");
    const msgR = deliver(bRetry, { from: "user", to: "lead", type: "task", subject: "go", body: "go body" });
    const agentR = bRetry.agents.lead!;
    const baseRetry = buildUserPrompt(bRetry, agentR, [msgR], 1, false, undefined);
    const promptsRetry: string[] = [];
    let nRetry = 0;
    await runTeam({
      project: bRetry,
      resume: loadRunState(rdRetry),
      runDir: rdRetry,
      invoker: async (i) => {
        promptsRetry.push(i.userPrompt);
        if (++nRetry === 1) return FAIL;
        done(i.project);
        return OK;
      },
      log: () => {},
    });
    const tm = agentR.memory.task;
    expect(promptsRetry[0]).toBe(redoUserPrompt(baseRetry, { attempt: 0, prior: [], drafts: "", taskMemory: tm }));
    expect(promptsRetry[1]).toBe(redoUserPrompt(baseRetry, { attempt: 1, error: "boom", prior: [], drafts: "", taskMemory: tm }));
    expect(bytes(promptsRetry[1]!)).toBe(bytes(redoUserPrompt(baseRetry, { attempt: 1, error: "boom", prior: [], drafts: "", taskMemory: tm })));

    // --- redo (resume after failed attempt, no drafts) ---
    env.cleanup();
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("max_rounds: 0", "max_rounds: 1"));
    const pRedo = env.project();
    pRedo.agents.lead!.resume = true;
    const rdRedo = path.join(pRedo.paths.runs, "run-redo");
    await runTeam({
      project: pRedo,
      task: prepareTask({ text: "go", cwd: env.root, runDir: rdRedo }),
      runDir: rdRedo,
      invoker: async () => FAIL,
      log: () => {},
    });
    env.editProjectYaml((t) => t.replace("max_rounds: 1", "max_rounds: 10"));
    const bRedo = bindRunProject(env.project(), rdRedo, "run");
    const agentRedo = bRedo.agents.lead!;
    const queueRedo = listUnread(bRedo, "lead");
    const unreadRedo = pickMessages(bRedo, agentRedo, queueRedo);
    const stRedo = loadRunState(rdRedo);
    const priorRedo = priorFailedAttempts(
      rdRedo,
      "lead",
      unreadRedo.map((m) => m.meta.id),
      "none",
    ).prior;
    const draftsRedo = priorRedo.length ? collectDrafts(rdRedo, priorRedo).text : "";
    const expectedRedoSystem = buildSystemPrompt(bRedo, agentRedo);
    const expectedRedoUser = redoUserPrompt(
      buildUserPrompt(bRedo, agentRedo, queueRedo, unreadRedo.length, (stRedo.reopened?.length ?? 0) > 0, undefined),
      { attempt: 0, prior: priorRedo, drafts: draftsRedo, taskMemory: agentRedo.memory.task },
    );
    let redoCaptured: WakeInput | undefined;
    await runTeam({
      project: env.project(),
      resume: loadRunState(rdRedo),
      runDir: rdRedo,
      invoker: async (i) => {
        redoCaptured = i;
        done(i.project);
        return OK;
      },
      log: () => {},
    });
    expect(redoCaptured!.systemPrompt).toBe(expectedRedoSystem);
    expect(redoCaptured!.userPrompt).toBe(expectedRedoUser);
    expect(bytes(redoCaptured!.userPrompt)).toBe(bytes(expectedRedoUser));

    // --- redo with drafts (round budget stops before an in-wake retry; resume is a redo) ---
    env.cleanup();
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("max_rounds: 0", "max_rounds: 2"));
    const pDraft = env.project();
    pDraft.agents["fe-member"]!.resume = true;
    const rdDraft = path.join(pDraft.paths.runs, "run-draft");
    const MARK = "draft-marker-body-long-enough-xyz";
    await runTeam({
      project: pDraft,
      task: prepareTask({ text: "go", cwd: env.root, runDir: rdDraft }),
      runDir: rdDraft,
      invoker: async (i) => {
        if (i.agent.name === "lead") {
          send(i.project, "lead", "fe-member", "job", "task");
          return OK;
        }
        write(
          path.join(outboxDir(i.project, "fe-member"), "draft.md"),
          `---\nto: lead\ntype: reply\nsubject: draft\n---\n\n${withSections("reply", MARK)}\n`,
        );
        return FAIL;
      },
      log: () => {},
    });
    env.editProjectYaml((t) => t.replace("max_rounds: 2", "max_rounds: 20"));
    const bDraft = bindRunProject(env.project(), rdDraft, "run");
    const agentDraft = bDraft.agents["fe-member"]!;
    const queueDraft = listUnread(bDraft, "fe-member");
    const unreadDraft = pickMessages(bDraft, agentDraft, queueDraft);
    const stDraft = loadRunState(rdDraft);
    const priorDraft = priorFailedAttempts(
      rdDraft,
      "fe-member",
      unreadDraft.map((m) => m.meta.id),
      "none",
    ).prior;
    const draftsText = priorDraft.length ? collectDrafts(rdDraft, priorDraft).text : "";
    const taskFile = path.join(rdDraft, "task.md");
    const taskGot = fs.existsSync(taskFile) ? fs.readFileSync(taskFile, "utf8") : "";
    const userTask = taskGot.trim() ? { text: taskGot, file: taskFile } : undefined;
    const expectedDraftUser = redoUserPrompt(
      buildUserPrompt(bDraft, agentDraft, queueDraft, unreadDraft.length, (stDraft.reopened?.length ?? 0) > 0, userTask),
      { attempt: 0, prior: priorDraft, drafts: draftsText, taskMemory: agentDraft.memory.task },
    );
    let draftPrompt: string | undefined;
    await runTeam({
      project: env.project(),
      resume: loadRunState(rdDraft),
      runDir: rdDraft,
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          draftPrompt = i.userPrompt;
          send(i.project, "fe-member", "lead", "fe done");
          return OK;
        }
        if (i.agent.name === "lead") {
          done(i.project);
          return OK;
        }
        return OK;
      },
      log: () => {},
    });
    expect(draftPrompt).toBe(expectedDraftUser);
    expect(draftPrompt).toContain(MARK);
    expect(bytes(draftPrompt!)).toBe(bytes(expectedDraftUser));
  });
});

describe("wake-metrics must not abort or retry the wake", () => {
  it("durationMs ends at post-wake saveState and excludes later attribution work", async () => {
    let now = 1_000;
    setWakeMetricsClock(() => now);
    setWakeMetricsAttributionHook(() => {
      now += 500;
    });
    const { s, runDir } = await soloLead(async (i) => {
      now += 10;
      done(i.project);
      return OK;
    });
    expect(s.endReason).toBe("done");
    const row = readMetrics(runDir)[0]!;
    expect(row.runtimeMs).toBe(10);
    expect(row.durationMs).toBe(10);
  });

  it("attribution throw leaves context fields absent; invoker runs once; wake completes", async () => {
    setWakeMetricsAttributionHook(() => {
      throw "attr boom non-Error";
    });
    let calls = 0;
    const { s, runDir } = await soloLead(async (i) => {
      calls++;
      done(i.project);
      return OK;
    });
    expect(s.endReason).toBe("done");
    expect(calls).toBe(1);
    const rows = readMetrics(runDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe("success");
    expect(rows[0]!).not.toHaveProperty("contextBytes");
    expect(rows[0]!).not.toHaveProperty("contextSources");
    expect(fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8")).toMatch(/measurement_failed:attribution/);
  });

  it("clock throw after a successful invoke does not retry; runtimeMs absent", async () => {
    let blow = false;
    let blown = false;
    setWakeMetricsClock(() => {
      if (blow && !blown) {
        blown = true;
        throw new Error("clock after invoke");
      }
      return performance.now();
    });
    let calls = 0;
    const { s, runDir } = await soloLead(async (i) => {
      calls++;
      done(i.project);
      blow = true;
      return OK;
    });
    expect(s.endReason).toBe("done");
    expect(calls).toBe(1);
    const rows = readMetrics(runDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe("success");
    expect(rows[0]!).not.toHaveProperty("runtimeMs");
  });

  it("base/attempt clock throws leave timing fields absent; wake still completes once", async () => {
    setWakeMetricsClock(() => {
      throw new Error("no clock");
    });
    let calls = 0;
    const { s, runDir } = await soloLead(async (i) => {
      calls++;
      done(i.project);
      return OK;
    });
    expect(s.endReason).toBe("done");
    expect(calls).toBe(1);
    const rows = readMetrics(runDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe("success");
    expect(rows[0]!).not.toHaveProperty("durationMs");
    expect(rows[0]!).not.toHaveProperty("contextBuildMs");
    expect(rows[0]!).not.toHaveProperty("runtimeMs");
  });
});

describe("wake-metrics attempt-local collectors under parallel wakes", () => {
  it(
    "two overlapping member wakes: only the hostile clock loses fields; the peer stays complete",
    async () => {
      env = makeEnv();
      initGitRepo(env.repo); // committed fixture → real worktree batch path for parallel member wakes
      const project = env.project();
      const runDir = path.join(project.paths.runs, "run-a");
      let killClock = false;
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((r) => {
        releaseBarrier = r;
      });
      setWakeMetricsClock(() => {
        if (killClock) throw new Error("clock down");
        return performance.now();
      });
      await runTeam({
        project,
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        invoker: async (i) => {
          if (i.agent.name === "lead") {
            const st = loadRunState(runDir);
            const wakes = st.wakes ?? [];
            if (!wakes.some((w) => w.agent === "fe-member")) {
              send(i.project, "lead", "fe-member", "job-fe", "task");
              send(i.project, "lead", "qa-member", "job-qa", "task");
              return OK;
            }
            done(i.project);
            return OK;
          }
          if (i.agent.name === "fe-member" || i.agent.name === "qa-member") {
            arrived++;
            if (arrived >= 2) releaseBarrier();
            await Promise.race([barrier, new Promise<void>((r) => setTimeout(r, 100))]);
            if (i.agent.name === "fe-member") {
              killClock = true;
              send(i.project, i.agent.name, "lead", `done-${i.agent.name}`, "reply");
              return OK;
            }
            const start = Date.now();
            while (Date.now() - start < 5000) {
              if (readMetrics(runDir).some((r) => r.agentId === "fe-member")) break;
              await new Promise((r) => setImmediate(r));
            }
            killClock = false;
            send(i.project, i.agent.name, "lead", `done-${i.agent.name}`, "reply");
            return OK;
          }
          send(i.project, i.agent.name, "lead", `done-${i.agent.name}`, "reply");
          return OK;
        },
        log: () => {},
      });
      setWakeMetricsClock(undefined);
      expect(arrived).toBeGreaterThanOrEqual(2);
      const rows = readMetrics(runDir);
      const fe = rows.filter((r) => r.agentId === "fe-member");
      const qa = rows.filter((r) => r.agentId === "qa-member");
      expect(fe.length).toBeGreaterThanOrEqual(1);
      expect(qa.length).toBeGreaterThanOrEqual(1);
      for (const row of fe) {
        expect(row).not.toHaveProperty("durationMs");
        expect(row).not.toHaveProperty("runtimeMs");
      }
      for (const row of qa) {
        expect(row.durationMs).toBeTypeOf("number");
        expect(row.runtimeMs).toBeTypeOf("number");
      }
      const logText = fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8");
      const events = logText
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { event?: string; error?: string; agent?: string; measurement?: string[] });
      const feClockErrors = events.filter(
        (e) =>
          e.event === "metrics_error" &&
          e.agent === "fe-member" &&
          (String(e.error ?? "").includes("clock") || (e.measurement ?? []).includes("clock")),
      );
      expect(feClockErrors.length).toBeGreaterThanOrEqual(1);
      const qaClockErrors = events.filter(
        (e) =>
          e.event === "metrics_error" &&
          e.agent === "qa-member" &&
          (String(e.error ?? "").includes("clock") || (e.measurement ?? []).includes("clock")),
      );
      expect(qaClockErrors).toHaveLength(0);
    },
    30_000,
  );
});

describe("eval wakes after kill-between-save-and-append", () => {
  it("exposes the coverage gap exactly and does not double-count on resume", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-a");
    fs.mkdirSync(runDir, { recursive: true });
    const file = path.join(runDir, WAKE_METRICS_FILE);
    // Empty file so a post-save kill is a coverage gap (otherMissing), not a legacy ENOENT.
    fs.writeFileSync(file, "");

    setWakeMetricsFaultHook(() => {
      throw new Error("killed before metrics");
    });
    await expect(
      runTeam({
        project,
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        invoker: async (i) => {
          done(i.project);
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow(/killed before metrics/);
    setWakeMetricsFaultHook(undefined);

    const stGap = loadRunState(runDir);
    const gapRound = stGap.wakes[0]!.round;
    const gapWakeId = `${stGap.run_id}:${gapRound}`;
    // Pre-resume: metrics file must not contain the gap wake (kill was between save and append).
    expect(fs.readFileSync(file, "utf8")).not.toContain(gapWakeId);
    // Exact pre-resume coverage from state + reader (run is still in-flight for loadEvalRuns).
    const preRounds = new Set(stGap.wakes.map((w) => w.round));
    const preRead = readWakeMetricsForRun(runDir, { knownRounds: preRounds, runId: stGap.run_id });
    expect(preRead.rows.filter((r) => r.wakeId === gapWakeId)).toHaveLength(0);
    const preReport = aggregateWakeMetrics({
      runs: [
        {
          id: stGap.run_id,
          clean: false,
          rounds: stGap.rounds,
          outputTokens: 0,
          wakes: stGap.wakes.length,
          failedWakes: 0,
          playbook: "unknown",
          runDir,
          wakeRounds: stGap.wakes.map((w) => ({ round: w.round, interrupted: w.error === "interrupted" })),
        },
      ],
      skipped: 0,
      inFlight: 0,
    });
    expect(preReport.coverage.legacyRuns).toBe(0);
    expect(preReport.coverage.roundsWithRow).toBe(0);
    expect(preReport.coverage.otherMissingRounds + preReport.coverage.interruptedWithoutRow).toBe(preRounds.size);
    expect(preReport.totalWakes).toBe(0);

    // Real resume path (no hand-edit of ended_at): lead finishes with done.
    const resumed = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        done(i.project);
        return OK;
      },
      log: () => {},
    });
    expect(resumed.endReason).toBe("done");

    const stFinal = loadRunState(runDir);
    expect(stFinal.ended_at).toBeTruthy();
    const loaded2 = loadEvalRuns(project.paths.runs, project.lead, env.project());
    const target = loaded2.runs.find((r) => r.runDir === runDir)!;
    const report2 = aggregateWakeMetrics({ runs: [target], skipped: 0, inFlight: 0 });
    const parsedRows = readMetrics(runDir);
    const wakeIds = new Set(parsedRows.map((r) => r.wakeId));
    expect(wakeIds.has(gapWakeId)).toBe(false);
    // Gap round still missing; resumed success round present exactly once.
    const successRounds = new Set(
      parsedRows.filter((r) => r.outcome === "success").map((r) => Number(r.wakeId.split(":").pop())),
    );
    expect(successRounds.has(gapRound)).toBe(false);
    expect(report2.coverage.otherMissingRounds).toBe(1);
    expect(report2.coverage.interruptedWithoutRow).toBe(0);
    expect(report2.totalWakes).toBe(parsedRows.length);
    expect(report2.coverage.roundsWithRow).toBe(successRounds.size);
    expect(report2.coverage.denominatorRounds).toBe(stFinal.wakes.length);
  });
});
