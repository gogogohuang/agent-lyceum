import type { Mode } from "./modes";
import { createGate, pendingFor, subscribePending, type Permission } from "./evidence-actions";
import type { EvidenceState } from "./evidence-controller";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { CommandId } from "../commands";
import type { Run } from "../types";
import { AnswerDialog } from "./AnswerDialog";
import { ReportsDialog } from "./ReportsDialog";
import { CommandDialog } from "./CommandDialog";
import { isIdleRun, isRunControlLocked } from "./run-state";
import { forgetDeletedSummaries } from "./summary-cleanup";

import type { evidenceView } from "./evidence-view";

type Open = { id: CommandId; initial?: Record<string, unknown>; title?: string } | "answer" | "reports" | undefined;

const btn = "action min-h-11 px-3 text-sm";

export function RunActions({ project, run, mode, roster, evidence, snapshot, reconcile }: { reconcile: (deny: boolean) => void; snapshot?: EvidenceState["current"]; evidence?: ReturnType<typeof evidenceView>; project: string; run?: Run; mode: Mode; roster: string[] }) {
  const [open, setOpen] = useState<Open>();
  const close = () => setOpen(undefined);
  const solo = mode === "solo";
  const title = solo ? "新增 Solo 任務" : "新增 Team 任務";
  const owner = run?.solo_agent && roster.includes(run.solo_agent) ? run.solo_agent : roster.length === 1 ? roster[0] : undefined;
  const idle = isIdleRun(run);
  const waiting = !!run?.ask && run.ask.unanswered > 0;
  const locked = isRunControlLocked(run);
  // ProjectView keys this component by the exact project and run.
  const [gate] = useState(() => createGate({ project, run: run?.run_id ?? "" }, reconcile, solo));
  const phase = useSyncExternalStore(subscribePending,
    () => solo && run ? pendingFor(project, run.run_id)?.phase : undefined, () => undefined);
  const pending = phase === "job" || phase === "refresh";
  const answer = !pending && !locked && waiting && (!solo || !!evidence?.allowAnswer);
  const resume = !pending && idle && !locked && (!solo || (!waiting && !!evidence?.allowResume));
  const completed = run?.outcome === "completed" && snapshot?.kind === "matrix" && snapshot.taskOutcome === "completed";
  const permission: Permission = !resume ? "blocked" : !solo || snapshot?.kind === "legacy" ? "legacy"
    : snapshot?.kind !== "matrix" ? "blocked" : snapshot.canResume ? completed ? "both" : "resume"
    : completed ? "followup" : "blocked";
  const active = open === "answer" && answer ? "answer" : permission;
  useLayoutEffect(() => {
    gate.update(active);
    return () => gate.update(null);
  }, [gate, active]);
  return (
    <>
      <div role="toolbar" aria-label="操作" className="flex flex-wrap gap-2">
        {!solo && roster.length === 1 ? (
          <p className="basis-full text-sm text-ink/70">這個專案只有一位成員，請切到 Solo 新增任務。</p>
        ) : (
          <button type="button" className="action action-primary min-h-11 px-4 text-sm"
            disabled={locked || roster.length === 0} onClick={() => setOpen({ id: "run", title, initial: solo ? { agent: owner } : undefined })}>
            {title}
          </button>
        )}
        {waiting && run && (
          <button type="button" className={`${btn} action-warning`} disabled={!answer} onClick={() => setOpen("answer")}>
            回答問題（{run.ask?.unanswered}）
          </button>
        )}
        {idle && run && (
          <>
            <button type="button" className={btn} disabled={!resume} onClick={() => setOpen({ id: "resume", initial: { run: run.run_id } })}>
              續跑／追問
            </button>
            <button type="button" className={`${btn} action-danger`} disabled={isRunControlLocked(run, "clear")} onClick={() => setOpen({ id: "clear", initial: { run: run.run_id } })}>
              刪除這次任務
            </button>
          </>
        )}
        {run && (
          <button type="button" className={btn} disabled={locked} onClick={() => setOpen("reports")}>
            查看報告
          </button>
        )}
        <button type="button" className={btn} disabled={locked} onClick={() => setOpen({ id: "tidy", initial: run ? { run: run.run_id } : undefined })}>
          整理記憶
        </button>
        <button type="button" className={btn} disabled={locked} onClick={() => setOpen({ id: "doctor" })}>
          檢查設定
        </button>
        {pending && <p role="status" className="basis-full text-sm text-ink/70">等待續跑工作結束並更新驗證證據。</p>}
        {locked && <p className="text-pretty basis-full text-sm text-ink/70">這個任務已 tidy，除了刪除以外不能再操作。</p>}
      </div>
      {open && open !== "answer" && open !== "reports" && <CommandDialog id={open.id} open title={open.title}
        guarded={open.id === "resume" ? { gate, permission } : undefined}
        fixed={open.id === "resume" ? { project, run: run?.run_id } : open.id === "run" && !solo ? { project, agent: "" } : { project }}
        fieldOptions={open.id === "run" && solo ? { agent: roster } : undefined} initial={open.initial} onShortResult={forgetDeletedSummaries} onClose={close} />}
      {run && <ReportsDialog project={project} runId={run.run_id} open={open === "reports"} onClose={close} />}
      {run && <AnswerDialog gate={gate} allowed={answer} project={project} runId={run.run_id} open={open === "answer"} onClose={close} />}
    </>
  );
}
