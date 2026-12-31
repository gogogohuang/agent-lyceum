import { z } from "zod";
import { selectionReply, type SemanticInvoker, type SemanticRequest } from "../../../src/semantic-contract.js";
import { data } from "./cases.mjs";

/** Scripted judge with one fixed opinion, not a model. It holds the same view of every case
 * before and after the fix and only fills in the fields that the reply contract offers.
 * strict: any unmet demand is insufficient, the literal reading of the 0.87.2 instructions.
 * recorded: nothing matching is no_match, a partial match is insufficient, as in sample A. */
export type Style = "strict" | "recorded";
type Demand = { source: string; kind: string; capability: string; need: string; by: string[] };

const describes: Record<string, (text: string) => boolean> = {
  implementation: (s) => s.startsWith("Implement features"),
  "regression-test": (s) => s.startsWith("Write regression"),
  "config-migration-docs": (s) => s === data.skills["config-migration-docs"],
};
const offersMissing = () =>
  Object.hasOwn((z.toJSONSchema(selectionReply) as { properties: object }).properties, "missing");
let serial = 0;
export const receipt = (answer: unknown) =>
  ({ callId: "fixed-" + ++serial, model: "gpt-6.3-astra" as const, usage: null, answer });

export function judge(style: Style, change: (gap: { capability: string; need: string; source: string }) => object = (g) => g): SemanticInvoker {
  return async (r: SemanticRequest) => {
    const demands = (data.demands as Demand[]).flatMap((d) => {
      const text = (data.targets[d.source] ?? data.extras[d.source]).text;
      const i = r.sources.findIndex((s) => s.text === text);
      if (i < 0) return [];
      const ids = r.candidates.filter((c) => d.by.some((name) => describes[name]!(c.description))).map((c) => c.id);
      return [{ ...d, ref: "s" + i, text, ids }];
    });
    const cites = demands.map((d) => d.ref);
    const met = demands.filter((d) => d.ids.length);
    const unmet = demands.filter((d) => !d.ids.length);
    if (r.purpose === "evaluate") {
      const used = new Set(met.flatMap((d) => d.ids));
      const groups = [
        ...met.map((d, i) => ({
          mode: "required", ids: d.ids, basis: "fixed", cites: [d.ref],
          need: { kind: d.kind, source: d.ref, quote: d.text },
          requirement: { id: "r" + (r.candidates.length * 10 + i + 1), relation: "new", prior: null },
        })),
        ...r.candidates.filter((c) => !used.has(c.id)).map((c) => ({
          mode: "unrelated", ids: [c.id], basis: "fixed", cites, need: null, requirement: null,
        })),
      ];
      return receipt({ purpose: "evaluate", outcome: groups.length ? "classified" : "no_match", groups, basis: "fixed", cites });
    }
    const outcome = !unmet.length ? "selected" : style === "strict" || met.length ? "insufficient" : "no_match";
    const structured = offersMissing();
    const picks = [...new Set(met.map((d) => d.ids[0]!))];
    return receipt({
      purpose: "select", outcome, deferred: [], cites,
      selected: outcome === "selected" || (structured && outcome === "insufficient") ? picks : [],
      basis: outcome === "insufficient" ? "missing-capability" : "fixed",
      ...(structured ? { missing: unmet.map((d) => change({ capability: d.capability, need: d.need, source: d.ref })) } : {}),
    });
  };
}
