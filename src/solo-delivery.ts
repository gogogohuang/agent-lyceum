import { resolveCallAgent } from "./call.js";
import type { ResolvedProject } from "./config.js";
import { implRuntimesOf } from "./review-facts.js";
import { deliveryEntries, ledgerPath, readLedger, requestId } from "./review-ledger.js";
import type { RunState } from "./run-store.js";

export function nextDeliveries(state: RunState, text?: string) {
  const ids = state.deliveries;
  if (!ids || !text) return ids;
  const id = requestId(text);
  if (ids.at(-1) === id) return ids;
  if (ids.includes(id)) throw new Error("Earlier delivery replayed. Resume the current request or seek human review.");
  return [...ids, id];
}

/** Restore only the model selection. Permissions, reviewer and fallback policy still undergo recovery checks. */
export function pinnedProject(p: ResolvedProject, state: RunState) {
  const name = state.solo_agent;
  const pin = state.solo_pin;
  const agent = name && p.agents[name];
  if (!name || !agent || !pin || agent.runtime === pin.runtime) return p;
  return { ...p, agents: { ...p.agents, [name]: { ...agent, runtime: pin.runtime, model: pin.model, effort: pin.effort, tiers: undefined } } };
}

export function reviewPreflight(p: ResolvedProject, dir: string, state: RunState, text: string | undefined, say: (s: string) => void) {
  const name = state.solo_agent;
  if (!name || !p.pipeline.enabled || !p.pipeline.reviewer) return;
  const problems: string[] = [];
  const ledger = readLedger(ledgerPath(p.home, p.name));
  if (ledger.corrupt) problems.push("corrupt review ledger");
  const delivery = nextDeliveries(state, text)?.at(-1);
  const legacy = delivery ? "" : "Legacy run without reliable delivery boundaries. Sharing the run-wide review budget. ";
  const entries = deliveryEntries(ledger.entries, state.run_id, delivery);
  const remaining = Math.max(0, Math.min(2, p.pipeline.maxReviewRounds) - entries.length);
  if (!remaining) problems.push("review budget exhausted");
  if (!p.verify?.commands.length) problems.push("missing required verification commands");
  const history = implRuntimesOf(state, p, dir);
  const candidate = p.agents[name]?.runtime;
  if (!history.length && state.wakes.some(w => w.ok && !w.read_only)) problems.push("unknown writing runtime history");
  if (history.length && candidate && !history.includes(candidate)) problems.push("implementation runtime changed; restore " + history.join(","));
  const reviewer = p.pipeline.reviewer;
  if (name === reviewer || state.wakes.some(w => w.agent === reviewer)) problems.push("reviewer is an implementer");
  let runtime: string | undefined;
  try {
    runtime = resolveCallAgent(p.home, reviewer, p.name).runtime;
    if (!runtime || runtime === candidate || history.includes(runtime)) problems.push("no independent reviewer runtime");
  } catch (e) {
    problems.push((e as Error).message);
  }
  const info = `${legacy}Solo cross-runtime review: remaining=${remaining} history=${history.join(",") || "none"} next=${candidate} reviewer=${reviewer}/${runtime ?? "unknown"}`;
  if (problems.length) throw new Error(`${info}. ${problems.join(". ")}. Restore the original runtime and an independent reviewer, or seek human review.`);
  say(info);
}
