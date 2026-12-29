import { TaskProgress, Acceptance } from "./TaskProgress";
import { RunOverview } from "./RunOverview";
import { sessionMetrics, sessionSummary } from "./run-overview";
import type { Mode } from "./modes";
import { SoloView, SoloActivity } from "./SoloView";
import { Button } from "@base-ui/react/button";
import { Collapsible } from "@base-ui/react/collapsible";
import type { Run, StatusReport, WatchFrame } from "../types";
import { TeamFlow } from "./TeamFlow";
import { AgentTree } from "./AgentTree";
import { cn } from "./cn";
import { RunActions } from "./RunActions";
import { Timeline } from "./Timeline";
import { TokenChart } from "./TokenChart";
import { MailBody } from "./MailBody";
import { readableError, resultRows, splitNote } from "./prose";
import { ProgressSummary } from "./ProgressSummary";
import { isRunControlLocked, tidyBadge } from "./run-state";
import { TidyBadge } from "./TidyBadge";
import { awaitsReview, cacheText, focusReport, openReports, progress, runElapsed, runLabel, tokenText, workingAgents } from "./view";

import { getJob } from "./api";
import { pendingFor, refreshed, subscribePending, terminal } from "./evidence-actions";
import { startPoll } from "./poll";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { EvidencePanel } from "./EvidencePanel";
import { createEvidenceController, type EvidenceState } from "./evidence-controller";
import { evidenceView } from "./evidence-view";

function useEvidence(project: string, run: string | undefined, report: StatusReport | undefined, live: "up" | "down") {
  const [state, publish] = useState<EvidenceState | null>(null);
  const [denied, deny] = useState(false);
  const [controller] = useState(() => createEvidenceController(next => {
    publish(next);
    if (next.current) refreshed(next.project, next.run);
  }));
  const pending = useSyncExternalStore(subscribePending,
    () => run ? pendingFor(project, run) : undefined, () => undefined);
  useLayoutEffect(() => {
    if (!run || denied || pending?.phase !== "job") return;
    return startPoll(() => getJob(pending.id, AbortSignal.timeout(10000)), job => {
      if (job?.id !== pending.id || job.state !== "ended") return;
      // Invalidation discards a pre-terminal flight via the controller's trailing read.
      if (terminal(project, run, job.id)) controller.invalidate(project);
    }, 2000);
  }, [controller, project, run, denied, pending]);
  const previous = useRef<StatusReport | undefined>(undefined);
  useLayoutEffect(() => {
    if (!run || denied) return;
    const visible = () => !document.hidden;
    const change = () => controller.setVisible(visible());
    controller.start(project, run, visible());
    document.addEventListener("visibilitychange", change);
    return () => {
      document.removeEventListener("visibilitychange", change);
      controller.dispose();
      previous.current = undefined;
    };
  }, [controller, project, run, denied]);
  // modeFrame recreates the wrapper on unrelated events but retains each run report.
  useLayoutEffect(() => {
    if (!run) return;
    if (previous.current && live === "up") controller.invalidate(project);
    previous.current = report;
  }, [controller, project, run, report, live]);
  const reconcile = (stop: boolean) => {
    if (stop) {
      controller.dispose();
      deny(true);
    } else controller.refresh();
  };
  const selected = state?.project === project && state.run === run ? state : null;
  return {
    reconcile,
    state: denied ? { project, run: run ?? "", error: 403, current: null, history: null, loading: false } : selected,
    refresh: controller.refresh,
  };
}

