import { directiveGap, requiredGap, selectionTrace } from "./solo-selection.js";
import { writeAction, type SelectionRetry } from "./intent-runtime.js";
import type { IntentSession } from "./intent-session.js";
import { selectionOutcome, type SemanticResult, type SemanticSnapshot } from "./semantic-contract.js";
import { createSemanticInvoker } from "./semantic-invoker.js";
import { semanticExpectation } from "./intent-expectation.js";
import { semanticRuntimeSkills, type runtimeSkills } from "./runtime-skills.js";

export async function semanticSkills(
  session: IntentSession,
  input: Parameters<typeof semanticRuntimeSkills>[0],
  units: readonly Omit<SemanticSnapshot, "candidates">[],
  options: Parameters<typeof createSemanticInvoker>[0],
  solo?: { round: number; previous?: string; issue?: string },
): Promise<ReturnType<typeof runtimeSkills> & { failure?: string; summary: string; block?: string; trace?: (ReturnType<typeof selectionTrace>[number] | ReturnType<typeof directiveGap> | ReturnType<typeof requiredGap>)[] }> {
  session.assertCurrent();
  const outcomeOf = (r: SemanticResult) => selectionOutcome(r, !!solo);
  const retry: SelectionRetry | undefined = solo && { previous: solo.previous, model: options.model, budget: input.budget, loaded: input.loaded, injected: input.injectedTexts,
    deny: session.root.intent.contract.deny, reconciled: new Set() };
  const auto = await semanticRuntimeSkills(input, units, createSemanticInvoker({ ...options, solo: !!solo }), session.priorEvaluations(), retry);
  session.assertCurrent();
  if (retry?.key && retry.previous === retry.key && !auto.results.length) {
    const summary = solo?.issue ?? "未載入 Skill（必要 Skill 不足）";
    return { sources: [], roots: [], expected: undefined, plans: [], notes: ["unchanged selection block"], failure: summary, summary, block: retry.key };
  }
  const plans = auto.plans;
  if (!plans.length) plans.push(semanticExpectation({ binding: null, evaluation: null, receipts: [] }));
  const gap = auto.results.find(r => r.gap || outcomeOf(r) === "unknown");
  const failure = !auto.results.length ? "未載入 Skill（選取失敗，invalid snapshot）"
    : gap ? "未載入 Skill（選取失敗，" + (gap.gap ?? "select") + " / " + (gap.reason ?? "unknown") + "）"
    : undefined;
  // Only the final cumulative inventory for each unit determines sufficiency.
  const final = new Map(auto.results.map(r => [JSON.stringify([r.binding?.taskId, r.binding?.unitId]), r]));
  // Solo cannot start before every directive Skill has loaded, whatever the model answers. An offered
  // one goes to the loader even if the model leaves it out, and being sent there is not enough.
  // Only a contract that denies the bundled method's action waives it.
  // A Team shares directives with roles that may not use the Skill, so there they never block.
  const absent = auto.notes.flatMap(n => /^required skill unavailable: (.+)$/s.exec(n)?.[1] ?? []);
  const chosen = (outcome: string) => new Set([...final.values()].filter(r => outcomeOf(r) === outcome)
    .flatMap(r => r.selection?.selected.flatMap(id => r.binding?.candidates[Number(id.slice(1))]?.name ?? []) ?? []));
  const reconciled = retry?.reconciled ?? new Set<string>();
  const attempted = new Set([...chosen("selected"), ...reconciled]), held = chosen("insufficient");
  const denied = (name: string, origin: string | undefined) => {
    const action = writeAction(name);
    return !!action && origin === "builtin" && session.root.intent.contract.deny.includes(action);
  };
  const waived = (name: string) => denied(name, retry?.directives?.get(name));
  // A Skill held back by another gap was never tried. That gap is the cause, not the Skill.
  const directives = [...new Set(!solo || !auto.results.length ? [] : absent.filter(name => !waived(name) && (attempted.has(name) || !held.has(name)))
    .map(name => attempted.has(name) ? "failed" as const : retry?.directives?.has(name) ? "unselected" as const : "missing" as const))].map(directiveGap);
  // The same holds for a method that the evaluation requires, by the rule of skillDelivery. An
  // equivalent in the group is enough. A unit held by another gap never tried its methods. A method
  // that the reply omits was sent to the loader as well, so what is missing here did not load.
  // Read the validated evaluation itself. Its plan is a size-limited record that can lose the groups.
  const present = new Set([...input.loaded, ...auto.sources.map(s => s.id.slice(6))].map(name => "skill:" + name));
  const required = !solo ? [] : [...final.values()].flatMap(r => {
    const outcome = outcomeOf(r);
    if (r.gap || outcome === "insufficient" || outcome === "unknown") return [];
    const candidate = (id: string) => r.binding?.candidates[Number(id.slice(1))];
    const selected = (id: string) => !!r.selection?.selected.includes(id) || reconciled.has(candidate(id)?.name ?? "");
    return (r.evaluation?.groups ?? []).flatMap(({ mode, ids }, i) => {
      if (!unmet({ mode, ids: ids.map(id => "skill:" + candidate(id)?.name) }, present) ||
        ids.every(id => denied(candidate(id)?.name ?? "", candidate(id)?.scope))) return [];
      const failed = ids.some(selected);
      return failed || r.selection?.outcome === "insufficient"
        ? [{ names: ids.filter(selected).flatMap(id => candidate(id)?.name ?? []), gap: requiredGap(r.binding?.unitId ?? "", failed ? "failed" : "unselected", r.needs?.[i]) }] : [];
    });
  });
  const undelivered = new Set([...absent.filter(name => attempted.has(name)), ...required.flatMap(r => r.names)]);
  // A loaded Skill can be why another did not fit, so shrinking it is a repair as well.
  const displaced = auto.notes.some(n => undelivered.has(/^(?:budget|already injected): (.+)$/s.exec(n)?.[1] ?? ""));
  const failedFiles = () => new Set([...undelivered, ...(displaced ? auto.sources.map(s => s.id.slice(6)) : [])]);
  const deliveries = [...directives, ...required.map(r => r.gap)];
  const insufficient = deliveries.length > 0 || [...final.values()].some(r => outcomeOf(r) === "insufficient");
  let summary = failure ?? (insufficient ? "未載入 Skill（必要 Skill 不足）"
    : auto.sources.length ? "Skill 選取完成"
    : [...final.values()].every(r => outcomeOf(r) === "no_match")
      ? "沒有適合的 Skill" : "未選取 Skill");
  // Warnings carry no Skill identity, so they cannot be tied to a blocked unit.
  const warnings = auto.notes.filter(n => /^(Cannot (list|access) |Invalid or unreadable )/.test(n)).length;
  const trace = solo && (failure || insufficient) ? selectionTrace(units, auto.results, auto.stages) : undefined;
  if (solo && trace) {
    const blocked = trace.filter((row, i) => row.reason && (row.outcome !== "insufficient" || [...final.values()].includes(auto.results[i]!)));
    summary += " · 第 " + solo.round + " 輪 · " + ([...blocked.map(row =>
      [row.unit, row.stage, row.reason].join(" / ")), ...directives.map(d => d.reason), ...required.map(({ gap: g }) => [g.unit, g.stage, g.reason].join(" / "))].join("、") || "來源快照缺失或無效");
  }
  return {
    trace: trace && [...trace, ...deliveries],
    block: !auto.results.some(r => r.gap) && (insufficient || gap) ? undelivered.size ? retry?.deliveryKey?.(failedFiles()) : retry?.key : undefined,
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

const unmet = (group: Pick<ReturnType<typeof semanticExpectation>["groups"][number], "mode" | "ids">, loaded: ReadonlySet<string>) =>
  group.mode === "required" && !group.ids.some(id => loaded.has(id));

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
    [...final.values()].some(plan => plan.groups.some(group => unmet(group, new Set(loaded))));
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
