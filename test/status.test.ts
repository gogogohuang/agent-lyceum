import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { askReplyPath, writeAskReply } from "../src/ask-reply.js";
import { briefOf, parseSteps } from "../src/format.js";
import { deliver } from "../src/mailbox.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { loadRunState, newRunState, saveRunState } from "../src/run-store.js";
import { retryableQuotaReview, awaitsReview, buildStatusReport, buildTaskListReport, formatRunDetail, formatStatus, formatStatusReport, formatTaskList } from "../src/status.js";
import { makeEnv, makeMemoryEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const NOW = Date.parse("2026-01-01T00:01:00Z");

function writeRun(env: TestEnv, state: Record<string, unknown>): void {
  const dir = path.join(env.project().paths.runs, "20260101-000000");
  write(
    path.join(dir, "state.json"),
    JSON.stringify({
      run_id: "20260101-000000",
      rounds: 1,
      max_rounds: 10,
      last_wake: {},
      wakes: [],
      ...state,
    }),
  );
  fs.mkdirSync(dir, { recursive: true });
}

const active = { lead: { round: 1, since: "2026-01-01T00:00:18Z", handling: [{ from: "user", type: "task", subject: "Build it" }] } };

describe("status: active now", () => {
  it("reports only a validated local GitHub PR number", () => {
    env = makeEnv();
    const report = (pr_url: string) => {
      writeRun(env, { pr_url });
      return buildStatusReport(env.project(), "20260101-000000").run!;
    };
    expect(report("https://github.com/org/repo/pull/123").pr_number).toBe("123");
    expect(report("https://example.org/org/repo/pull/123").pr_number).toBeUndefined();
  });

  it("says idle when there is no run", () => {
    env = makeEnv();
    expect(formatStatus(env.project(), NOW)).toContain("現在：    閒置");
  });

  it("shows a working agent with elapsed time and handled message", () => {
    env = makeEnv();
    writeRun(env, { pid: process.pid, active });
    expect(formatStatus(env.project(), NOW)).toContain('lead 工作中 42s，處理 來自 user 的 task：「Build it」');
  });

  it("marks a dead run's active agent as interrupted", () => {
    env = makeEnv();
    writeRun(env, { pid: 2 ** 22 + 12345, active });
    const out = formatStatus(env.project(), NOW);
    expect(out).toContain("曾在工作（已中斷）");
    expect(out).not.toContain("工作中");
  });
});

describe("status: which run is shown", () => {
  it("shows a resumed older run that is still running above a newer finished one", () => {
    env = makeEnv();
    const runs = env.project().paths.runs;
    const base = { rounds: 1, max_rounds: 10, last_wake: {}, wakes: [] };
    write(path.join(runs, "20260101-000000", "state.json"), JSON.stringify({ ...base, run_id: "20260101-000000", pid: process.pid }));
    write(path.join(runs, "20260102-000000", "state.json"), JSON.stringify({ ...base, run_id: "20260102-000000", pid: 2 ** 22 + 12345, end_reason: "done", outcome: "completed" }));
    const run = buildStatusReport(env.project()).run;
    expect(run?.run_id).toBe("20260101-000000");
    expect(run?.state).toBe("running");
  });
});

describe("status: progress, next, flow", () => {
  it("shows checklist progress and the next step", () => {
    env = makeEnv();
    writeRun(env, { pid: process.pid, steps: [{ text: "design", done: true }, { text: "build", done: false }, { text: "test", done: false }] });
    expect(formatStatus(env.project(), NOW)).toContain("目前：build");
  });

  it("warns when the lead is done with unticked steps", () => {
    env = makeEnv();
    writeRun(env, { pid: process.pid, end_reason: "done", steps: [{ text: "design", done: true }, { text: "build", done: false }] });
    const out = formatStatus(env.project(), NOW);
    expect(out).toContain("步驟「build」尚未勾選");
    expect(out).not.toContain("下一步：");
  });

  it("falls back to rounds when there is no checklist", () => {
    env = makeEnv();
    writeRun(env, { pid: process.pid });
    expect(formatStatus(env.project(), NOW)).toContain("無清單；已用 1/10 輪");
  });

  it("names who is woken next, lead first", () => {
    env = makeEnv();
    writeRun(env, { pid: process.pid });
    const p = env.project();
    deliver(p, { from: "lead", to: "fe-member", type: "task", subject: "Build UI", body: "x" });
    deliver(p, { from: "qa-member", to: "lead", type: "reply", subject: "Tested", body: "x" });
    const out = formatStatus(p, NOW);
    expect(out).toContain('下一個：  lead ← 來自 qa-member 的 reply：「Tested」');
    expect(out).toContain('fe-member ← 來自 lead 的 task：「Build UI」');
  });

  it("shows what the last wake handed off and the flow", () => {
    env = makeEnv();
    const w = (round: number, agent: string, sent: unknown[]) => ({ round, agent, at: "t", duration_ms: 1000, ok: true, handling: [], sent });
    writeRun(env, {
      pid: process.pid,
      wakes: [
        w(1, "lead", [{ to: "fe-member", type: "task", subject: "Build UI" }]),
        w(2, "fe-member", [{ to: "lead", type: "reply", subject: "UI built" }]),
      ],
      active: { lead: { round: 3, since: "2026-01-01T00:00:50Z", handling: [] } },
    });
    const out = formatStatus(env.project(), NOW);
    expect(out).toContain('上一次：  #2 fe-member 成功 → lead ← reply「UI built」');
    expect(out).toContain("流程：    lead → fe-member → [lead]");
  });

  it("includes a brief of the handled message", () => {
    env = makeEnv();
    const h = [{ from: "lead", type: "task", subject: "Review", brief: "check the auth middleware" }];
    writeRun(env, { pid: process.pid, active: { lead: { round: 1, since: "2026-01-01T00:00:50Z", handling: h } } });
    expect(formatStatus(env.project(), NOW)).toContain('「Review」 — check the auth middleware');
  });
});

describe("format helpers", () => {
  it("parses checklists under ## Steps only", () => {
    const body = "## Goal\n- [ ] not a step\n\n## Steps\n- [x] one\n* [ ] two\n\n## Scope\n- [ ] nope";
    expect(parseSteps(body)).toEqual([
      { text: "one", done: true },
      { text: "two", done: false },
    ]);
    expect(parseSteps("- [ ] a\n- [X] b", false)).toEqual([
      { text: "a", done: false },
      { text: "b", done: true },
    ]);
    expect(parseSteps("no steps here")).toEqual([]);
  });

  it("briefs a message from Changes, Goal, or the first prose line", () => {
    expect(briefOf("## Changes\n- added login\n\n## Risks\nNone")).toBe("added login");
    expect(briefOf("[agent-lyceum] Format warning: x\n\n## Goal\nShip it")).toBe("Ship it");
    expect(briefOf("# Title\n\nJust text")).toBe("Just text");
  });
});

describe("status: color", () => {
  it("is plain by default and adds ANSI codes when asked", () => {
    env = makeEnv();
    writeRun(env, { pid: process.pid, active });
    expect(formatStatus(env.project(), NOW)).not.toContain("\x1b[");
    const colored = formatStatus(env.project(), NOW, true);
    expect(colored).toContain("\x1b[32m執行中\x1b[0m");
    expect(colored.replace(new RegExp(`${String.fromCharCode(27)}\\[\\d+m`, "g"), "")).toBe(formatStatus(env.project(), NOW));
  });
});

describe("status --task-list", () => {
  it("lists every run with id and state, newest first", () => {
    env = makeEnv();
    writeRun(env, { pid: 2 ** 22 + 12345, task_summary: "Build it", steps: [{ text: "a", done: true }, { text: "b", done: false }] });
    write(
      path.join(env.project().paths.runs, "20260102-000000", "state.json"),
      JSON.stringify({ run_id: "20260102-000000", rounds: 3, max_rounds: 10, last_wake: {}, wakes: [], end_reason: "done", task_summary: "Ship it" }),
    );
    const out = formatTaskList(env.project());
    expect(out).toContain("共 2 個任務");
    expect(out.indexOf("20260102-000000")).toBeLessThan(out.indexOf("20260101-000000"));
    expect(out).toMatch(/20260102-000000\s+已結束：完成（未驗證）\s+3\/10\s+-\s+Ship it/);
    expect(out).toMatch(/20260101-000000\s+已中斷\s+1\/10\s+b\s+Build it/);
  });

  it("says so when there are no runs", () => {
    env = makeEnv();
    expect(formatTaskList(env.project())).toContain("無執行紀錄");
  });
});

describe("status: project lock decides whether a run is running", () => {
  it("trusts the lock holder over the recorded pid for schema-2 runs", () => {
    env = makeEnv();
    const pr = env.project();
    writeRun(env, { schema_version: 2, mail_layout: "legacy", pid: 2 ** 22 + 12345, active });
    expect(formatStatus(pr, NOW)).toContain("曾在工作（已中斷）");
    const lease = acquireProjectLock(pr.paths.root, "20260101-000000");
    try {
      expect(formatStatus(pr, NOW)).toContain("lead 工作中 42s");
    } finally {
      lease.release();
    }
  });

  it("does not call a run running because a different run holds the lock", () => {
    env = makeEnv();
    const pr = env.project();
    writeRun(env, { schema_version: 2, mail_layout: "legacy", pid: 2 ** 22 + 12345, active });
    const lease = acquireProjectLock(pr.paths.root, "some-other-run");
    try {
      expect(formatStatus(pr, NOW)).toContain("曾在工作（已中斷）");
    } finally {
      lease.release();
    }
  });
});

describe("status: recovery notes", () => {
  it("shows what recovery warned about", () => {
    env = makeEnv();
    writeRun(env, { pid: process.pid, notes: ["fe-member attempt 1 was interrupted; side effects may have happened."] });
    const out = formatTaskList(env.project());
    expect(out).toContain("20260101-000000");
    const detail = formatRunDetail({ dir: "/x", state: loadRunState(path.join(env.project().paths.runs, "20260101-000000")) }, NOW);
    expect(detail).toContain("⚠ fe-member attempt 1 was interrupted");
  });
});

describe("status: a waiting run", () => {
  it("is reported as waiting with the ask-reply path and the number of open questions", () => {
    env = makeEnv();
    writeRun(env, { end_reason: "waiting", outcome: "waiting" });
    const dir = path.join(env.project().paths.runs, "20260101-000000");
    writeAskReply(dir, {
      status: "pending",
      askedBy: "lead",
      round: 1,
      questions: [
        { id: "q1", text: "a?", asker: "lead", answer: { value: "x", by: "user" } },
        { id: "q2", text: "b?", asker: "lead" },
      ],
    });
    const report = buildStatusReport(env.project(), "20260101-000000");
    expect(report.run?.state).toBe("waiting");
    expect(report.run?.ask).toEqual({ path: askReplyPath(dir), total: 2, unanswered: 1 });
    const text = formatStatusReport(report, NOW, false);
    expect(text).toContain(askReplyPath(dir));
    expect(text).toContain("等待回答");
  });

  it("leaves ordinary runs without an ask field", () => {
    env = makeEnv();
    writeRun(env, { end_reason: "done", outcome: "completed" });
    const report = buildStatusReport(env.project(), "20260101-000000");
    expect(report.run?.state).toBe("ended");
    expect(report.run?.ask).toBeUndefined();
  });
});

describe("status: memory tidy hint", () => {
  it("status hints at a memory tidy but never starts one", () => {
    env = makeMemoryEnv();
    const d = env.project().agents.lead!.memory.project!;
    write(path.join(d, "MEMORY.md"), "- entry\n".repeat(800));
    const report = buildStatusReport(env.project());
    expect(report.memory_advice?.join("\n")).toMatch(/lead/);
    expect(formatStatusReport(report, Date.now(), false)).toMatch(/agent-lyceum tidy -p /);
    expect(fs.existsSync(path.join(d, ".archive"))).toBe(false);
  });

  it("has no memory_advice when memory is small", () => {
    env = makeMemoryEnv();
    expect(buildStatusReport(env.project()).memory_advice).toBeUndefined();
  });
});

describe("several runs at once", () => {
  it("shows every run whose own lock is held as running, and a crashed one as interrupted", () => {
    env = makeEnv();
    const p = env.project();
    const mk = (id: string) => {
      const dir = path.join(p.paths.runs, id);
      fs.mkdirSync(dir, { recursive: true });
      saveRunState(dir, newRunState({ run_id: id, project: "demo", max_rounds: 5, task_summary: id, pid: 999_999 }));
    };
    mk("20261007T000001000Z-aaaa");
    mk("20261007T000002000Z-bbbb");
    mk("20261007T000003000Z-cccc");
    const l1 = acquireProjectLock(p.paths.root, "20261007T000001000Z-aaaa", { checkout: false });
    const l2 = acquireProjectLock(p.paths.root, "20261007T000002000Z-bbbb", { checkout: false });
    const states = Object.fromEntries(buildTaskListReport(p).runs.map((r) => [r.run_id, r.state]));
    expect(states).toEqual({
      "20261007T000001000Z-aaaa": "running",
      "20261007T000002000Z-bbbb": "running",
      "20261007T000003000Z-cccc": "interrupted",
    });
    l1.release();
    l2.release();
  });
});

describe("status --json shape", () => {
  const TOP = ["agents", "project", "run", "schema_version"];
  const RUN = ["active", "blocked_integrations", "cache_read_tokens", "cache_write_tokens", "current_step", "delivery", "dir", "last_wake", "live", "mail_layout", "max_rounds", "notes", "outcome_verified", "output_tokens", "queue", "result_head", "rounds", "run_id", "session_history", "started_at", "state", "task_source", "task_summary", "wakes", "workspace_mode"];
  for (const mode of ["worktree", "shared"] as const) {
    it(`keeps the same key sets for a ${mode === "worktree" ? "isolated" : "shared"} run`, () => {
      env = makeEnv();
      const p = env.project();
      const id = "20261007T000001000Z-aaaa";
      const dir = path.join(p.paths.runs, id);
      fs.mkdirSync(dir, { recursive: true });
      saveRunState(dir, { ...newRunState({ run_id: id, project: "demo", max_rounds: 5, task_summary: id, pid: 999_999 }), workspace_mode: mode, lead_workspace: mode === "worktree" });
      const report = JSON.parse(JSON.stringify(buildStatusReport(p)));
      expect(Object.keys(report).sort()).toEqual(TOP);
      expect(Object.keys(report.run).sort()).toEqual(RUN);
    });
  }
});

describe("status: fallback", () => {
  const FUTURE = "2026-01-01T00:03:00Z"; // 120s after NOW
  const chainRun = {
    pid: process.pid,
    last_wake: { lead: { at: "2026-01-01T00:00:50Z", ok: true, runtime: "claude-code", model: "backup" } },
    wakes: [
      { round: 1, agent: "lead", at: "2026-01-01T00:00:40Z", duration_ms: 1000, ok: false, handling: [], runtime: "claude-code", kind: "rate_limit" },
      { round: 1, agent: "lead", at: "2026-01-01T00:00:50Z", duration_ms: 1000, ok: true, handling: [], runtime: "claude-code", model: "backup", fallback_from: "claude-code" },
    ],
    cooldowns: { "claude-code/": { until: FUTURE, kind: "rate_limit" }, "claude-code/old": { until: "2026-01-01T00:00:10Z", kind: "quota" } },
  };
  const withChain = () => {
    const p = env.project();
    p.agents.lead!.fallback = [{ runtime: "claude-code", model: "backup" }];
    return p;
  };

  it("--json: runtime, model, fallback and only the unexpired cooldowns, for the agent with a chain", () => {
    env = makeEnv();
    writeRun(env, chainRun);
    const lead = buildStatusReport(withChain(), undefined, NOW).agents.find((a) => a.name === "lead")!;
    expect(lead.runtime).toBe("claude-code");
    expect(lead.model).toBe("backup");
    expect(lead.fallback).toEqual({ from: "claude-code", kind: "rate_limit" });
    expect(lead.cooldowns).toEqual([{ model: "claude-code/", kind: "rate_limit", remaining_sec: 120 }]);
    const other = buildStatusReport(withChain(), undefined, NOW).agents.find((a) => a.name === "fe-member")!;
    expect(Object.keys(other)).not.toContain("fallback");
    expect(Object.keys(other)).not.toContain("cooldowns");
    expect(Object.keys(other)).not.toContain("model");
  });

  it("text: shows fallback: <kind> with the model, and the cooldown left", () => {
    env = makeEnv();
    writeRun(env, chainRun);
    const out = formatStatusReport(buildStatusReport(withChain(), undefined, NOW), NOW);
    expect(out).toContain("lead 備援中 fallback: rate_limit (claude-code/backup)");
    expect(out).toContain("lead 冷卻中：claude-code 剩 2m00s");
  });

  it("back on the primary after a backup wake: no fallback shown", () => {
    env = makeEnv();
    const back = { round: 2, agent: "lead", at: "2026-01-01T00:00:55Z", duration_ms: 1, ok: true, handling: [], runtime: "claude-code" };
    writeRun(env, { ...chainRun, last_wake: { lead: { at: "2026-01-01T00:00:55Z", ok: true, runtime: "claude-code" } }, wakes: [...chainRun.wakes, back] });
    const r = buildStatusReport(withChain(), undefined, NOW);
    expect(r.agents.find((a) => a.name === "lead")!.fallback).toBeUndefined();
    expect(formatStatusReport(r, NOW)).not.toContain("備援中");
  });

  it("a chain agent that never woke: configured runtime/model, no fallback", () => {
    env = makeEnv();
    writeRun(env, { pid: process.pid });
    const p = withChain();
    p.agents.lead!.model = "primary-m";
    const lead = buildStatusReport(p, undefined, NOW).agents.find((a) => a.name === "lead")!;
    expect(lead.runtime).toBe("claude-code");
    expect(lead.model).toBe("primary-m");
    expect(lead.fallback).toBeUndefined();
  });

  it("without a chain: agent keys and the text are exactly what they were", () => {
    env = makeEnv();
    writeRun(env, { pid: process.pid, last_wake: { lead: { at: "2026-01-01T00:00:50Z", ok: true } } });
    const r = buildStatusReport(env.project(), undefined, NOW);
    for (const a of JSON.parse(JSON.stringify(r.agents)) as Record<string, unknown>[]) expect(Object.keys(a).sort()).toEqual(["can_message", "lead", "name", "runtime", "unread"].concat(a.last_wake ? ["last_wake"] : []).sort());
    const out = formatStatusReport(r, NOW);
    expect(out).not.toMatch(/fallback|備援|冷卻/);
  });
});

describe("status: wake usage that is not known (#264)", () => {
  const wake = (output_tokens: number | undefined) => ({ round: 1, agent: "lead", at: "2026-01-01T00:00:10Z", duration_ms: 1000, ok: true, output_tokens, handling: [], sent: [] });

  it("prints n/a for a wake without output_tokens and 0 for a real 0", () => {
    env = makeEnv();
    writeRun(env, { wakes: [wake(undefined), { ...wake(0), round: 2 }, { ...wake(1234), round: 3 }], end_reason: "done" });
    const dir = path.join(env.project().paths.runs, "20260101-000000");
    const text = formatRunDetail({ dir, state: loadRunState(dir) }, NOW);
    expect(text).toContain("n/a tok");
    expect(text).toContain("0 tok");
    expect(text).toContain("1,234 tok");
  });

  it("keeps usage_baselines out of the status report", () => {
    env = makeEnv();
    writeRun(env, { end_reason: "done", usage_baselines: { lead: { thread_id: "baseline-thread-marker", output_tokens: 5 } } });
    const report = buildStatusReport(env.project(), undefined, NOW);
    expect(JSON.stringify(report)).not.toContain("usage_baselines");
    // A marker no temp-dir name can contain: the old "t-1" matched `agent-lyceum-test-` followed by a random name starting with 1 (about 1 run in 60).
    expect(JSON.stringify(report)).not.toContain("baseline-thread-marker");
  });
});

describe("status: solo pipeline review", () => {
  it("marks a completed run that needs a person to review it", () => {
    env = makeEnv();
    writeRun(env, { end_reason: "done", outcome: "completed", outcome_verified: true, needs_human_review: true, review: "exhausted" });
    expect(formatStatus(env.project(), NOW)).toContain("已結束：完成（待人工審查）");
  });
});


describe("status: runs that need a human review", () => {
  const ended = { end_reason: "done", outcome: "completed" };

  it("awaitsReview is true only for an ended run with an unresolved review", () => {
    expect(awaitsReview({ state: "ended", review: "exhausted", needs_human_review: true })).toBe(true);
    expect(awaitsReview({ state: "ended", review: "fail" })).toBe(true);
    expect(awaitsReview({ state: "ended", review: "skipped" })).toBe(true);
    expect(awaitsReview({ state: "ended", review: "pass", needs_human_review: false })).toBe(false);
    expect(awaitsReview({ state: "ended" })).toBe(false);
    expect(awaitsReview({ state: "running", review: "exhausted", needs_human_review: true })).toBe(false);
  });

  it("carries review in the run report only when set, and lists the run under Needs review with its reason", () => {
    env = makeEnv();
    writeRun(env, { ...ended, review: "exhausted", needs_human_review: true });
    const dir = path.join(env.project().paths.runs, "20260101-000000");
    write(path.join(dir, "log.jsonl"), `${JSON.stringify({ event: "stage-end", stage: "pipeline", review: "exhausted", reason: "still failing after 2 rounds" })}\n`);
    const report = buildStatusReport(env.project(), "20260101-000000");
    expect(report.run?.review).toBe("exhausted");
    const text = formatStatusReport(report, NOW, false);
    expect(text).toContain("Needs review:");
    expect(text).toContain("20260101-000000  exhausted  still failing after 2 rounds");
  });

  it("adds neither the field nor the block for a reviewed run", () => {
    env = makeEnv();
    writeRun(env, { ...ended, review: "pass", needs_human_review: false });
    const report = buildStatusReport(env.project(), "20260101-000000");
    expect(JSON.parse(JSON.stringify(report.run))).toMatchObject({ review: "pass" });
    expect(formatStatusReport(report, NOW, false)).not.toContain("Needs review:");
    const plain = makeEnv("plain");
    writeRun(plain, { ...ended });
    expect("review" in (buildStatusReport(plain.project(), "20260101-000000").run ?? {})).toBe(false);
    plain.cleanup();
  });
});

it.each(["auth", "rate_limit"])("retries only a confirmed pipeline %s failure with zero verdicts", cause => {
  env = makeEnv();
  const state = newRunState({ run_id: "retry", solo_agent: "lead" });
  Object.assign(state, { end_reason: "done", outcome: "completed", needs_human_review: true, review: "skipped", review_rounds: 0, review_reason: "call-failed" });
  const file = path.join(env.root, "log.jsonl");
  const e = { event: "stage-end", stage: "pipeline", review: "skipped", rounds: 0, needs_human_review: true,
    reason: "call-failed: The review call failed: claude failed (rate_limit, exit 1). Nothing was recorded; submit again." };
  expect(retryableQuotaReview(state, env.root)).toBe(false);
  write(file, JSON.stringify(e).replace("rate_limit", cause));
  expect(retryableQuotaReview(state, env.root)).toBe(true);
  expect(retryableQuotaReview({ ...state, review_rounds: 1 }, env.root)).toBe(false);
  expect(retryableQuotaReview({ ...state, review: "pass" }, env.root)).toBe(false);
  write(file, JSON.stringify(e).replace("rate_limit", "unknown"));
  expect(retryableQuotaReview(state, env.root)).toBe(false);
  write(file, JSON.stringify(e) + "\n{");
  expect(retryableQuotaReview(state, env.root)).toBe(false);
});