export function ProjectView({
  mode,
  name,
  frame,
  runId,
  now,
  onRun,
  live,
}: {
  mode: Mode;
  name: string;
  frame: WatchFrame;
  runId?: string;
  now: number;
  onRun: (id: string) => void;
  live: "up" | "down";
}) {
  const reports = openReports(frame);
  const current = runId ? reports.find((report) => report.run?.run_id === runId) : focusReport(frame);
  const target = frame.error ? undefined : current?.run?.solo_agent ? current.run.run_id : undefined;
  const { state, refresh, reconcile } = useEvidence(name, target, current, live);
  if (frame.error) {
    return (
      <article className="enter animate-in fade-in p-6 duration-200">
        <h1 className="text-balance text-2xl font-semibold tracking-tight">{name}</h1>
        <p className="text-pretty mt-3 text-sm text-failed">{frame.error}</p>
        <p className="text-pretty mt-2 text-sm">在終端執行 agent-lyceum status -p {name} 看這個專案。</p>
      </article>
    );
  }
  if(runId && !current) return <p className="p-6">找不到這次任務。<a href="#!history" className="text-signal">返回歷史紀錄</a></p>;
  const run = current?.run;
  const evidence = run && target ? evidenceView(run, name, live === "up" ? state : null) : undefined;
  const summary = evidence?.summary ?? run;
  const agents = current?.agents ?? frame.report?.agents ?? [];
  const roster = [...new Set((frame.report?.agents ?? agents).map((agent) => agent.role ?? agent.name))];
  const solo = mode === "solo";
  const working = workingAgents(agents, run);
  return (
    <div className="enter animate-in fade-in grid w-full grid-cols-[minmax(0,1fr)] gap-4 [overflow-wrap:anywhere] p-3 duration-200 sm:gap-6 sm:p-4 lg:grid-cols-[minmax(0,1fr)_18rem] lg:p-6 2xl:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex min-w-0 flex-col gap-4 sm:gap-6">
        <header className="panel p-4 sm:p-5">

          <p className="eyebrow text-signal">{solo ? "Solo · 單人任務" : "Team · 團隊協作"}　/　{name}</p>
          {run ? (
            <TaskProgress project={name} run={summary ?? run} live={live} now={now} />
          ) : (
            <>
              <h1 className="text-balance mt-2 text-2xl font-semibold tracking-tight">還沒有 {solo ? "Solo" : "Team"} 任務</h1>
              <p className="text-pretty mt-3 text-sm">{solo ? "選擇一位 agent 開始任務，並在這裡追蹤執行與審查結果。" : "團隊成員列在下面。"}</p>
            </>
          )}
          <div className="mt-4">
            <RunActions key={JSON.stringify([name, run?.run_id])} reconcile={reconcile} snapshot={state?.current} evidence={evidence} mode={mode} roster={roster} project={name} run={run} />
          </div>
        </header>
        {run && <>
          <section className="panel p-4 sm:p-5">
            <Acceptance project={name} live={live} run={run} state={live === "up" ? state : null} />
            {run.result_head?.length ? <Result lines={run.result_head} /> : <p className="mt-3 text-sm text-ink/70">尚無成果節錄</p>}
          </section>
          <ProgressSummary key={JSON.stringify([name, run.run_id])} project={name} run={run} available={live === "up" && !isRunControlLocked(run)} />
        </>}
        <details className="panel p-4" open={!run}>
          <summary className="cursor-pointer py-2 font-medium">進階紀錄 · 執行者、郵件、時間軸與證據</summary>
          <div className="mt-4 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
          {summary && <Metrics historical={evidence?.historical} run={summary} now={now} />}
          {summary && <div className="mt-4"><RunOverview run={summary} live={live} /><a className="text-sm text-signal" href={"#!decisions/"+encodeURIComponent(name)+"/"+encodeURIComponent(summary.run_id)}>查看相關 ADR</a></div>}
          {target && state && <EvidencePanel key={JSON.stringify([name, target])} state={live === "up" ? state : { ...state, current: null }} refresh={refresh} />}
          {run?.ask && run.ask.unanswered > 0 && (
            <p className="text-pretty mt-4 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn">
              等待回答 {run.ask.unanswered}/{run.ask.total}。檔案在 {run.ask.path}
            </p>
          )}
          {run?.failure && (
            <div className="mt-4 rounded-lg border border-failed/40 bg-failed-soft px-3 py-2">
              <p className="text-sm text-failed">
                {run.failure.agent} 連續失敗 {run.failure.attempts} 次
              </p>
              {run.failure.error && <p className="text-pretty mt-1 text-sm leading-relaxed text-failed">{readableError(run.failure.error)}</p>}
            </div>
          )}
          {!solo && <TeamFlow agents={agents} run={run} live={live} />}
          {run && <Facts report={current} />}
          {solo ? run && <SoloActivity run={run}/> : <>
            {working.length > 0 && <AgentTree agents={agents} run={run} now={now} />}
            <Timeline run={run} agents={agents} now={now} />
            {working.length === 0 && <AgentTree agents={agents} run={run} now={now} />}
          </>}
          <TokenChart run={run} />
          {run?.session_history?.timeline.length ? <section className="overflow-x-auto">
            <h3 className="font-semibold">Session 歷程</h3>
            <p className="text-sm">{sessionSummary(run.session_history)}{run.session_history.incomplete && "部分紀錄不完整。"}用量變化無法直接換算費用。</p>
            <table className="w-full text-left text-sm">
              <thead><tr>{["輪次","執行者","Session","決策與原因","視窗用量 (tokens)","本次嘗試用量 (tokens)","Prompt (bytes)","交接檢查"].map(h=><th key={h}>{h}</th>)}</tr></thead>
              <tbody>{run.session_history.timeline.map(r=>{
                const metrics = sessionMetrics(r);
                return <tr key={r.agent+"/"+r.attempt}>
                <td>{r.round??"未知"}</td><td>{r.agent} · {r.runtime}</td>
                <td>{r.previous?.slice(0,8)??"—"} → {r.session?.slice(0,8)??"未知"}</td>
                <td>{r.decision} · {r.reason}</td><td>{metrics.context}</td><td>{metrics.usage}</td><td>{metrics.prompt}</td>
                <td>{r.recovery}<br />{metrics.recovery}</td>
              </tr>})}</tbody>
            </table>
          </section> : null}
          </div>
        </details>
      </div>
      <History reports={reports} currentId={run?.run_id} summary={summary} onRun={onRun} />
    </div>
  );
}

