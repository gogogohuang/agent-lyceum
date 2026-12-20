import type { Agent, Run } from "../types";
import { teamFlow, type Connection } from "./team-flow";

const types: Record<string, string> = { task: "指派", reply: "回覆", failure: "回報失敗", ask: "提問", done: "完成" };

export function TeamFlow({ agents, run, live }: { agents: Agent[]; run?: Run; live: "up" | "down" }) {
  const edges = run ? teamFlow(run, live) : [];
  const visible = Math.max(4, edges.filter((edge) => edge.state === "處理中").length);
  const routes = agents.filter((agent) => agent.can_message?.length);
  const lead = agents.find((agent) => agent.lead);
  return (
    <section className="panel p-4 sm:p-5" aria-label="團隊協作關係">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">團隊協作關係</h2>
        {lead && <span className="text-xs text-ink/75">帶隊 · {lead.name}</span>}
      </header>
      {edges.length ? (
        <>
          <Connections edges={edges.slice(0, visible)} />
          {edges.length > visible && (
            <details>
              <summary className="cursor-pointer py-2 text-sm text-signal">其他交接（{edges.length - visible}）</summary>
              <Connections edges={edges.slice(visible)} />
            </details>
          )}
        </>
      ) : <p className="mt-3 text-sm text-ink/70">尚無交接紀錄</p>}
      {routes.length > 0 && (
        <details open={!edges.length} className="mt-2 border-t border-line pt-3 text-sm">
          <summary className="cursor-pointer font-medium text-signal">成員通訊權限</summary>
          {routes.map((agent) => (
            <p key={agent.name} className="mt-2">{agent.name} <span className="text-ink/65">可傳給</span> {agent.can_message?.join("、")}</p>
          ))}
        </details>
      )}
    </section>
  );
}

function Connections({ edges }: { edges: Connection[] }) {
  return (
    <ul className="mt-2 divide-y divide-line">
      {edges.map(({ from, to, type, state }) => (
        <li key={JSON.stringify([from, to, type])} className="grid grid-cols-[1fr_4rem_1fr] items-center gap-2 py-3 text-sm sm:grid-cols-[1fr_6rem_1fr_4rem]">
          <span className="text-right font-medium">{from}</span>
          <span className="text-center text-xs text-ink/75">
            {types[type] ?? type}
            <svg aria-hidden="true" viewBox="0 0 64 10" className="mx-auto w-full max-w-16 text-signal" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M1 5h61m-6-4 6 4-6 4" />
            </svg>
            <span className="sr-only">給</span>
          </span>
          <span className={state === "處理中" ? "font-semibold text-signal" : "font-medium"}>{to}</span>
          <span className={"col-start-3 w-fit rounded px-2 py-1 text-xs sm:col-start-auto " +
            (state === "處理中" ? "bg-signal text-paper" : state === "排隊中" ? "bg-warn-soft text-warn" : "bg-wall text-ink/75")}>{state}</span>
        </li>
      ))}
    </ul>
  );
}
