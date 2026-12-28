import type { Run } from "../types";
import { awaitsReview, clock, progress, runElapsed, runLabel, tokenText } from "./view";
import { cn } from "./cn";

const reviewLabels = { pass: "通過", fail: "未通過", exhausted: "已用完審查輪次", skipped: "已略過" };

export function SoloView({ run, now, historical }: { historical?: boolean; run: Run; now: number }) {
  const recent = run.wakes.filter((wake) => wake.agent === run.solo_agent).at(-1);
  const runtime = [recent?.runtime, recent?.model].filter(Boolean).join(" / ");
  const pending = awaitsReview(run);
  const gone = run.live === false && run.state === "running";
  return (
    <>
      <div className="mt-4 overflow-hidden rounded-2xl border border-line bg-paper text-ink">
        <div className="flex flex-wrap items-start justify-between gap-4 bg-wall p-4 sm:p-5">
          <div>
            <p className="text-xs text-signal">執行者</p>
            <p className="mt-1 font-mono text-xl font-semibold">{run.solo_agent}</p>
            {runtime && <p className="mt-1 text-sm text-ink/80">最近使用 {runtime}</p>}
          </div>
          <div className="text-sm">
            <p className="text-xs text-ink/80">獨立審查</p>
            <p className={cn("mt-1 font-semibold", pending || run.review_status === "pending" ? "text-warn" : (run.review === "pass" || run.review_status === "passed") && "text-signal")}>
              {historical ? "通過（歷史紀錄）" : run.review ? reviewLabels[run.review] : run.review_status ? (run.review_status === "passed" ? "通過" : "待審查") : "尚無紀錄"}
            </p>
            {!historical && run.review_recovery && (
              <p className="mt-1 text-warn">
                {run.review_recovery === "reconcile" ? "核對既有判定，勿重送" : run.review_failure === "auth" ? "恢復審查登入後重試" : "額度恢復後重試"}
                <br />取得同意後執行 <code>launch.mjs resume --run {run.run_id} --confirm-recover</code>，不附任務，再確認交付條件。
              </p>
            )}
          </div>
        </div>
        <dl className="grid grid-cols-2 gap-4 border-t border-line p-4 sm:p-5 xl:grid-cols-4">
          {[
            ["狀態", gone ? "程序已不存在" : runLabel(run)],
            ["進度", progress(run)],
            ["已經過", runElapsed(run, now)],
            ["輸出 token", tokenText(run.output_tokens)],
          ].map(([label, value]) => (
            <div key={label}><dt className="text-xs text-ink/80">{label}</dt><dd className="mt-1 text-sm font-semibold tabular-nums">{value}</dd></div>
          ))}
        </dl>
      </div>
      {pending && <p className="mt-3 rounded-lg bg-warn-soft p-3 text-sm text-warn">待人工審查。合併前請查看報告並確認交付內容。</p>}
      {run.current_step && <p className="mt-3 text-sm">目前步驟　{run.current_step}</p>}
    </>
  );
}

export function SoloActivity({ run }: { run: Run }) {
  return (
    <section className="panel p-4">
      <h2 className="font-semibold">執行紀錄 <span className="ml-2 text-sm font-normal text-ink/60">{run.wakes.length} 次喚醒</span></h2>
      {Object.entries(run.active).map(([name, active]) => (
        <p key={name} className="mt-3 text-sm text-signal">{name} · {clock(Date.parse(active.since))} 開始執行</p>
      ))}
      <ol className="mt-2 max-h-72 divide-y divide-line overflow-auto">
        {[...run.wakes].reverse().map((wake, i) => (
          <li key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-3 text-sm">
            <span className="font-mono text-xs text-ink/70">{clock(Date.parse(wake.at))}</span>
            <strong>{wake.agent}</strong>
            <span className="text-ink/70">{[wake.runtime, wake.model].filter(Boolean).join(" / ")}</span>
            <span className={cn("ml-auto tabular-nums", !wake.ok && "text-failed")}>{(wake.duration_ms / 1000).toFixed(1)}s · {wake.ok ? "成功" : "失敗"}</span>
            {wake.error && <p className="basis-full text-failed">{wake.error}</p>}
          </li>
        ))}
      </ol>
    </section>
  );
}
