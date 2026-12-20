import type { Run } from "../types";
import { currentAgents, runOverview } from "./run-overview";

const labels = ["上一步", "現在", "下一步"];

export function RunOverview({ run, live }: { run: Run; live: "up" | "down" }) {
  const agents = run.solo_agent ? [] : currentAgents(run, live);
  return (
    <section aria-label="任務狀態摘要" className="mb-3 grid gap-2 sm:grid-cols-3">
      {runOverview(run, live).map((item, index) => (
        <details key={labels[index]} className="min-w-0 rounded-lg border border-line bg-paper px-3 py-2">
          <summary className="min-h-11 cursor-pointer text-sm focus-visible:outline-2 focus-visible:outline-signal">
            {index === 1 && agents.length > 0 ? (
              <>
                <span className="eyebrow">目前執行</span>
                {agents.map((agent) => (
                  <span key={agent} className="mt-1 block font-semibold text-signal [overflow-wrap:anywhere]">
                    {agent}
                    {run.active[agent]?.round != null && <span className="ml-2 inline-block text-xs font-normal text-ink/70">第 {run.active[agent].round} 輪</span>}
                  </span>
                ))}
              </>
            ) : (
              <>
                <span className="eyebrow">{labels[index]}</span>
                <span className="mt-1 block font-semibold leading-snug wrap-break-word">{item.text}</span>
              </>
            )}
          </summary>
          <p className="mt-2 text-xs text-ink/70 wrap-break-word">{item.evidence}</p>
        </details>
      ))}
    </section>
  );
}
