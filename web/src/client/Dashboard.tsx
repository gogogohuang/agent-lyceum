import { useMemo, useState, type ReactNode } from "react";
import type { QuotaReport } from "../types";
import { confirmedRunning, currentAgents } from "./run-overview";
import { modeLink } from "./modes";
import { actionLabel, blocker, group, status, statusColor, usage, type Task } from "./task-data";
import { isRunControlLocked } from "./run-state";
import { progress, runElapsed, tokenText } from "./view";
import { milestone } from "../progress";
import { OverviewSummary } from "./ProgressSummary";
import { ProjectTidy } from "./ProjectTidy";
import { runtimeName, wholePercent } from "./allowance-view";

const control = "rounded-md border border-field bg-paper px-3 min-h-10 text-sm max-w-full";
const titles = { overview: "任務進度", history: "歷史紀錄", usage: "用量監控", tidy: "記憶整理" };
const date = new Intl.DateTimeFormat("zh-TW", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

export function Dashboard({
  page,
  live,
  rows,
  now,
  allowance,
  quota,
  names,
}: {
  live: "up" | "down";
  page: keyof typeof titles;
  rows: Task[];
  now: number;
  allowance: ReactNode;
  quota: QuotaReport[];
  names: string[];
}) {
  const [initial] = useState(() => new Map((page === "overview" ? rows : []).map(({project,run}) => [JSON.stringify([project,run.run_id]), milestone(run)])));
  const [expanded, setExpanded] = useState("");
  const [search, setSearch] = useState("");
  const [selection, setProject] = useState("");
  const project = names.includes(selection) ? selection : "";
  const [filter, setFilter] = useState("");
  const data = useMemo(
    () =>
      rows.filter(
        ({ project: p, run: r }) =>
          (!project || p === project) &&
          (!filter || group(r) === filter) &&
          [p, r.name, r.run_id, r.task_summary, r.solo_agent, ...currentAgents(r, live), r.current_step, status(r)]
            .join(" ")
            .toLowerCase()
            .includes(search.trim().toLowerCase()),
      ),
    [rows, project, filter, search, live],
  );
  const overview = page === "overview";
  const tidy = page === "tidy";
  function list(title: string, items: Task[], limit?: number) {
    return (
      <section className="panel mt-8 px-4 pt-4 sm:px-6" key={title}>
        <h2 className="flex items-center gap-2 border-b border-ink/10 pb-3 text-sm font-semibold">
          {title}
          <span className="font-normal text-ink/60 tabular-nums">{items.length}</span>
          {limit && items.length > limit && (
            <button
              type="button"
              className="action ml-auto min-h-8 px-3 text-xs"
              onClick={() => setExpanded(expanded === title ? "" : title)}
            >
              {expanded === title ? "收合" : "顯示全部"}
            </button>
          )}
        </h2>
        {items.length === 0 && (
          <p className="py-5 text-sm text-ink/60">{overview && !search && !project ? "目前沒有執行中的任務" : "沒有符合的任務"}</p>
        )}
        {items.slice(0, expanded === title ? undefined : limit).map((task) => {
          const { run: r, project: p } = task;
          const kind = group(r);
          const active = kind === "running";
          const agents = currentAgents(r, live);
          const info = [r.solo_agent ? "Solo" : "Team", p, r.steps?.length ? progress(r) : "未列步驟"].filter(Boolean).join(" · ");
          const time = r.ended_at || r.started_at;
          return (
            <div key={modeLink(r.solo_agent ? "solo" : "team", p, r.run_id)} className="flex flex-wrap items-center gap-2 border-b border-ink/10 max-sm:pb-3 last:border-b-0 hover:bg-wall">
              <a
                href={modeLink(r.solo_agent ? "solo" : "team", p, r.run_id)}
                className="grid min-w-0 flex-1 max-sm:basis-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-3 lg:grid-cols-[minmax(0,1fr)_auto_7rem]"
              >
                <div className="col-span-2 min-w-0 lg:col-span-1">
                  <div className="line-clamp-2 font-semibold [overflow-wrap:anywhere]" title={r.task_summary}>
                    {r.task_summary || r.name || r.run_id}
                  </div>
                  <div className="mt-1 text-xs text-ink/65 [overflow-wrap:anywhere]" title={info}>
                    {info}
                  </div>
                  <p className="mt-1 line-clamp-2 text-sm [overflow-wrap:anywhere]">
                    {live === "down" ? "連線中斷，顯示最後紀錄" : [active ? r.current_step : blocker(r), active ? blocker(r) : undefined, r.delivery?.next?.[0]?.text].filter(Boolean).join(" · ") || (active ? "尚無目前步驟紀錄" : status(r))}
                  </p>
                  {overview && <OverviewSummary initial={initial.get(JSON.stringify([p,r.run_id]))} project={p} run={r} available={live === "up" && !isRunControlLocked(r)} />}
                  {!r.solo_agent && active && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-ink/70">目前執行</span>
                      {agents.length ? agents.map((agent) => (
                        <span key={agent} className="rounded bg-signal-soft px-2 py-1 font-semibold text-signal [overflow-wrap:anywhere]">{agent}</span>
                      )) : <span className="text-ink/70">{live === "down" ? "連線中斷" : confirmedRunning(r, live) ? "暫無執行中的 agent" : "尚未確認"}</span>}
                    </div>
                  )}
                </div>
                <span className={"flex items-center gap-1.5 text-xs font-medium " + statusColor(r)}>
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
                  {status(r)}
                </span>
                <time dateTime={time} title={time} className="text-xs text-ink/60 tabular-nums sm:text-right">
                  {active && live === "up" ? runElapsed(r, now) : Number.isFinite(Date.parse(time)) ? date.format(Date.parse(time)) : "—"}
                </time>
              </a>
              <a href={modeLink(r.solo_agent ? "solo" : "team", p, r.run_id)}
                className={"action inline-flex min-h-11 shrink-0 items-center px-3 text-sm " + (kind === "attention" ? "action-warning" : "action-primary")}>
                {isRunControlLocked(r) ? "已整理" : live === "down" ? "查看紀錄" : actionLabel(r)}
              </a>
            </div>
          );
        })}
      </section>
    );
  }
  const done = overview && data.filter((t) => group(t.run) === "done");
  const attention = overview && data.filter((t) => group(t.run) === "attention");
  return (
    <article className="dashboard mx-auto max-w-6xl px-4 py-6 sm:px-9 sm:py-9">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">{titles[page]}</h1>
        <div className="flex flex-wrap gap-3">
          {page !== "usage" && (
            <input
              className={control + " w-44"}
              type="search"
              aria-label={tidy ? "搜尋專案" : "搜尋任務"}
              placeholder={tidy ? "搜尋專案" : "搜尋任務或專案"}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          )}
          <select className={control + " w-36"} aria-label="篩選專案" value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">全部專案</option>
            {names.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          {page === "history" && (
            <select className={control} aria-label="篩選狀態" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">全部狀態</option>
              <option value="attention">需處理</option>
              <option value="done">完成</option>
              <option value="history">已取消</option>
            </select>
          )}
        </div>
      </div>
      {overview ? (
        <>
          <p className="mt-2 text-xs text-ink/70">重要進度變更會使用本機 Runtime 額度產生摘要。</p>
          {quota.length > 0 && (
            <a href="#!usage" className="mt-5 flex flex-wrap gap-x-6 gap-y-2 text-xs text-ink/75">
              {quota.map(
                (q) =>
                  q.windows.length > 0 && (
                    <span key={q.runtime} className="inline-flex items-center gap-2">
                      <strong className="font-medium text-ink">{runtimeName(q.runtime)}</strong>
                      {q.windows.map((w, i) => (
                        <span key={i} className="inline-flex items-center gap-2 tabular-nums">
                          <span aria-hidden className="meter">
                            <span
                              className={w.remaining_percent < 20 ? "bg-failed" : w.remaining_percent < 50 ? "bg-warn" : "bg-signal"}
                              style={{ width: wholePercent(w.remaining_percent) + "%" }}
                            />
                          </span>
                          {w.label} 剩餘 {wholePercent(w.remaining_percent)}%
                        </span>
                      ))}
                    </span>
                  ),
              )}
            </a>
          )}
          {attention && attention.length > 0 && list("需要我處理", attention.sort((a,b) => Number(!!b.run.ask?.unanswered) - Number(!!a.run.ask?.unanswered)), 5)}
          {list(
            "進行中",
            data.filter((t) => group(t.run) === "running"),
          )}
          {done && done.length > 0 && list("最近完成", done, 5)}
        </>
      ) : page === "usage" ? (
        <>
          <div className="mt-6">{allowance}</div>
          <p className="mt-7 text-sm text-ink/65">帳號額度涵蓋所有專案。下方統計所選專案已記錄的輸出 token。</p>
          <div className="grid gap-10 lg:grid-cols-2">
            <Ranking rows={data} by="model" />
            <Ranking rows={data} by="agent" />
          </div>
        </>
      ) : tidy ? (
        <ProjectTidy names={names.filter((n) => (!project || n === project) && n.toLowerCase().includes(search.trim().toLowerCase()))} />
      ) : (
        list(
          "任務紀錄",
          data.filter((t) => group(t.run) !== "running"),
        )
      )}
    </article>
  );
}

function Ranking({ rows, by }: { rows: Task[]; by: "model" | "agent" }) {
  const entries = useMemo(() => usage(rows, by), [rows, by]);
  return (
    <section className="mt-6 min-w-0">
      <h2 className="border-b border-ink/10 pb-3 text-sm font-semibold">{by === "model" ? "模型" : "Agent"}</h2>
      {!entries.length && <p className="mt-4 text-sm text-ink/60">尚無用量紀錄</p>}
      {entries.map(([name, value]) => (
        <div key={name} className="mt-5">
          <div className="flex justify-between gap-3 text-sm">
            <span className="truncate" title={name}>
              {name}
            </span>
            <span title={String(value)}>{tokenText(value)}</span>
          </div>
          <div className="mt-2 h-1 rounded bg-wall">
            <div className="h-full rounded bg-signal" style={{ width: (100 * value) / (entries[0]?.[1] || 1) + "%" }} />
          </div>
        </div>
      ))}
    </section>
  );
}
