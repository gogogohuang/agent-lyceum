import { teamFlow } from "../web/src/client/team-flow";
import { describe, expect, it } from "vitest";
import type { Run } from "../web/src/types";
import { currentAgents, runOverview, sessionMetrics, sessionSummary } from "../web/src/client/run-overview";

const at = "2026-12-20T04:00:00.000Z";
const base: Run = {
  run_id: "fixture", state: "running", live: true, outcome_verified: false,
  solo_agent: "frontend", started_at: at, rounds: 2, max_rounds: 10,
  output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
  task_summary: "PRIVATE_TASK", current_step: "PRIVATE_STEP",
  active: { frontend: { since: at, round: 2 } },
  queue: [{ agent: "reviewer", from: "frontend", type: "task", subject: "PRIVATE_MAIL" }],
  wakes: [{ round: 1, agent: "frontend", at, duration_ms: 10, ok: true }],
};

describe("run overview", () => {
  it("shows the completed Solo wake, active owner and unknown next step", () => {
    const overview = runOverview(base, "up");
    expect(overview.map((cell) => cell.text)).toEqual([
      "第 1 輪 frontend 成功", "執行中 · frontend", "未知",
    ]);
  });
});

const ended: Partial<Run> = { state: "ended", live: false, active: {}, end_reason: "done", outcome_verified: true };
const team = { ...base, solo_agent: undefined };
const failedWake = { ...base.wakes[0]!, agent: "backend", ok: false, error: "PRIVATE_ERROR" };
const cases = [
  { id: "team", run: { ...team, wakes: [failedWake], active: { backend: { since: at }, frontend: { since: at } } }, live: "up", expected: ["第 1 輪 backend 失敗", "執行中 · backend、frontend", "未知"] },
  { id: "reviewing", run: { ...base, active: { "frontend-reviewer": { since: at } } }, live: "up", expected: ["第 1 輪 frontend 成功", "執行中 · frontend-reviewer", "未知"] },
  { id: "review", run: { ...base, ...ended, outcome: "partial", review: "fail" }, live: "up", expected: ["第 1 輪 frontend 成功", "待人工審查 · 人工", "人工審查"] },
  { id: "ask", run: { ...team, state: "waiting", live: false, active: {}, end_reason: "waiting", ask: { path: "/PRIVATE_PATH", total: 2, unanswered: 1 } }, live: "up", expected: ["第 1 輪 frontend 成功", "等待回答 · 人工", "回答 1 個問題"] },
  { id: "failed", run: { ...team, ...ended, end_reason: "agent_failed", outcome: "failed", wakes: [failedWake], failure: { agent: "backend", attempts: 3, error: "PRIVATE_ERROR" } }, live: "up", expected: ["第 1 輪 backend 失敗", "失敗 · backend", "未知"] },
  { id: "interrupted", run: { ...base, state: "interrupted", live: false }, live: "up", expected: ["第 1 輪 frontend 成功", "已中斷 · 負責者未知", "未知"] },
  { id: "completed", run: { ...base, ...ended, outcome: "completed", review: "pass" }, live: "up", expected: ["第 1 輪 frontend 成功", "完成", "無後續"] },
  { id: "old", run: { ...team, ...ended, outcome_verified: false, wakes: [] }, live: "up", expected: ["無已結束輪次紀錄", "已結束 · 結果未驗證", "未知"] },
  { id: "conflict", run: { ...base, outcome: "completed", outcome_verified: true }, live: "up", expected: ["第 1 輪 frontend 成功", "狀態衝突 · 負責者未知", "未知"] },
  { id: "terminal-conflict", run: { ...base, ...ended, outcome: "completed", end_reason: "agent_failed" }, live: "up", expected: ["第 1 輪 frontend 成功", "狀態衝突 · 負責者未知", "未知"] },
  { id: "offline", run: base, live: "down", expected: ["第 1 輪 frontend 成功", "資料過期 · 目前未知", "未知"] },
  { id: "gone", run: { ...base, live: false }, live: "up", expected: ["第 1 輪 frontend 成功", "程序已不存在 · 目前未知", "未知"] },
  { id: "scheduled", run: { ...team, ...ended, outcome: "failed", end_reason: "agent_failed", quota_due_at: at }, live: "up", expected: ["第 1 輪 frontend 成功", "失敗 · 負責者未知", "額度續跑待處理"] },
  { id: "idle", run: { ...team, active: {} }, live: "up", expected: ["第 1 輪 frontend 成功", "執行中 · 負責者未知", "未知"] },
  { id: "waiting-unknown", run: { ...team, state: "waiting", live: false, active: {}, end_reason: "waiting" }, live: "up", expected: ["第 1 輪 frontend 成功", "等待中 · 資料不足", "未知"] },
] satisfies { id: string; run: Run & { quota_due_at?: string }; live: "up" | "down"; expected: string[] }[];

describe("event snapshots", () => {
  it.each(cases)("$id", ({ run, live, expected }) => {
    const cells = runOverview(run, live);
    expect(cells.map((cell) => cell.text)).toEqual(expected);
    expect(cells.every((cell) => cell.evidence.length > 0)).toBe(true);
    expect(JSON.stringify(cells)).not.toContain("PRIVATE_");
  });
});

