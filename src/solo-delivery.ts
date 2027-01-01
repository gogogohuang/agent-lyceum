import { taskParts } from "./review-input.js";
import { runtimePolicy } from "./solo-runtime-policy.js";
import { reviewLimit } from "./solo-plan.js";
import { resolveCallAgent } from "./call.js";
import type { ResolvedProject } from "./config.js";
import { implRuntimesOf } from "./review-facts.js";
import { deliveryEntries, ledgerPath, readLedger, requestId } from "./review-ledger.js";
import type { RunState } from "./run-store.js";

function deliveryRequest(state: RunState, text?: string) {
  const ids = state.deliveries;
  const id = ids && text ? requestId(text) : ids?.at(-1);
  const error = id && ids?.includes(id) && id !== ids.at(-1)
    ? "Earlier delivery replayed. Resume the current request or seek human review."
    : undefined;
  return { id, error };
}

export function nextDeliveries(state: RunState, text?: string) {
  const ids = state.deliveries;
  const { id, error } = deliveryRequest(state, text);
  if (error) throw new Error(error);
  if (!ids || !id || ids.at(-1) === id) return ids;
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
  if (!name || state.workflow?.name === "investigate" || !p.pipeline.enabled || !p.pipeline.reviewer) return;
  const problems: string[] = [];
  const ledger = readLedger(ledgerPath(p.home, p.name));
  if (ledger.corrupt) problems.push("corrupt review ledger");
  // A replay is blocked, but still report the requested delivery's budget and runtime conflicts.
  const { id: delivery, error } = deliveryRequest(state, text);
  if (error) problems.push(error);
  const legacy = delivery ? "" : "Legacy run without reliable delivery boundaries. Sharing the run-wide review budget. ";
  const entries = deliveryEntries(ledger.entries, state.run_id, delivery);
  const remaining = Math.max(0, reviewLimit(state, entries, p.pipeline.maxReviewRounds) - entries.length);
  if (!remaining) problems.push("review budget exhausted");
  if (!p.verify?.commands.length) problems.push("missing required verification commands");
  const history = implRuntimesOf(state, p, dir);
  const candidate = p.agents[name]?.runtime;
  if (!history.length && state.wakes.some(w => !w.read_only)) problems.push("unknown writing runtime history");
  if (history.length && candidate && !history.includes(candidate)) problems.push("implementation runtime changed; restore " + history.join(","));
  const reviewer = p.pipeline.reviewer;
  if (name === reviewer || state.wakes.some(w => w.agent === reviewer)) problems.push("reviewer is an implementer");
  const policy = runtimePolicy(p, state, state.wakes.length ? taskParts(dir) : [], text);
  let runtime: string | undefined;
  try {
    runtime = resolveCallAgent(p.home, reviewer, p.name).runtime;
    const cross = policy.required;
    if (!runtime || (cross && (runtime === candidate || history.includes(runtime)))) problems.push("no independent reviewer runtime");
  } catch (e) {
    problems.push((e as Error).message);
  }
  const info = `${legacy}Solo review: remaining=${remaining} history=${history.join(",") || "none"} next=${candidate} reviewer=${reviewer}/${runtime ?? "unknown"} cross_runtime=${JSON.stringify(policy)}`;
  if (problems.length) throw new Error(`${info}. ${problems.join(". ")}. Restore the original runtime and an independent reviewer, or seek human review.`);
  say(info);
}
