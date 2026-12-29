import type { Run, WatchFrame } from "../types";
import { awaitsReview, openReports, runLabel } from "./view";

export type Task = { project: string; run: Run };

export function tasks(projects: Map<string, WatchFrame>, hidden: Set<string>): Task[] {
  return [...projects]
    .flatMap(([project, frame]) => (hidden.has(project) ? [] : openReports(frame).flatMap(({ run }) => (run ? [{ project, run }] : []))))
    .sort((a, b) => Date.parse(b.run.ended_at || b.run.started_at) - Date.parse(a.run.ended_at || a.run.started_at));
}

export function status(run: Run) {
  if (!run.delivery && (run.ask?.unanswered || run.state === "waiting" || run.outcome === "waiting" || run.end_reason === "waiting")) return "等待回答";
  if (run.state === "running" && run.live === false) return "程序已停止";
  if (awaitsReview(run) && run.outcome !== "completed") return runLabel(run) + " · 待人工審查";
  return runLabel(run);
}

export function group(run: Run) {
  if (run.delivery?.state === "blocked" || run.delivery?.state === "in_review" || run.delivery?.state === "waiting") return "attention";
  if (run.blocked_integrations?.length || run.review_status === "pending" || run.ask?.unanswered || run.state === "waiting" || run.state === "interrupted" || awaitsReview(run)) return "attention";
  if (run.state === "running") return run.live === false ? "attention" : "running";
  if (run.outcome === "cancelled") return "history";
  return (run.outcome === "completed" || run.review_status === "passed") && run.outcome_verified ? "done" : "attention";
}

/** Text colour of the status in the task list. */
export function statusColor(run: Run) {
  if (run.delivery?.state === "stopped") return "text-ink/60";
  if (run.outcome === "failed" || (run.live === false && run.state === "running")) return "text-failed";
  const kind = group(run);
  if (kind === "attention") return "text-warn";
  if (kind === "running") return "text-signal";
  return kind === "done" ? "text-success" : "text-ink/60";
}

export function usage(rows: Task[], by: "agent" | "model") {
  const totals = new Map<string, number>();
  for (const { run } of rows)
    for (const wake of run.wakes ?? []) {
      if (wake.output_tokens == null) continue;
      const key = by === "agent" ? wake.agent : [wake.runtime, wake.model || "未知模型"].filter(Boolean).join(" / ");
      totals.set(key, (totals.get(key) ?? 0) + wake.output_tokens);
    }
  return [...totals].sort((a, b) => b[1] - a[1]);
}

export function blocker(run: Run) {
  if (run.ask?.unanswered) return `等待回答 ${run.ask.unanswered} 個問題`;
  if (run.state === "running" && run.live === false) return "程序已停止，請檢查是否續跑";
  if (run.blocked_integrations?.length) return run.blocked_integrations[0]?.reason || "整合受阻";
  if (run.delivery?.detail) return run.delivery.detail;
  if (run.failure) return `連續失敗 ${run.failure.attempts} 次`;
  if (awaitsReview(run) || run.review_status === "pending") return "請核對審查結果";
  if (run.state === "interrupted") return "執行中斷，請檢查是否續跑";
  return run.outcome_note;
}

export function actionLabel(run: Run) {
  if (run.ask?.unanswered) return "回答問題";
  if (group(run) === "done") return "查看成果";
  if (awaitsReview(run) || run.delivery?.state === "in_review") return "查看審查";
  return group(run) === "attention" ? "查看原因" : "查看進度";
}