describe("session history", () => {
  const row = {
    agent: "frontend", runtime: "codex", attempt: "1", round: 1, decision: "rotate", reason: "limit",
    session: null, previous: null, recovery: "unknown", checkpointBytes: null,
    before: 80, after: 12, window: 100, prompt: "PRIVATE_PROMPT",
  };

  it("keeps run measurements separate from the projected session and prompt sizes", () => {
    const next = { ...row, attempt: "2", projected: 120, after: null, plannedPromptBytes: 240, actualPromptBytes: 60 };
    expect(sessionSummary({ incomplete: true, measured: 1, attempts: 2, coverage: 0.5, peak: 12, timeline: [row, next] }))
      .toBe("本次執行視窗用量實測覆蓋率 50%（1 / 2 次），實測峰值 12 tokens。");
    expect(sessionMetrics(next)).toEqual({
      context: "前次 80 · 預估 120 · 本次實測 未知 / 視窗 100 tokens",
      usage: "未快取輸入 未知 · 快取讀取 未知 · 快取寫入 未知 · 輸出 未知 · 計量方式 未知",
      prompt: "計畫 240 bytes · 實際 60 bytes",
      recovery: "交接 未知 B · 重載 未知 B · 存檔 未知 B",
    });
  });

  it("shows normalized usage and accounting separately for each attempt", () => {
    const usage = { inputTokens: 40, cacheReadTokens: 25, cacheWriteTokens: 0, outputTokens: 7 };
    expect(sessionMetrics({ ...row, usage, accounting: "attempt" }).usage)
      .toBe("未快取輸入 40 · 快取讀取 25 · 快取寫入 0 · 輸出 7 · 計量方式 單次回報");
    expect(sessionMetrics({ ...row, attempt: "2", usage: { outputTokens: 0 }, accounting: "thread-delta" }).usage)
      .toBe("未快取輸入 未知 · 快取讀取 未知 · 快取寫入 未知 · 輸出 0 · 計量方式 對話累計差額");
    expect(sessionMetrics({ ...row, usage, accounting: "unknown" }).usage).toContain("計量方式 未知");
  });

  it("only shows measured occupancy within a known positive window", () => {
    for (const after of [0, 100]) {
      expect(sessionMetrics({ ...row, after }).context).toContain(`本次實測 ${after} /`);
    }
    for (const patch of [{ window: null }, { window: 0, after: 0 }, { after: 101 }, { after: -1 }]) {
      expect(sessionMetrics({ ...row, ...patch }).context).toContain("本次實測 未知 /");
    }
  });

  it("distinguishes the stored checkpoint from text included in a handoff", () => {
    expect(sessionMetrics({ ...row, checkpointBytes: 590, handoffBytes: 315, checkpointReloadBytes: 0 }).recovery)
      .toEqual("交接 315 B · 重載 0 B · 存檔 590 B");
  });

  it("preserves zero and leaves missing measurements unknown", () => {
    const history = { incomplete: true, measured: 0, attempts: 1, timeline: [{ ...row, after: null }] };
    expect(sessionSummary({ ...history, coverage: 0, peak: null })).toContain("0%（0 / 1 次），實測峰值 未知 tokens");
    expect(sessionMetrics({ ...row, plannedPromptBytes: 0, actualPromptBytes: null }).prompt).toBe("計畫 0 bytes · 實際 未知 bytes");
    expect(sessionMetrics({ ...row, actualPromptBytes: 0 }).prompt).toBe("計畫 未知 bytes · 實際 0 bytes");
  });
});

describe("current agents", () => {
  it("tracks handoffs and parallel workers without counting mail recipients or finished wakes", () => {
    expect(currentAgents(team, "up")).toEqual(["frontend"]);
    const active = { backend: { since: at }, qa: { since: at } };
    expect(currentAgents({ ...team, active }, "up")).toEqual(["backend", "qa"]);
    expect(currentAgents({ ...team, active: {} }, "up")).toEqual([]);
  });

  it("hides stale names when the stream or run no longer confirms activity", () => {
    expect(currentAgents(team, "down")).toEqual([]);
    for (const patch of [
      { live: false }, { live: undefined }, { state: "waiting" }, { state: "ended" },
      { state: "interrupted" }, { outcome: "completed" }, { end_reason: "done" },
      { ask: { path: "ask", total: 1, unanswered: 1 } },
    ] satisfies Partial<Run>[]) {
      expect(currentAgents({ ...team, ...patch }, "up")).toEqual([]);
    }
  });
});

describe("team handoffs", () => {
  const run = {
    ...team,
    active: { frontend: { since: at, handling: [{ from: "lead", type: "task", subject: "PRIVATE" }] } },
    wakes: [{ ...base.wakes[0]!, agent: "lead", sent: [
      { to: "frontend", type: "task", subject: "PRIVATE" },
      { to: "(done)", type: "done", subject: "PRIVATE" },
    ] }],
  };

  it("separates current work and queued peer messages without duplicating the original send", () => {
    expect(teamFlow(run, "up")).toEqual([
      { from: "lead", to: "frontend", type: "task", state: "處理中" },
      { from: "frontend", to: "reviewer", type: "task", state: "排隊中" },
    ]);
  });

  it("only shows historical sends when disconnected or stopped", () => {
    const history = [{ from: "lead", to: "frontend", type: "task", state: "已送出" }];
    expect(teamFlow(run, "down")).toEqual(history);
    expect(teamFlow({ ...run, live: false }, "up")).toEqual(history);
  });
});
