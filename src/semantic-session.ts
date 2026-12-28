import type { IntentSession } from "./intent-session.js";
import type { SemanticSnapshot } from "./semantic-contract.js";
import { createSemanticInvoker } from "./semantic-invoker.js";
import { semanticExpectation } from "./intent-expectation.js";
import { semanticRuntimeSkills, type runtimeSkills } from "./runtime-skills.js";

export async function semanticSkills(
  session: IntentSession,
  input: Parameters<typeof semanticRuntimeSkills>[0],
  units: readonly Omit<SemanticSnapshot, "candidates">[],
  options: Parameters<typeof createSemanticInvoker>[0],
): Promise<ReturnType<typeof runtimeSkills>> {
  session.assertCurrent();
  const auto = await semanticRuntimeSkills(input, units, createSemanticInvoker(options), session.priorEvaluations());
  session.assertCurrent();
  const plans = auto.plans;
  if (!plans.length) plans.push(semanticExpectation({ binding: null, evaluation: null, receipts: [] }));
  return {
    sources: auto.sources,
    roots: auto.roots,
    expected: undefined,
    plans,
    notes: [
      ...auto.notes,
      ...auto.stages.map(({ stage, at }, i) =>
        [stage, at, plans[i]?.semantic?.proof, auto.results[i]?.gap ?? "recorded"].join(" / "),
      ),
    ],
  };
}
