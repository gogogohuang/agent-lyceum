import type { Run } from "../types";
import type { EvidenceState } from "./evidence-controller";
import { blocker, status, statusColor } from "./task-data";
import { progress, runElapsed } from "./view";
import { useEffect, useState } from "react";
import { headers } from "./api";
import { TidyBadge } from "./TidyBadge";
import { tidyBadge } from "./run-state";

export function TaskProgress({ project, run, now, live }: { project: string; run: Run; now: number; live: "up" | "down" }) {
  const steps = run.steps ?? [];
  const badge = tidyBadge(run);
  const reason = blocker(run);
  return (
    <>
      <h1 className="mt-2 text-2xl font-semibold leading-snug tracking-tight">
        {run.task_summary || run.name || run.run_id}
        {badge && <TidyBadge info={badge} className="ml-2" />}
      </h1>
      <div className="mt-3 flex flex-wrap items-center gap-3 text-sm tabular-nums">
        <strong className={statusColor(run)}>
          {live === "down" && "已斷線 · 最後紀錄 · "}
          {status(run)}
        </strong>
        <span>{steps.length ? progress(run) : "未列步驟"}</span>
        {live === "up" && (run.ended_at || (run.state === "running" && run.live === true)) && (
          <span>經過 {runElapsed(run, now)}</span>
        )}
      </div>
      <OriginalTask key={JSON.stringify([project, run.run_id])} project={project} runId={run.run_id} />
      {live === "up" && run.live && run.state === "running" && run.current_step && (
        <p className="mt-3 font-medium text-signal">目前步驟　{run.current_step}</p>
      )}
      {reason && <p className="mt-3 text-sm font-medium">{reason}</p>}
      {run.delivery?.next?.map((item, i) => (
        <p key={i} className="mt-1 text-sm">
          下一步　{item.text}
        </p>
      ))}
    </>
  );
}

const labels: Record<string, string> = {
  passed: "✅ 通過", PASS: "✅ 通過", failed: "❌ 未通過", FAIL: "❌ 未通過",
  rejected: "❌ 未通過", changes_requested: "要求修改", exhausted: "審查次數已用完",
  missing: "缺少紀錄", stale: "已過期", not_configured: "未設定", not_required: "無需執行",
  BLOCKED: "受阻", "NOT RUN": "⏸ 尚未執行",
};

const label = (value?: string) => labels[value ?? ""] ?? "未知";

