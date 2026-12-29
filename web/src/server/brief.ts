import type { Agent, StatusReport, WatchFrame } from "../types.js";

/** The CLI the project's lead already runs on. */
export function leadCli(agents: Agent[]): "claude" | "codex" | undefined {
  const lead = agents.find((agent) => agent.lead);
  if (lead?.runtime === "claude-code") return "claude";
  if (lead?.runtime === "codex") return "codex";
  return undefined;
}

/** The task currently on screen, from the latest watch frame. */
export function runReport(frame: WatchFrame, runId: string): StatusReport | undefined {
  const listed = Object.values(frame.runs ?? {}).find((report) => report.run?.run_id === runId);
  if (listed?.run) return listed;
  if (frame.report?.run?.run_id === runId) return frame.report;
  return undefined;
}

// The CLI can read files even in read-only mode. Never interpolate free text
// (including the question), identifiers, paths, errors, mail or logs.
export const scopeQuestion = /偏|需求|範圍|遺漏|符合|漏掉|scope|逐項|比對|驗收條件|條件差異/i;
const topics: [RegExp, string][] = [
  [/耗時|多久|時間|慢|瓶頸|效率|time|slow/i, "分析耗時和最慢輪次，平行耗時不可相加當作總時間"],
  [scopeQuestion, "比對需求與成果及未完成步驟，未提及不代表未實作，無法判定語意時說明限制"],
  [/交付|成果|審|測試|驗|\bpr\b|合併|完成|deliver/i, "區分任務結果、驗證、獨審與可交付性"],
  [/卡|阻|問題|失敗|錯|等待|block/i, "分析阻塞與等待原因"],
  [/進度|目前|現在|剩|步驟|下一步|progress/i, "說明目前狀態、已完成及剩餘步驟"],
  [/用量|token|成本|額度/i, "說明輸出 token 用量，不能換算費用"],
];
export function focus(question: string) {
  return topics.filter(([pattern]) => pattern.test(question)).map(([, label]) => label);
}

const concepts = [
  "前端",
  "後端",
  "介面",
  "首頁",
  "手機",
  "桌機",
  "登入",
  "權限",
  "測試",
  "文件",
  "效能",
  "重構",
  "修復",
  "安全",
  "摘要",
  "進度",
  "快取",
  "部署",
  "API",
  "Web",
  "Runtime",
  "Solo",
  "Team",
  "UI",
  "CLI",
];
function mentions(text: string) {
  const sample = text.slice(0, 4000).toLowerCase();
  return concepts.filter((term) => sample.includes(term.toLowerCase()));
}
function choice(value: unknown, options: string) {
  return typeof value === "string" && options.split(" ").includes(value) ? value : "未知";
}
function count(n?: number) {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function progressPrompt(
  report: StatusReport,
  question = "",
  task?: string,
  recordedPR = false,
  conditions?: string[],
): string {
  const r = report.run!;
  const steps = r.steps ?? [];
  const wakes = r.wakes ?? [];
  const longest = wakes
    .filter((w) => count(w.duration_ms) !== null)
    .sort((a, b) => b.duration_ms - a.duration_ms)
    .slice(0, 4);
  const d = r.delivery;
  const end = r.ended_at
    ? Date.parse(r.ended_at)
    : r.state === "running" && r.live === true
      ? Math.floor(Date.now() / 10000) * 10000
      : NaN;
  const facts = {
    模式: r.solo_agent ? "Solo" : "Team",
    狀態: choice(r.state, "running interrupted ended waiting"),
    程序存在: typeof r.live === "boolean" ? r.live : null,
    已確認結果:
      r.outcome_verified === true ? choice(r.outcome, "completed partial blocked failed cancelled waiting") : "未知",
    逐項比對: conditions,
    需求提及: mentions(task || r.task_summary || ""),
    提問關注: mentions(question),
    已完成提及: mentions(
      steps
        .filter((s) => s.done)
        .slice(-12)
        .map((s) => s.text.slice(0, 200))
        .join(" "),
    ),
    目前步驟提及: mentions(r.current_step || ""),
    成果節錄提及: mentions(
      (r.result_head ?? [])
        .slice(0, 20)
        .map((x) => x.slice(0, 200))
        .join(" "),
    ),
    步驟: steps.length
      ? {
          總數: steps.length,
          完成: steps.filter((s) => s.done).length,
          未完成提及: mentions(
            steps
              .filter((s) => !s.done)
              .slice(0, 12)
              .map((s) => s.text.slice(0, 200))
              .join(" "),
          ),
        }
      : null,
    輪次: count(r.rounds),
    未答: count(r.ask?.unanswered),
    受阻整合: r.blocked_integrations?.length,
    連續失敗: count(r.failure?.attempts),
    需人工審查: r.needs_human_review === true,
    PR網址紀錄: recordedPR ? "有紀錄，未核對遠端" : "未知",
    交付狀態: choice(d?.state, "running waiting blocked in_review deliverable stopped"),
    驗證: choice(d?.evidence?.verification, "passed failed missing stale not_configured"),
    獨審: choice(d?.evidence?.review, "passed changes_requested failed exhausted missing stale not_required"),
    交付門檻: choice(d?.evidence?.gate, "passed rejected not_required"),
    執行歷時毫秒: count(end - Date.parse(r.started_at)),
    輸出tokens: count(r.output_tokens),
    喚醒次數: wakes.length,
    失敗次數: wakes.filter((w) => w.ok === false).length,
    最耗時喚醒: longest.map((w) => ({ 輪次: count(w.round), 毫秒: count(w.duration_ms), 成功: w.ok === true })),
  };
  const request = question ? focus(question).join("。") : "摘要目前進度、阻塞和待處理項目";
  const limit = conditions
    ? "依逐項比對的編號逐條說明差異與缺證項，限八項共八百字。僅比對局部文字，提問不是需求，字面相同也不能判為驗收通過。"
    : "限三句。";
  return `唯讀分析，不得使用工具、讀檔或執行指令。只依下列單次任務快照，以繁體中文純文字回答。${limit}缺少、null 或過期資料請說未知。無步驟勿估進度，勿推論測試通過、已交付或已開 PR。\n${request}\n${JSON.stringify(facts)}`;
}
