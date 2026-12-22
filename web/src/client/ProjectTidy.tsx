import { useEffect, useState } from "react";
import { getJobs, type JobSummary } from "./api";
import { CommandDialog } from "./CommandDialog";
import { jobLabel, jobTidyBadge } from "./job-label";
import { startPoll } from "./poll";
import { TidyBadge } from "./TidyBadge";

export function ProjectTidy({ names }: { names: string[] }) {
  const [jobs, setJobs] = useState<JobSummary[] | null>();
  const [target, setTarget] = useState<{ project: string; preview: boolean }>();
  useEffect(() => startPoll(() => getJobs("tidy"), setJobs, 3000), []);
  const latest = new Map(jobs?.map((job) => [jobLabel(job.argv).project, job]));
  return (
    <section className="mt-5">
      <p className="text-sm text-ink/70">
        清單顯示各專案最近一次在網頁執行的專案層整理。預覽可查看待整理的變更。若選擇全域記憶，請至
        <a className="text-signal" href="#!jobs">任務輸出</a>查看結果。
      </p>
      <div className="panel mt-5 px-4 sm:px-6">
        {!names.length && <p className="py-5 text-sm text-ink/60">沒有符合的專案</p>}
        {names.map((project) => {
          const job = latest.get(project);
          const badge = job && jobTidyBadge(job);
          const time = job?.ended_at || job?.started_at;
          return (
            <div key={project} className="flex flex-wrap items-center gap-3 border-b border-ink/10 py-4 last:border-b-0">
              <div className="min-w-0 flex-1 basis-48">
                <h2 className="text-sm font-semibold wrap-anywhere">{project}</h2>
                <div className="mt-1 text-xs text-ink/65">
                  {job && time ? (
                    <>
                      {jobLabel(job.argv).target} · {job.ended_at ? "結束" : "開始"} <time dateTime={time}>{new Date(time).toLocaleString("zh-TW")}</time>
                    </>
                  ) : jobs === undefined ? "讀取中…" : jobs === null ? "無法讀取整理紀錄" : "尚無網頁整理紀錄"}
                </div>
              </div>
              {badge && <TidyBadge info={badge} />}
              <button type="button" className="action min-h-9 px-3 text-sm" onClick={() => setTarget({ project, preview: true })}>預覽變更</button>
              <button type="button" className="action action-primary min-h-9 px-3 text-sm" disabled={job?.state === "running"} onClick={() => setTarget({ project, preview: false })}>整理記憶</button>
            </div>
          );
        })}
      </div>
      {target && (
        <CommandDialog
          id="tidy"
          open
          fixed={target.preview ? { project: target.project, dryRun: true, undo: "" } : { project: target.project }}
          title={(target.preview ? "預覽變更" : "整理記憶") + " · " + target.project}
          onClose={() => setTarget(undefined)}
        />
      )}
    </section>
  );
}
