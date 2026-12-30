import type { Run } from "../types";
import { sessionMetrics, sessionSummary } from "./run-overview";

type History = NonNullable<Run["session_history"]>;
type Attempt = History["timeline"][number];

const decisions: Record<string, string> = {
  fresh: "開新對話", resume: "續用對話", handoff: "交接到新對話", retry: "重試", unknown: "決策未知",
};
const reasons: Record<string, string> = {
  continuous: "延續上次工作", "first-wake": "首次執行", isolated: "獨立執行",
  "context-compacted": "上下文已壓縮", "context-limit": "接近視窗上限",
  "context-unknown": "無法確認視窗用量", "resume-failed": "無法恢復上次對話",
  "model-changed": "模型或 Runtime 已變更", "workspace-changed": "工作區已變更",
  "retry-fresh": "改用新對話重試", "task-changed": "任務已更新", "stage-changed": "進入新階段",
  "knowledge-changed": "知識或權限已變更", "handoff-failed": "交接失敗", unknown: "原因未知",
};
const recovery: Record<string, string> = {
  verified: "交接檢查通過", stale: "交接資料已過期", invalid: "交接資料無效", unavailable: "無法取得交接資料",
};

function AttemptDetails({ row }: { row: Attempt }) {
  const metrics = sessionMetrics(row);
  const check = recovery[row.recovery] ?? (row.decision === "handoff" ? "缺少交接檢查紀錄" : null);
  const reason = row.reason === row.decision ? "" : reasons[row.reason] ?? row.reason;
  return (
    <li>
      <details>
        <summary className="cursor-pointer py-3 leading-relaxed">
          <span className="mr-2 text-ink/70">{row.round == null ? "輪次未知" : "第 " + row.round + " 輪"} · {row.agent} / {row.runtime}</span>
          <strong>{decisions[row.decision] ?? row.decision}</strong>
          {reason && " · " + reason}
          {row.completed === false && <strong className="ml-2 text-failed">嘗試失敗</strong>}
          {check && <span className={row.recovery === "verified" ? "ml-2 text-signal" : "ml-2 text-warn"}>{check}</span>}
        </summary>
        <div className="space-y-1 rounded-lg bg-wall p-3 text-ink/80 tabular-nums">
          <p>Session　{row.previous?.slice(0,8) ?? "—"} → {row.session?.slice(0,8) ?? "未知"}</p>
          <p>視窗　{metrics.context}</p>
          <p>本次用量（tokens）　{metrics.usage}</p>
          <p>Prompt　{metrics.prompt}</p>
          {check && <p>{metrics.recovery}</p>}
        </div>
      </details>
    </li>
  );
}

export function SessionHistory({ history }: { history: History }) {
  const rows = [...history.timeline].reverse();
  const failures = rows.filter(row => row.completed === false).length;
  const handoffs = rows.filter(row => row.decision === "handoff").length;
  const list = (items: Attempt[]) => (
    <ol className="divide-y divide-line">
      {items.map(row => <AttemptDetails key={row.agent + "/" + row.attempt} row={row} />)}
    </ol>
  );
  return (
    <section className="text-sm">
      <h3 className="text-base font-semibold">Session 歷程</h3>
      <p className="mt-1">共 {rows.length} 次嘗試 · {handoffs} 次交接決策 · {failures} 次已知失敗</p>
      {history.incomplete && <p className="text-warn">部分紀錄不完整。</p>}
      {list(rows.slice(0, 3))}
      {rows.length > 3 && <details>
        <summary className="cursor-pointer py-2 text-signal">查看較早的 {rows.length - 3} 次嘗試</summary>
        {list(rows.slice(3))}
      </details>}
      <details>
        <summary className="cursor-pointer py-2 text-ink/70">視窗用量統計</summary>
        {sessionSummary(history)}用量變化無法直接換算費用。
      </details>
    </section>
  );
}
