import { z } from "zod";
import { sha256Of } from "./context-manifest.js";
import type { SemanticSnapshot, SemanticNeed } from "./semantic-contract.js";
import type { semanticProvenance } from "./intent-expectation.js";

const id = z.string().regex(/^r[1-9][0-9]{0,5}$/);
export const requirement = z.strictObject({
  id,
  relation: z.enum(["new", "continue", "split", "replace", "uncertain"]),
  prior: id.nullable(),
});
export const lifecycle = z.strictObject({
  previous: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  depth: z.number().int().nonnegative(),
  edges: z
    .array(
      requirement
        .extend({
          cites: z
            .array(z.string().regex(/^s(?:0|[1-9]\d{0,2})$/))
            .min(1)
            .max(32),
        })
        .nullable(),
    )
    .max(256),
});
type Evidence = z.infer<typeof semanticProvenance>;
type Binding = NonNullable<Evidence["binding"]>;
type Edge = z.infer<typeof lifecycle>["edges"][number];
type ActiveRequirement = { need: SemanticNeed; binding: Binding; origin: string };
const key = (v: unknown) => sha256Of(JSON.stringify(v));

// Exclude inventory, receipts and wall clock from authority. Only newly
// available evidence may extend the original, immutable source sequence.
export function authority(b: Binding) {
  return key([
    b.runId,
    b.instanceId,
    b.runtime,
    b.role,
    b.taskId,
    b.unitId,
    b.phase,
    b.revision,
    b.authority,
    ...(b.sharedAuthority ? [b.sharedAuthority] : []),
    b.sources.filter((s) => s.kind !== "evidence"),
  ]);
}
export function compatible(a: Binding, b: Binding) {
  return (
    authority(a) === authority(b) &&
    a.cutoff <= b.cutoff &&
    a.sources.every((s, i) => key(s) === key(b.sources[i] ?? null)) &&
    b.sources.slice(a.sources.length).every((s) => s.kind === "evidence" && s.at > a.cutoff)
  );
}

export function requirementState() {
  const active = new Map<string, ActiveRequirement>();
  const used = new Set<string>();
  const calls = new Set<string>();
  let previous: string | null = null;
  let depth = 0;
  let last: Binding | undefined;
  function validate(edges: Edge[], needs: readonly (SemanticNeed | null)[], b: Binding) {
    const valid = edges.map((e, i) => {
      const n = needs[i];
      if (
        !e ||
        !n ||
        !e.cites.includes(n.ref) ||
        !b.sources.some((s) => s.ref === n.ref && s.kind !== "evidence") ||
        e.cites.some((ref) => !b.sources.some((s) => s.ref === ref)) ||
        edges.filter((x) => x?.id === e.id).length !== 1
      )
        return null;
      if (e.relation === "continue") return e.id === e.prior && active.has(e.id) ? e : null;
      if (used.has(e.id)) return null;
      if (e.relation === "new" || e.relation === "uncertain") return e.prior === null ? e : null;
      const parent = e.prior && active.get(e.prior);
      if (!parent) return null;
      if (
        e.relation === "replace" &&
        !b.sources.some(
          (s) => s.kind === "evidence" && s.at > parent.binding.cutoff && e.cites.includes(s.ref),
        )
      )
        return null;
      return e;
    });
    return valid.map((e) => {
      if (!e?.prior) return e;
      const siblings = edges.filter((x) => x?.prior === e.prior);
      return (
        e.relation === "split"
          ? siblings.length >= 2 && siblings.every((x) => x?.relation === "split" && valid.includes(x))
          : siblings.length === 1
      )
        ? e
        : null;
    });
  }
  return {
    view(snapshot: SemanticSnapshot) {
      return [...active].map(([id, { need: n, binding }]) => {
        const text = snapshot.sources[Number(n.ref.slice(1))]!.text;
        if (n.to > text.length) throw Error("invalid prior requirement ground");
        const newEvidence = snapshot.sources.flatMap((s, i) =>
          s.kind === "evidence" && s.at > binding.cutoff ? ["s" + i] : [],
        );
        return {
          id,
          kind: n.kind,
          source: n.ref,
          quote: text.slice(n.from, n.to),
          ...(newEvidence.length ? { newEvidence } : {}),
        };
      });
    },
    classify(edges: Edge[], needs: readonly (SemanticNeed | null)[], b: Binding) {
      return { previous, depth, edges: validate(edges, needs, b) };
    },
    // Replay only proof-checked records. A chain binds the evaluation side
    // alone, so selection success and delivery cannot influence the next view.
    append(s: Evidence) {
      const b = s.binding;
      const l = s.lifecycle;
      const call = s.receipts[0]?.callId;
      if (
        !b ||
        !l ||
        !call ||
        calls.has(call) ||
        l.previous !== previous ||
        l.depth !== depth ||
        (last && !compatible(last, b)) ||
        key(validate(l.edges, s.needs ?? [], b)) !== key(l.edges)
      )
        return;
      const origins = new Map<number, string>();
      if (!l.edges.some((e) => e && e.relation !== "uncertain")) return origins;
      calls.add(call);
      previous = key([call, b.digest, l, s.needs]);
      depth++;
      last = b;
      l.edges.forEach((e, i) => {
        if (!e || e.relation === "uncertain") return;
        const origin = e.relation === "continue" ? active.get(e.id)!.origin : key([previous, e.id]);
        if (e.prior) active.delete(e.prior);
        active.set(e.id, { origin, binding: b, need: s.needs![i]! });
        used.add(e.id);
        origins.set(i, origin);
      });
      return origins;
    },
    active,
  };
}