export function Acceptance({
  project,
  run,
  state,
  live,
}: {
  project: string;
  live: "up" | "down";
  run: Run;
  state: EvidenceState | null;
}) {
  const view = live === "up" && state?.project === project && state.run === run.run_id && !state.error && !state.loading ? state.current : null;
  const stale = view?.kind === "matrix" || (state?.project === project && state.run === run.run_id && state.history?.kind === "matrix" && state.history.freshness === "stale");
  const matrix = view?.kind === "matrix" && view.freshness === "current" ? view : null;
  const delivery = live === "up" && (!run.solo_agent || view?.kind === "legacy") ? run.delivery : undefined;
  const evidence = delivery?.evidence;
  const head = matrix?.sourceSha ?? evidence?.head;
  const version = head?.slice(0, 8);
  const rows: [string, string, React.ReactNode][] = [];
  if (version) {
    const files = run.delivery?.evidence.head === head ? run.delivery?.details?.files : undefined;
    rows.push(["程式變更", files === 0 ? "無變更" : files ? "✅ 已提交" : "已記錄版本",
      files == null ? version : version + "，" + files + " 個檔案"]);
  }
  const steps = run.steps ?? [];
  const current = steps.findIndex(step => !step.done && step.text === run.current_step);
  steps.forEach((step, i) => {
    const active = i === current && live === "up" && run.state === "running" && run.live === true;
    rows.push([step.text, step.done ? "✅ 已完成" : active ? "執行中" : "未完成",
      active ? "目前步驟" : step.done ? "Agent 回報" : "尚無完成紀錄"]);
  });
  if (run.verification?.trim()) {
    rows.push(["驗證說明", "Agent 回報", <span className="whitespace-pre-wrap">{run.verification}</span>]);
  }
  if (matrix) {
    for (const item of matrix.rows) {
      rows.push([item.label, label(item.status), [item.actual, item.reason].filter(Boolean).join(" · ") || item.ref || "無實測紀錄"]);
    }
    rows.push(["必要驗收", label(matrix.mandatory), "驗收矩陣 · " + version]);
    const review = matrix.review;
    rows.push(["獨立審查", review.approved ? label("passed") : review.verdict === "fail" ? label("failed")
      : review.verdict === "changes_requested" ? label(review.verdict) : !review.required ? "免審" : "⏸ 待審查",
      review.completed ? "審查判定 · " + (review.verdict ?? "未知") : "無完成紀錄"]);
    rows.push(["交付 Gate", label(matrix.delivery.eligible ? "passed" : "rejected"),
      matrix.blockers.join("、") || matrix.delivery.ref || version]);
  } else {
    for (const check of delivery?.details?.checks ?? []) {
      rows.push([check.name, label(check.passed ? "passed" : "failed"), "Dispatcher · " + check.result]);
    }
    rows.push(["測試／驗證", label(evidence?.verification), delivery?.reason.startsWith("verification_") ? delivery.detail : version ?? "缺少可核實的驗證紀錄"]);
    const runtime = delivery?.details?.reviewerRuntime;
    rows.push([runtime ? runtime + " 獨立審查" : "獨立審查", evidence?.review === "missing" ? "⏸ 待審查" : label(evidence?.review),
      delivery?.details?.gateReason === "no-entry" ? "無審查紀錄" : delivery?.reason.startsWith("review_") ? delivery.detail : version ?? "無可核實紀錄"]);
    rows.push(["交付 Gate", label(evidence?.gate), delivery?.details?.gateReason ?? delivery?.detail ?? (view && "blockers" in view ? view.blockers.join("、") : undefined) ?? "無可核實紀錄"]);
  }
  return (
    <>
      <h2 className="text-lg font-semibold">任務進度與驗收</h2>
      {live === "down" && <p className="text-sm text-warn">已斷線，以下為最後紀錄，無法確認目前驗收狀態。</p>}
      {run.solo_agent && !matrix && !evidence && (
        <p className="mt-2 text-sm text-warn">
          {stale ? "驗收證據已過期" : "尚無可確認的驗收證據"}，詳見進階紀錄。
        </p>
      )}
      <table aria-label="任務進度與驗收" className="mt-3 w-full table-fixed text-left text-sm leading-relaxed [&_th]:px-2 [&_th]:py-2 [&_td]:p-2 [&_tr]:align-top">
        <thead className="bg-wall text-ink/70"><tr>
          <th scope="col" className="w-[30%]">項目</th><th scope="col" className="w-24 sm:w-36">狀態</th><th scope="col">最新證據</th>
        </tr></thead>
        <tbody className="divide-y divide-line">
          {rows.map(([item, value, proof], i) => (
            <tr key={i} className={value.startsWith("❌") ? "bg-failed-soft" : value === "執行中" ? "bg-signal-soft" : ""}>
              <th scope="row" className="font-medium">{item}</th>
              <td className={value.startsWith("❌") ? "text-failed" : value.startsWith("✅") ? "text-signal" : ""}>{value}</td>
              <td className="text-ink/80">{proof}</td>
            </tr>
          ))}
          <PullRequest key={JSON.stringify([project, run.run_id, run.ended_at, run.pr_number, live])} number={run.pr_number} project={project} runId={run.run_id} live={live} />
        </tbody>
      </table>
    </>
  );
}

async function source(project: string, runId: string, mode: "pr" | "task", signal: AbortSignal) {
  const response = await fetch("/summary", {
    method: "POST",
    headers: headers(),
    redirect: "error",
    signal,
    body: JSON.stringify({ project, runId, mode }),
  });
  if (!response.ok) throw Error();
  const data = await response.json();
  if (typeof data.text !== "string") throw Error();
  return data.text as string;
}

function PullRequest({ project, runId, live, number }: { project: string; runId: string; live: "up" | "down"; number?: string }) {
  const [record, setRecord] = useState<string>();
  const read = async () => {
    setRecord("讀取中…");
    try {
      setRecord(await source(project, runId, "pr", AbortSignal.timeout(10000)));
    } catch {
      setRecord("無法讀取");
    }
  };
  const found = record?.startsWith("https://github.com/");
  return (
    <tr>
      <th scope="row" className="font-medium">PR</th>
      <td>{number || found ? "已建立" : "未知"}</td>
      <td>{found && record ? (
        <a className="text-signal underline" href={record} rel="noreferrer" target="_blank">
          #{record.split("/").at(-1)}（本機紀錄）
        </a>
      ) : (
        <>
          {record ?? (number ? "#" + number + "（本機紀錄）" : "本機無可核實紀錄")}
          {live === "up" && <button className="ml-2 text-signal underline" disabled={record === "讀取中…"} onClick={read}>
            {number ? "取得連結" : "查閱 PR 紀錄"}
          </button>}
        </>
      )}</td>
    </tr>
  );
}

function OriginalTask({ project, runId }: { project: string; runId: string }) {
  const [text, setText] = useState<string>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void source(project, runId, "task", controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setText(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setText("無法讀取原文，標題僅為任務摘要。");
      });
    return () => controller.abort();
  }, [project, runId, open]);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)} className="mt-2 text-sm">
      <summary className="cursor-pointer py-2 text-signal">原始需求</summary>
      <p className="max-h-72 overflow-auto whitespace-pre-wrap leading-relaxed">{text ?? "讀取中…"}</p>
    </details>
  );
}
