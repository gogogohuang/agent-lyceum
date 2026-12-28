import type { Run } from "../types";
import { awaitsReview, runLabel } from "./view";

// status --json already emits quota_due_at for a pending resume ticket.
type OverviewRun = Run & { quota_due_at?: string };
type Cell = { text: string; evidence: string };

type SessionHistory = NonNullable<Run["session_history"]>;

export function sessionSummary({ measured, attempts, coverage, peak }: SessionHistory): string {
  const percent = coverage == null ? "未知" : `${Math.round(coverage * 1000) / 10}%`;
  return `本次執行視窗用量實測覆蓋率 ${percent}（${measured} / ${attempts} 次），實測峰值 ${peak ?? "未知"} tokens。`;
}

export function sessionMetrics(row: SessionHistory["timeline"][number]) {
  const { after, window, usage } = row;
  const measured = after != null && after >= 0 && Number.isSafeInteger(after) &&
    window != null && window > 0 && Number.isSafeInteger(window) && after <= window;
  const accounting = row.accounting === "attempt" ? "單次回報" : row.accounting === "thread-delta" ? "對話累計差額" : "未知";
  return {
    context: `前次 ${row.before ?? "未知"} · 預估 ${row.projected ?? "未知"} · 本次實測 ${measured ? after : "未知"} / 視窗 ${window ?? "未知"} tokens`,
    usage: `未快取輸入 ${usage?.inputTokens ?? "未知"} · 快取讀取 ${usage?.cacheReadTokens ?? "未知"} · 快取寫入 ${usage?.cacheWriteTokens ?? "未知"} · 輸出 ${usage?.outputTokens ?? "未知"} · 計量方式 ${accounting}`,
    recovery: `交接 ${row.handoffBytes ?? "未知"} B · 重載 ${row.checkpointReloadBytes ?? "未知"} B · 存檔 ${row.checkpointBytes ?? "未知"} B`,
    prompt: `計畫 ${row.plannedPromptBytes ?? "未知"} bytes · 實際 ${row.actualPromptBytes ?? "未知"} bytes`,
  };
}

function cell(text: string, evidence: string): Cell {
  return { text, evidence };
}

function previous(run: Run): Cell {
  // Wake records are appended on completion, including recovered interrupted wakes.
  const wake = run.wakes?.at(-1);
  if (!wake || !Number.isInteger(wake.round) || typeof wake.ok !== "boolean" || !wake.agent) {
    return cell("無已結束輪次紀錄", "wakes：無足夠輪次結果");
  }
  return cell(
    `第 ${wake.round} 輪 ${wake.agent} ${wake.ok ? "成功" : "失敗"}`,
    `wakes：round=${wake.round}、agent=${wake.agent}、ok=${wake.ok}`,
  );
}

/** Only the live dispatcher can identify current workers. Queued mail and past wakes cannot. */
export function confirmedRunning(run: Run, live: "up" | "down"): boolean {
  return live === "up" && run.state === "running" && run.live === true && !run.end_reason && !run.outcome && !run.ask?.unanswered;
}

export function currentAgents(run: Run, live: "up" | "down"): string[] {
  return confirmedRunning(run, live) ? Object.keys(run.active ?? {}) : [];
}

function currentAndNext(run: OverviewRun, live: "up" | "down"): [Cell, Cell] {
  const unknown = cell("未知", "沒有足夠的已確認下一步證據");
  if (live === "down") return [cell("資料過期 · 目前未知", "SSE 已斷線，顯示最後收到的紀錄"), unknown];
  if (run.state === "running" && run.live === false) {
    return [cell("程序已不存在 · 目前未知", "state=running、live=false"), unknown];
  }
  if (run.delivery) {
    const { detail, next, reason } = run.delivery;
    return [cell(runLabel(run) + " · " + detail, reason), cell(next.map(n => n.text).join("、"), detail)];
  }
  const active = Object.keys(run.active ?? {});
  const unanswered = run.ask?.unanswered ?? 0;
  const conflict = (run.state === "running" && (Boolean(run.end_reason) || Boolean(run.outcome))) ||
    (run.state !== "running" && run.live === true) ||
    ((run.state === "ended" || run.state === "waiting") && active.length > 0) ||
    (run.state !== "waiting" && unanswered > 0) ||
    (run.state === "waiting" && Boolean(run.outcome && run.outcome !== "waiting")) ||
    (run.state === "ended" && (run.end_reason === "waiting" || run.outcome === "waiting")) ||
    (run.outcome === "completed" && run.end_reason !== "done");
  if (conflict) return [cell("狀態衝突 · 負責者未知", "state 與 live、active、outcome、end_reason 或 ask 不一致"), unknown];

  if (run.state === "running") {
    if (run.live !== true) return [cell("執行狀態未確認 · 負責者未知", "state=running，缺少 live 證據"), unknown];
    return [cell(`執行中 · ${currentAgents(run, live).join("、") || "負責者未知"}`, "state=running、live=true；負責者來自 active"), unknown];
  }
  if (run.state === "interrupted") return [cell("已中斷 · 負責者未知", "state=interrupted"), unknown];
  if (run.state === "waiting") {
    if (unanswered > 0) return [cell("等待回答 · 人工", "state=waiting、ask.unanswered > 0"), cell(`回答 ${unanswered} 個問題`, `ask.unanswered=${unanswered}`)];
    return [cell("等待中 · 資料不足", "state=waiting，無未回答數量證據"), unknown];
  }
  if (run.state !== "ended") return [cell("狀態未知", "缺少可辨識的 state"), unknown];
  if (awaitsReview(run)) {
    return [cell("待人工審查 · 人工", "state=ended；review 或 needs_human_review 要求人工審查"), cell("人工審查", "既有人工審查條件仍成立")];
  }
  if (!run.outcome_verified) return [cell("已結束 · 結果未驗證", "state=ended、outcome_verified=false 或缺失"), unknown];
  if (run.outcome === "completed" && run.end_reason === "done") {
    return [cell("完成", "state=ended、outcome=completed、end_reason=done、outcome_verified=true"), cell("無後續", "已確認完成且無人工審查要求")];
  }
  if (run.review_status === "passed") return [cell("已完成", "outcome=partial、review_status=passed"), cell("無後續", "目前 head 已通過審查關卡")];
  if (run.review_status === "pending") return [cell("待審查", "outcome=partial、review_status=pending"), cell("跨 runtime 獨立審查", "目前 head 尚無審查紀錄")];
  const scheduled = (run.end_reason === "lead_failed" || run.end_reason === "agent_failed") &&
    typeof run.quota_due_at === "string" && Number.isFinite(Date.parse(run.quota_due_at))
    ? cell("額度續跑待處理", `quota_due_at=${new Date(run.quota_due_at).toISOString()}`)
    : unknown;
  switch (run.outcome) {
    case "failed":
      return [cell(`失敗 · ${run.failure?.agent || "負責者未知"}`, "outcome=failed；負責者來自 failure.agent"), scheduled];
    case "partial": return [cell("部分完成", "outcome=partial"), scheduled];
    case "blocked": return [cell("受阻", "outcome=blocked"), scheduled];
    case "cancelled": return [cell("已取消", "outcome=cancelled"), unknown];
    default: return [cell("已結束 · 結果未知", "state=ended，無一致的已確認結果"), unknown];
  }
}

export function runOverview(run: OverviewRun, live: "up" | "down"): [Cell, Cell, Cell] {
  return [previous(run), ...currentAndNext(run, live)];
}
