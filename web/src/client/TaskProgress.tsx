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
          {live === "down" && "最後紀錄 · "}
          {status(run)}
        </strong>
        <span>{steps.length ? progress(run) : "未列步驟"}</span>
        {live === "up" && (run.ended_at || (run.state === "running" && run.live === true)) && (
          <span>經過 {runElapsed(run, now)}</span>
        )}
      </div>
      <OriginalTask key={JSON.stringify([project, run.run_id])} project={project} runId={run.run_id} />
      <h2 className="mt-3 text-lg font-semibold">任務進度</h2>
      <dl className="mt-2 divide-y divide-line text-sm">
        {[true, null, false].map((done) => {
          const items = steps.filter((step) => step.done === done);
          const current =
            live === "down"
              ? "已斷線，狀態未知"
              : run.state === "running" && run.live !== false
                ? run.current_step || "沒有目前步驟紀錄"
                : status(run);
          return (
            <div
              key={String(done)}
              className={"grid grid-cols-[5rem_minmax(0,1fr)] px-2 py-3 " + (done === null ? "bg-signal-soft" : "")}
            >
              <dt className="font-semibold">{done === null ? "目前" : done ? "已完成" : "剩餘"}</dt>
              <dd>
                {done === null ? (
                  current
                ) : !steps.length ? (
                  "無步驟紀錄"
                ) : items.length ? (
                  <ul className="max-h-40 space-y-1 overflow-auto">
                    {items.map((step, i) => (
                      <li key={i}>{step.text}</li>
                    ))}
                  </ul>
                ) : done ? (
                  "尚無完成紀錄"
                ) : (
                  "已列步驟均完成"
                )}
              </dd>
            </div>
          );
        })}
      </dl>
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
  passed: "通過",
  failed: "失敗",
  missing: "缺少紀錄",
  stale: "過期",
  not_configured: "未設定",
  changes_requested: "要求修改",
  exhausted: "次數已用完",
  not_required: "無需執行",
  rejected: "拒絕",
  PASS: "通過",
  FAIL: "失敗",
  BLOCKED: "受阻",
  "NOT RUN": "未執行",
};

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
  const view = state?.project === project && state.run === run.run_id && !state.error && !state.loading ? state.current : null;
  const matrix = view?.kind === "matrix" && view.freshness === "current" ? view : null;
  const evidence = !run.solo_agent || view?.kind === "legacy" ? run.delivery?.evidence : undefined;
  const checks = matrix?.rows.filter((row) => row.kind === "check") ?? [];
  const unknown = "未知";
  const facts: [string, React.ReactNode][] = [
    [
      "測試／驗證",
      matrix
        ? checks.length
          ? `${checks.filter((r) => r.status === "PASS").length} / ${checks.length} 項通過`
          : "無檢查項目"
        : (labels[evidence?.verification ?? ""] ?? unknown),
    ],
    [
      "獨立審查",
      matrix
        ? matrix.review.approved
          ? "通過"
          : !matrix.review.required
            ? "免審"
            : "未核准"
        : (labels[evidence?.review ?? ""] ?? unknown),
    ],
    ["交付條件", matrix ? (matrix.delivery.eligible ? "符合" : "未符合") : (labels[evidence?.gate ?? ""] ?? unknown)],
    [
      "PR",
      <PullRequest
        key={JSON.stringify([project, run.run_id, run.ended_at, live])}
        project={project}
        runId={run.run_id}
        live={live}
      />,
    ],
  ];
  return (
    <>
      <h2 className="text-lg font-semibold">成果與驗收</h2>
      {live === "down" && <p className="text-sm text-warn">已斷線，以下為最後紀錄，無法確認目前驗收狀態。</p>}
      {run.solo_agent && !matrix && !evidence && (
        <p className="mt-2 text-sm text-warn">
          {view?.kind === "matrix" ? "驗收證據已過期" : "尚無可確認的驗收證據"}，詳見進階紀錄。
        </p>
      )}
      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm lg:grid-cols-4">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt className="text-ink/70">{label}</dt>
            <dd className="mt-1 font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
      {matrix && <p className="mt-3 text-sm">必要驗收　{labels[matrix.mandatory]}</p>}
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

function PullRequest({ project, runId, live }: { project: string; runId: string; live: "up" | "down" }) {
  const [record, setRecord] = useState<string>();
  const read = async () => {
    setRecord("讀取中…");
    try {
      setRecord(await source(project, runId, "pr", AbortSignal.timeout(10000)));
    } catch {
      setRecord("無法讀取");
    }
  };
  return (
    <>
      {record?.startsWith("https://github.com/") ? (
        <a className="text-signal underline" href={record} rel="noreferrer" target="_blank">
          #{record.split("/").at(-1)}（本機紀錄）
        </a>
      ) : (
        record
      )}
      <button className="block min-h-10 text-signal underline" disabled={live === "down" || record === "讀取中…"} onClick={read}>
        查閱 PR 紀錄
      </button>
    </>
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
