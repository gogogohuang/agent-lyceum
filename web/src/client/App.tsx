import { Button } from "@base-ui/react/button";
import { useEffect, useMemo, useState, useTransition } from "react";
import type { QuotaReport, WatchFrame, WebEvent } from "../types";
import { Allowance } from "./Allowance";
import { cn } from "./cn";
import { Dashboard } from "./Dashboard";
import { tasks } from "./task-data";
import { DecisionsPage } from "./DecisionsPage";
import { JobsPage } from "./JobsPage";
import { LoadingBar, LoadingBlock, useDeferredBusy } from "./Loading";
import { ProjectView } from "./ProjectView";
import { headline, railText } from "./rail";
import { ToolsPage } from "./ToolsPage";
import { focusReport, latestRunMs } from "./view";

import { modeFor, modeFrame, modeLink, parseRoute } from "./modes";

type Live = "up" | "down";

export function App() {
  const [projects, setProjects] = useState<Map<string, WatchFrame>>(() => new Map());
  const [live, setLive] = useState<Live>("down");
  const [now, setNow] = useState(() => Date.now());
  const [hash, setHash] = useState(readHash);
  const [attempt, setAttempt] = useState(0);
  const [quota, setQuota] = useState<QuotaReport[] | undefined>(undefined);
  const [hidden, setHidden] = useState<Set<string>>(loadHidden);
  const [showHidden, setShowHidden] = useState(false);
  const [dark, setDark] = useState(() => {
    try {
      return localStorage.getItem("lyceum.theme") === "dark";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    try {
      localStorage.setItem("lyceum.theme", dark ? "dark" : "light");
    } catch {
      /* session only */
    }
  }, [dark]);
  const rows = useMemo(() => tasks(projects, showHidden ? new Set() : hidden), [projects, hidden, showHidden]);
  const [isPending, startTransition] = useTransition();
  const showSwitchBusy = useDeferredBusy(isPending);

  useEffect(() => {
    const source = new EventSource("/events");
    source.onerror = () => setLive("down");
    source.onmessage = (message) => {
      const event = JSON.parse(message.data) as WebEvent;
      if (event.type === "quota") {
        setQuota(event.reports);
        return;
      }
      if (event.type === "snapshot") {
        if (event.quota) setQuota(event.quota);
        setLive("up");
      }
      setProjects((prev) => apply(prev, event));
    };
    return () => source.close();
  }, [attempt]);

  useEffect(() => {
    if (hash.view && hash.view !== "overview") return;
    setNow(Date.now());
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [hash.view]);

  useEffect(() => {
    const onHash = () => startTransition(() => setHash(readHash()));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const mode = useMemo(() => {
    if (hash.mode) return hash.mode;
    if (hash.project) return modeFor(projects.get(hash.project), hash.run);
    const latest = [...projects.entries()].filter(([name]) => !hidden.has(name)).sort((a, b) => cmpRecent(latestRunMs(a[1]), latestRunMs(b[1])));
    return modeFor(latest[0]?.[1]);
  }, [hash, projects, hidden]);
  const frames = useMemo(() => new Map([...projects].map(([name, frame]) => [name, modeFrame(frame, mode)])), [projects, mode]);
  const names = useMemo(() => [...projects.keys()].sort((a, b) => a.localeCompare(b)), [projects]);
  const shown = showHidden ? names : names.filter((name) => !hidden.has(name));
  const hiddenCount = names.filter((name) => hidden.has(name)).length;
  const selected = hash.project || (shown[0] ?? names[0]);
  // Pin the initial mode so a new event in the other mode cannot dismiss a form.
  useEffect(() => {
    if (hash.mode || hash.view || !selected || (hash.project && !projects.has(hash.project))) return;
    const link = modeLink(mode, selected, hash.run);
    history.replaceState(history.state, "", link);
    setHash(parseRoute(link));
  }, [hash, selected, mode, projects]);

  const select = (name: string, id?: string) => {
    location.hash = modeLink(hash.view ? modeFor(projects.get(name), id) : mode, name, id);
  };
  const toggleHidden = (name: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      saveHidden(next);
      return next;
    });
  const frame = selected ? frames.get(selected) : undefined;
  const connecting = live === "down" && names.length === 0 && (!hash.view || hash.view === "overview");
  const allowance = (live === "up" || (quota && quota.length > 0)) && <Allowance reports={quota ?? []} onReports={setQuota} />;

  return (
    <div className="flex h-dvh flex-col">
      <div className="workspace grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[13rem_minmax(0,1fr)] md:grid-rows-1">
        <nav
          aria-label="主選單"
          className="flex items-center gap-1 overflow-auto border-b border-line bg-wall p-2 md:flex-col md:items-stretch md:border-r md:border-b-0 md:p-3"
        >
          <a href="#!overview" aria-label="Lyceum 首頁" className="flex shrink-0 items-center gap-2 px-2 py-2 font-semibold tracking-tight md:mb-4">
            <img src="/favicon.svg" alt="" className="size-6" />
            <span className="hidden md:inline">Lyceum</span>
          </a>
          {(
            [
              ["overview", "進行中", "M3 12h4l3-8 4 16 3-8h4"],
              ["history", "歷史紀錄", "M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2"],
              ["usage", "用量監控", "M4 20V10m8 10V4m8 16v-7"],
              ["decisions", "決策紀錄 ADR", "M5 3h10l4 4v14H5zM9 11h6M9 15h4"],
              ["tidy", "記憶整理 Tidy", "M4 7h16v14H4zM3 3h18v4H3zM9 11h6"],
            ] as const
          ).map(([page, title, path]) => (
            <a
              key={page}
              href={"#!" + page}
              aria-current={hash.view === page ? "page" : undefined}
              className={cn(
                "flex min-h-10 shrink-0 items-center gap-3 rounded-md px-3 text-sm font-medium hover:bg-ink/5",
                hash.view === page ? "bg-ink/7 text-ink" : "text-ink/75",
                page === "decisions" && "md:mt-4",
              )}
            >
              <svg
                aria-hidden
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d={path} />
              </svg>
              {title}
            </a>
          ))}
          <details className="shrink-0 md:mt-4" open={!hash.view && window.matchMedia("(min-width:768px)").matches}>
            <summary className="cursor-pointer px-3 py-2 text-sm text-ink/70">專案</summary>
            {shown.length === 0 ? (
              names.length > 0 ? (
                <p className="text-pretty px-2 text-sm">專案都已隱藏。</p>
              ) : live === "up" ? (
                <p className="text-pretty px-2 text-sm">還沒有已註冊的專案。</p>
              ) : (
                <p role="status" aria-live="polite" aria-busy="true" className="flex items-center gap-2 px-2 text-sm text-ink/70">
                  <span aria-hidden className="pulse-dot size-2 shrink-0 rounded-full bg-signal" />
                  正在連上本機狀態…
                </p>
              )
            ) : (
              shown.map((name) => {
                const item = hash.view ? projects.get(name) : frames.get(name);
                const on = !hash.view && name === selected;
                const focused = item && focusReport(item)?.run;
                const running = focused?.state === "running" && focused.live !== false;
                const isHidden = hidden.has(name);
                return (
                  <div key={name} className={cn("group relative shrink-0", isHidden && "opacity-60")}>
                    <Button
                      type="button"
                      className={cn(
                        "min-h-11 w-full min-w-36 rounded-lg border px-3 py-2 pr-9 text-left md:min-w-0",
                        on ? "border-signal/30 bg-signal-soft" : "border-transparent hover:bg-wall/70",
                      )}
                      onClick={() => select(name)}
                    >
                      <span className="flex items-center gap-2 truncate text-sm font-medium">
                        <span
                          aria-hidden
                          className={cn("size-2 shrink-0 rounded-full", running ? "pulse-dot bg-signal" : item?.error ? "bg-failed" : "bg-ink/25")}
                        />
                        <span className="truncate">{name}</span>
                      </span>
                      <span className={cn("mt-0.5 block truncate pl-4 font-mono text-xs tabular-nums", running ? "text-signal" : "text-ink/60")}>
                        {item ? railText(item) : ""}
                      </span>
                    </Button>
                    <Button
                      type="button"
                      aria-label={isHidden ? `顯示 ${name}` : `隱藏 ${name}`}
                      title={isHidden ? "取消隱藏" : "隱藏"}
                      className="absolute top-1 right-1 inline-flex size-7 items-center justify-center rounded-md text-xs text-ink/50 hover:bg-wall hover:text-ink focus-visible:outline-2 focus-visible:outline-signal md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
                      onClick={() => toggleHidden(name)}
                    >
                      <EyeIcon off={!isHidden} />
                    </Button>
                  </div>
                );
              })
            )}
            {hiddenCount > 0 && (
              <Button
                type="button"
                className="min-h-9 shrink-0 rounded-lg px-3 text-left text-xs text-ink/60 underline"
                onClick={() => setShowHidden((v) => !v)}
              >
                {showHidden ? "收起已隱藏" : `顯示已隱藏 (${hiddenCount})`}
              </Button>
            )}
          </details>
          <div className="flex items-center gap-2 md:mt-4 md:flex-col md:items-stretch md:border-t md:border-line md:pt-3">
            {(
              [
                ["tools", "工具"],
                ["jobs", "任務輸出"],
              ] as const
            ).map(([view, label]) => (
              <a
                key={view}
                href={`#!${view}`}
                aria-current={hash.view === view ? "page" : undefined}
                className={cn(
                  "inline-flex min-h-11 min-w-24 shrink-0 items-center rounded-lg border px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal",
                  hash.view === view ? "border-line bg-wall" : "border-transparent hover:bg-wall/70",
                )}
              >
                {label}
              </a>
            ))}
          </div>
          {live === "down" && (
            <Button
              type="button"
              className="min-h-11 shrink-0 rounded-lg border border-line px-3 text-sm underline md:hidden"
              onClick={() => setAttempt((n) => n + 1)}
            >
              重新連線
            </Button>
          )}
          <button className="shrink-0 px-3 py-2 text-left text-sm text-ink/65 md:mt-auto" onClick={() => setDark(!dark)}>
            {dark ? "淺色模式" : "深色模式"}
          </button>
          <div className="hidden px-2 pb-2 md:block">
            {live === "up" ? (
              <p className="flex items-center gap-2 text-xs text-ink/60">
                <span aria-hidden className="size-1.5 rounded-full bg-signal" />
                即時更新
              </p>
            ) : (
              <Button type="button" className="text-sm underline" onClick={() => setAttempt((n) => n + 1)}>
                重新連線
              </Button>
            )}
          </div>
        </nav>
        <main
          key={hash.view ?? hash.run ?? hash.project}
          className="min-h-0 overflow-y-auto bg-paper"
          aria-busy={isPending || connecting || undefined}
        >
          {showSwitchBusy && <LoadingBar label="正在切換畫面…" />}
          {!hash.view && (
            <div className="flex gap-4 border-b border-line px-5 py-3 text-sm">
              {(["team", "solo"] as const).map((value) => (
                <a key={value} href={modeLink(value, selected)} className={value === mode ? "font-semibold text-signal" : "text-ink/60"}>
                  {value === "solo" ? "Solo" : "Team"}
                </a>
              ))}
            </div>
          )}
          {live === "down" && !connecting && (
            <p role="alert" className="bg-warn-soft p-2 text-center text-xs text-warn">
              連線中斷，畫面可能不是最新狀態
            </p>
          )}
          {connecting ? (
            <LoadingBlock label="正在讀取專案狀態…" />
          ) : hash.view === "decisions" ? (
            <DecisionsPage key={JSON.stringify(hash)} initialProject={hash.project} runId={hash.run} />
          ) : hash.view === "tools" ? (
            <ToolsPage projects={names} />
          ) : hash.view === "jobs" ? (
            <JobsPage />
          ) : hash.view ? (
            <Dashboard key={hash.view} page={hash.view} names={shown} rows={rows} now={now} quota={quota ?? []} allowance={allowance} />
          ) : frame && selected ? (
            <div
              key={`${mode}/${selected}/${hash.project === selected ? (hash.run ?? "") : ""}`}
              className={cn(showSwitchBusy && "opacity-70 motion-safe:transition-opacity motion-safe:duration-150")}
            >
              <ProjectView
                live={live}
                mode={mode}
                name={selected}
                frame={frame}
                runId={hash.project === selected ? hash.run : undefined}
                now={now}
                onRun={(id) => select(selected, id)}
              />
            </div>
          ) : (
            <article className="enter animate-in fade-in p-4 duration-200 sm:p-6">
              <h1 className="text-balance text-2xl font-semibold tracking-tight">{headline(live, names.length)}</h1>
              {live === "up" && names.length === 0 && <p className="text-pretty mt-3 text-sm">在終端執行 agent-lyceum project add 註冊一個專案。</p>}
              {live === "down" && (
                <Button
                  type="button"
                  className="mt-4 min-h-11 rounded-md border border-line bg-paper px-4 py-1.5 text-sm hover:bg-wall"
                  onClick={() => setAttempt((n) => n + 1)}
                >
                  重新連線
                </Button>
              )}
            </article>
          )}
        </main>
      </div>
    </div>
  );
}

function readHash() {
  return parseRoute(location.hash || "#!overview");
}

function apply(prev: Map<string, WatchFrame>, event: WebEvent): Map<string, WatchFrame> {
  if (event.type === "quota") return prev;
  if (event.type === "snapshot") {
    return new Map(event.projects.map((project) => [project.name, project.frame]));
  }
  const next = new Map(prev);
  if (event.type === "removed") next.delete(event.name);
  else next.set(event.name, event.frame);
  return next;
}

/** Newest run first; projects that never ran (-Infinity) go last. */
function cmpRecent(a: number, b: number): number {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

const HIDDEN_KEY = "lyceum.hiddenProjects";

function loadHidden(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]") as unknown;
    return new Set(Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

function saveHidden(set: Set<string>): void {
  try {
    localStorage.setItem(HIDDEN_KEY, JSON.stringify([...set]));
  } catch {
    // storage unavailable (private mode): hide still works for this session
  }
}

/** Eye = show again; slashed eye = hide. Deliberately not an "x", which reads as close/delete. */
function EyeIcon({ off }: { off: boolean }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
      {off && <path d="M4 4l16 16" />}
    </svg>
  );
}
