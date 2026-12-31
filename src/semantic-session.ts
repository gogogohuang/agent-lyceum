import { directiveGap, selectionTrace } from "./solo-selection.js";
import type { IntentSession } from "./intent-session.js";
import { selectionOutcome, type SemanticSnapshot } from "./semantic-contract.js";
import { createSemanticInvoker } from "./semantic-invoker.js";
import { semanticExpectation } from "./intent-expectation.js";
import { semanticRuntimeSkills, type runtimeSkills } from "./runtime-skills.js";

export async function semanticSkills(
  session: IntentSession,
  input: Parameters<typeof semanticRuntimeSkills>[0],
  units: readonly Omit<SemanticSnapshot, "candidates">[],
  options: Parameters<typeof createSemanticInvoker>[0],
  solo?: { round: number; previous?: string; issue?: string },
): Promise<ReturnType<typeof runtimeSkills> & { failure?: string; summary: string; block?: string; trace?: (ReturnType<typeof selectionTrace>[number] | typeof directiveGap)[] }> {
  session.assertCurrent();
  const retry = solo ? { previous: solo.previous, model: options.model, key: undefined as string | undefined } : undefined;
  const auto = await semanticRuntimeSkills(input, units, createSemanticInvoker(options), session.priorEvaluations(), retry);
  session.assertCurrent();
  if (retry?.key && retry.previous === retry.key && !auto.results.length) {
    const summary = solo?.issue ?? "未載入 Skill（必要 Skill 不足）";
    return { sources: [], roots: [], expected: undefined, plans: [], notes: ["unchanged selection block"], failure: summary, summary, block: retry.key };
  }
  const plans = auto.plans;
  if (!plans.length) plans.push(semanticExpectation({ binding: null, evaluation: null, receipts: [] }));
  const gap = auto.results.find(r => r.gap || selectionOutcome(r) === "unknown");
  const failure = !auto.results.length ? "未載入 Skill（選取失敗，invalid snapshot）"
    : gap ? "未載入 Skill（選取失敗，" + (gap.gap ?? "select") + " / " + (gap.reason ?? "unknown") + "）"
    : undefined;
  // Only the final cumulative inventory for each unit determines sufficiency.
  const final = new Map(auto.results.map(r => [JSON.stringify([r.binding?.taskId, r.binding?.unitId]), r]));
  // Solo cannot start without a directive Skill that no inventory offers or that failed delivery,
  // whatever the model answers. One offered but judged inapplicable is left to the delivery check.
  // A Team shares directives with roles that may not use the Skill, so there only a waived gap blocks.
  const absent = auto.notes.flatMap(n => /^required skill unavailable: (.+)$/s.exec(n)?.[1] ?? []);
  const offered = new Set([...final.values()].flatMap(r => r.binding?.candidates.map(c => c.name) ?? []));
  // A chosen Skill that failed delivery can be repaired without changing any judged input.
  const undelivered = [...final.values()].some(r => r.selection?.selected.some(id =>
    absent.includes(r.binding?.candidates[Number(id.slice(1))]?.name ?? "")));
  const mandated = (!!solo && (undelivered || absent.some(name => !offered.has(name)))) || (absent.length > 0 &&
    [...final.values()].some(r => r.selection?.outcome === "insufficient" && selectionOutcome(r) !== "insufficient"));
  const insufficient = mandated || [...final.values()].some(r => selectionOutcome(r) === "insufficient");
  let summary = failure ?? (insufficient ? "未載入 Skill（必要 Skill 不足）"
    : auto.sources.length ? "Skill 選取完成"
    : [...final.values()].every(r => selectionOutcome(r) === "no_match")
      ? "沒有適合的 Skill" : "未選取 Skill");
  // Warnings carry no Skill identity, so they cannot be tied to a blocked unit.
  const warnings = auto.notes.filter(n => /^(Cannot (list|access) |Invalid or unreadable )/.test(n)).length;
  const trace = solo && (failure || insufficient) ? selectionTrace(units, auto.results, auto.stages) : undefined;
  if (solo && trace) {
    const blocked = trace.filter((row, i) => row.reason && (row.outcome !== "insufficient" || [...final.values()].includes(auto.results[i]!)));
    summary += " · 第 " + solo.round + " 輪 · " + ([...blocked.map(row =>
      [row.unit, row.stage, row.reason].join(" / ")), ...(mandated ? [directiveGap.reason] : [])].join("、") || "來源快照缺失或無效");
  }
  return {
    trace: trace && mandated ? [...trace, directiveGap] : trace,
    block: !undelivered && !auto.results.some(r => r.gap) && (insufficient || gap) ? retry?.key : undefined,
    failure: failure || insufficient ? summary : undefined, summary,
    sources: auto.sources,
    roots: auto.roots,
    expected: undefined,
    plans,
    notes: [
      summary, ...auto.notes,
      ...((failure || insufficient) && warnings ? ["candidate read warnings: " + warnings + ", relation to blocked units unknown"] : []),
      ...auto.stages.map(({ stage, at }, i) =>
        [stage, at, plans[i]?.semantic?.proof, auto.results[i]?.gap ?? "recorded"].join(" / "),
      ),
    ],
  };
}

// Check what reached the adapter, including substitutions within a required group.
// Selection alone isn't proof that a skill survived prompt construction.
export function skillDelivery(
  row: import("./context-calls.js").ContextCall | undefined,
  plans: ReturnType<typeof runtimeSkills>["plans"],
  explicit: readonly string[] = [],
) {
  const loaded = row?.sources.filter(s => s.kind === "skill" && s.sent === "full").map(s => s.id) ?? [];
  // Later inventories can replace a local requirement with an equivalent.
  // Keep unbound plans independent so they cannot mask another requirement.
  const final = new Map<string | number, NonNullable<typeof plans>[number]>();
  plans?.forEach((plan, index) => {
    const b = plan.semantic?.binding;
    final.set(b ? JSON.stringify([b.taskId, b.unitId]) : index, plan);
  });
  const missing = explicit.some(name => !loaded.includes("skill:" + name)) ||
    [...final.values()].some(plan => plan.groups.some(group =>
      group.mode === "required" && !group.ids.some(id => loaded.includes(id))));
  const issue = missing ? row ? "未載入 Skill（必要 Skill 未載入）" : "未載入 Skill（缺少必要 Skill 載入紀錄）" : undefined;
  return { loaded, issue };
}

// A different assignment, an empty selection or another member's success
// cannot resolve a missing delivery. Persist the outstanding assignments across pauses.
export function recordSkillDelivery(
  state: Pick<import("./run-store.js").RunState, "skill_issue" | "skill_delivery_issues">,
  agent: string, tasks: string[], loaded: string[], issue?: string,
) {
  const key = JSON.stringify([agent, ...[...tasks].sort()]);
  if (issue) {
    state.skill_delivery_issues ??= {};
    state.skill_delivery_issues[key] = issue;
  } else if (loaded.length && state.skill_delivery_issues?.[key]) delete state.skill_delivery_issues[key];
  else return;
  const remaining = Object.values(state.skill_delivery_issues ?? {})[0];
  if (remaining) state.skill_issue = remaining;
  else {
    delete state.skill_delivery_issues;
    delete state.skill_issue;
  }
}