function Metrics({ run, now, historical }: { historical?: boolean; run: Run; now: number }) {
  const cache = cacheText(run.cache_read_tokens, run.cache_write_tokens);
  const gone = run.live === false && run.state === "running";
  return (
    <>
      {run.solo_agent ? (
        <SoloView historical={historical} run={run} now={now} />
      ) : (
        <dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 2xl:grid-cols-5">
          <div className="col-span-2 rounded-lg bg-wall px-3 py-2 sm:col-span-1">
            <dt className="eyebrow">狀態</dt>
            <dd className={cn("mt-1 flex items-center gap-2 text-base font-semibold", stateClass(run))}>
              {run.state === "running" && <span aria-hidden className="pulse-dot size-2 rounded-full bg-signal" />}{runLabel(run)}
            </dd>
            {gone && <p className="mt-1 text-sm text-failed">程序已不存在</p>}
          </div>
          <Cell label="輪次" value={`第 ${run.rounds} 輪`} />
          <Cell label="輸出 token" value={tokenText(run.output_tokens)} />
          <Cell label="已經過" value={runElapsed(run, now)} />
          <Cell label="進度" value={progress(run)} />
        </dl>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-x-4">
        {cache && <p className="font-mono text-sm tabular-nums text-ink/70">{cache}</p>}
      </div>
      {!run.solo_agent && run.current_step && <p className="text-pretty mt-3 text-sm text-ink/80"><span className="eyebrow mr-2">目前</span>{run.current_step}</p>}
    </>
  );
}

function Cell({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-wall px-3 py-2">
      <dt className="eyebrow">{label}</dt>
      <dd className="mt-1 font-mono text-base tabular-nums">{value}</dd>
    </div>
  );
}

function History({ reports, currentId, summary, onRun }: { summary?: Run; reports: StatusReport[]; currentId?: string; onRun: (id: string) => void }) {
  return (
    <aside className="panel p-3 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-6.5rem)] lg:self-start lg:overflow-y-auto">
      <h2 className="eyebrow">任務紀錄 · {reports.length}</h2>
      {reports.length === 0 ? (
        <p className="text-pretty mt-3 text-sm">這個專案還沒有任務。</p>
      ) : (
        <div className="mt-3 max-lg:flex max-lg:gap-2 max-lg:overflow-x-auto [&>button]:max-lg:w-64 [&>button]:max-lg:shrink-0">
          {reports.map((report) => {
            const run = report.run;
            if (!run) return null;
            const selected = run.run_id === currentId;
            const badge = tidyBadge(run);
            return (
              <Button
                key={run.run_id}
                type="button"
                aria-current={selected ? "true" : undefined}
                className={cn(
                  "block min-h-11 w-full rounded-lg border px-3 py-2.5 text-left",
                  selected ? "border-signal/30 bg-signal-soft" : "border-transparent hover:bg-wall/70",
                )}
                onClick={() => onRun(run.run_id)}
              >
                <span className="flex items-baseline justify-between gap-3 font-mono text-xs tabular-nums">
                  <span className="text-ink/70">{when(run.started_at)}</span>
                  <span className={stateClass(run)}>{runLabel(selected && summary ? summary : run)}</span>
                </span>
                {run.solo_agent && <span className="mt-2 block font-mono text-xs text-signal">{run.solo_agent}</span>}
                <span className={cn("text-pretty mt-1 block text-sm", selected && "font-medium")}>{run.task_summary || run.name || run.run_id}{badge && <TidyBadge info={badge} className="ml-2" />}</span>
              </Button>
            );
          })}
        </div>
      )}
    </aside>
  );
}

function Facts({ report }: { report: StatusReport | undefined }) {
  const run = report?.run;
  if (!run) return null;
  const steps = run.steps ?? [];
  if (!steps.length && !run.queue?.length && !run.blocked_integrations?.length && !run.notes?.length && !report?.memory_advice?.length && !run.result_head?.length) return null;
  return (
    <section className="panel p-3 sm:p-4">
      <h2 className="text-balance text-base font-semibold">這次任務</h2>
      <div className="grid gap-x-8 md:grid-cols-2 2xl:grid-cols-3">
      {steps.length > 0 && (
        <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm">
          {steps.map((step) => (
            <li key={step.text} className={cn("text-pretty", step.done && "text-ink/60 line-through")}>
              {step.text}
            </li>
          ))}
        </ol>
      )}
      {(run.queue ?? []).length > 0 && (
        <div className="mt-6">
          <details><summary className="cursor-pointer text-sm">佇列（{run.queue.length}）</summary>
          {(run.queue ?? []).map((mail, index) => (
            <div key={`${index}-${mail.agent}-${mail.subject}`}>
              <p className="mt-4 text-sm text-ink/60">{mail.agent}</p>
              <MailBody mail={mail} />
            </div>
          ))}</details>
        </div>
      )}
      {(run.blocked_integrations ?? []).length > 0 && (
        <div className="mt-6">
          <h3 className="eyebrow text-balance">受阻的整合</h3>
          {(run.blocked_integrations ?? []).map((item) => (
            <div key={`${item.agent}-${item.branch}`} className="mt-3">
              <p className="text-sm">
                {item.agent} <span className="text-ink/60">{item.branch}</span>
              </p>
              <p className="text-pretty mt-1 text-sm leading-relaxed">{item.reason}</p>
            </div>
          ))}
        </div>
      )}
      {(run.notes ?? []).length > 0 && (
        <div className="mt-6">
          <h3 className="eyebrow text-balance">備註</h3>
          {(run.notes ?? []).map((note, index) => (
            <Note key={`${index}-${note.slice(0, 24)}`} text={note} />
          ))}
        </div>
      )}
      {(report?.memory_advice ?? []).length > 0 && (
        <div className="mt-6">
          <h3 className="eyebrow text-balance">記憶建議</h3>
          {(report?.memory_advice ?? []).map((item) => (
            <Advice key={item} text={item} />
          ))}
        </div>
      )}
      {(run.result_head ?? []).length > 0 && <Result lines={run.result_head ?? []} />}
      </div>
    </section>
  );
}

function Note({ text }: { text: string }) {
  const { head, body } = splitNote(text);
  const short = readableError(body);
  const more = body.length > short.length + 40;
  return (
    <Collapsible.Root className="group mt-3">
      {head && <p className="text-sm">{head}</p>}
      <p className={cn("text-pretty text-sm leading-relaxed", head && "mt-1")}>{short}</p>
      {more && (
        <>
          <Collapsible.Trigger className="mt-1 text-sm text-ink/60">
            <span className="group-data-[open]:hidden">展開全文</span>
            <span className="hidden group-data-[open]:inline">收合全文</span>
          </Collapsible.Trigger>
          <Collapsible.Panel>
            <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-ink/80">{body}</p>
          </Collapsible.Panel>
        </>
      )}
    </Collapsible.Root>
  );
}

function Advice({ text }: { text: string }) {
  const split = text.indexOf(":");
  if (split === -1) return <p className="text-pretty mt-2 text-sm leading-relaxed">{text}</p>;
  return (
    <div className="mt-3">
      <p className="text-sm">{text.slice(0, split).trim()}</p>
      <p className="text-pretty mt-0.5 text-sm leading-relaxed text-ink/80">{text.slice(split + 1).trim()}</p>
    </div>
  );
}

function Result({ lines }: { lines: string[] }) {
  return (
    <div className="mt-6">
      <h3 className="eyebrow text-balance">結果</h3>
      {resultRows(lines).map((row, index) => {
        if (row.kind === "title") return <p key={index} className="text-pretty mt-2 text-base font-semibold leading-snug">{row.text}</p>;
        if (row.kind === "label") return <p key={index} className="mt-3 text-sm text-ink/60">{row.text}</p>;
        if (row.kind === "fact") {
          return (
            <p key={index} className="mt-2 flex gap-3 text-sm">
              <span className="w-16 shrink-0 sm:w-20 text-ink/60">{row.text}</span>
              <span>{row.extra}</span>
            </p>
          );
        }
        return <p key={index} className="text-pretty mt-2 leading-relaxed">{row.text}</p>;
      })}
    </div>
  );
}

function when(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-Hant", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function stateClass(run: Run): string {
  if (run.state === "running") return "text-signal";
  if (run.outcome === "failed") return "text-failed";
  if (awaitsReview(run) || run.review_status === "pending") return "text-warn";
  return "text-ink";
}
