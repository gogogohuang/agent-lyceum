import { useMemo, useState, type ReactNode } from "react";
import type { QuotaReport } from "../types";
import { confirmedRunning, currentAgents } from "./run-overview";
import { modeLink } from "./modes";
import { group, status, usage, type Task } from "./task-data";
import { isRunControlLocked, isTidyRun, tidyBadge } from "./run-state";
import { runElapsed, tokenText } from "./view";
import { CommandDialog } from "./CommandDialog";
import { runtimeName, wholePercent } from "./allowance-view";

const control = "rounded-md border border-field bg-paper px-3 min-h-10 text-sm max-w-full";
const titles = { overview: "進行中", history: "歷史紀錄", usage: "用量監控", tidy: "記憶整理" };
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
  const [expanded, setExpanded] = useState("");
  const [search, setSearch] = useState("");
  const [selection, setProject] = useState("");
  const project = names.includes(selection) ? selection : "";
  const [target, setTarget] = useState<Task>();
  const [filter, setFilter] = useState("");
  const data = useMemo(
    () =>
      rows.filter(
        ({ project: p, run: r }) =>
          (!project || p === project) &&
          (!filter || (filter === "tidied" ? isRunControlLocked(r) : filter === "pending" ? !isTidyRun(r) : group(r) === filter)) &&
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
          const info = [p, r.solo_agent && (agents.join(", ") || r.solo_agent), active && r.current_step].filter(Boolean).join(" · ");
          const time = r.ended_at || r.started_at;
          const badge = tidyBadge(r);
          const label = tidy && badge ? badge.text : status(r);
          const color =
            r.outcome === "failed" || (r.live === false && r.state === "running")
              ? "text-failed"
              : kind === "attention"
                ? "text-warn"
                : active
                  ? "text-signal"
                  : kind === "done"
                    ? "text-success"
                    : "text-ink/60";
          return (
            <div key={modeLink(r.solo_agent ? "solo" : "team", p, r.run_id)} className="flex items-center gap-2 border-b border-ink/10 last:border-b-0 hover:bg-wall">
              <a
                href={modeLink(r.solo_agent ? "solo" : "team", p, r.run_id)}
                className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-3 sm:grid-cols-[minmax(0,1fr)_auto_7rem]"
              >
                <div className="col-span-2 min-w-0 sm:col-span-1">
                  <div className="truncate text-sm font-medium" title={r.task_summary}>
                    {r.task_summary || r.name || r.run_id}
                  </div>
                  <div className="mt-1 truncate text-xs text-ink/65" title={info}>
                    {info}
                  </div>
                  {!r.solo_agent && active && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-ink/70">目前執行</span>
                      {agents.length ? agents.map((agent) => (
                        <span key={agent} className="rounded bg-signal-soft px-2 py-1 font-semibold text-signal [overflow-wrap:anywhere]">{agent}</span>
                      )) : <span className="text-ink/70">{live === "down" ? "連線中斷" : confirmedRunning(r, live) ? "暫無執行中的 agent" : "尚未確認"}</span>}
                    </div>
                  )}
                </div>
                <span className={"flex items-center gap-1.5 text-xs font-medium " + color}>
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
                  {label}
                </span>
                <time dateTime={time} title={time} className="text-xs text-ink/60 tabular-nums sm:text-right">
                  {active ? runElapsed(r, now) : Number.isFinite(Date.parse(time)) ? date.format(Date.parse(time)) : "—"}
                </time>
              </a>
              {(tidy || page === "history") && r.state === "ended" && !isTidyRun(r) && (
                <button type="button" className="action action-primary min-h-9 px-3 text-sm" onClick={() => setTarget(task)}>
                  Tidy
                </button>
              )}
              {!tidy && isRunControlLocked(r) && <span className="text-xs text-ink/60">已整理</span>}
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
              aria-label="搜尋任務"
              placeholder="搜尋任務或專案"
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
          {(page === "history" || tidy) && (
            <select className={control} aria-label="篩選狀態" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">全部狀態</option>
              {tidy ? (
                <>
                  <option value="pending">尚未整理</option>
                  <option value="tidied">已整理</option>
                </>
              ) : (
                <>
                  <option value="attention">需處理</option>
                  <option value="done">完成</option>
                  <option value="history">已取消</option>
                </>
              )}
            </select>
          )}
        </div>
      </div>
      {overview ? (
        <>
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
          {attention && attention.length > 0 && list("需要處理", attention, 5)}
          {list(
            "執行中",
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
        <>
          <p className="mt-4 text-sm text-ink/70">
            Tidy 會整理專案記憶，並標記所選任務。可先預覽再確認。
            <a className="text-signal" href="#!jobs">
              查看任務輸出
            </a>
          </p>
          {list(
            "已結束任務",
            data.filter((t) => t.run.state === "ended"),
          )}
        </>
      ) : (
        list(
          "任務紀錄",
          data.filter((t) => group(t.run) !== "running"),
        )
      )}
      {target && (
        <CommandDialog
          id="tidy"
          open
          fixed={{ project: target.project, run: target.run.run_id }}
          initial={{ dryRun: true }}
          title={"整理記憶 · " + target.project + " / " + (target.run.name || target.run.run_id)}
          onClose={() => setTarget(undefined)}
        />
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
