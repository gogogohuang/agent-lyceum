import { sha256Of } from "./context-manifest.js";
import { z } from "zod";
import { resolveIntentFacts, type IntentBinding, type IntentRoot } from "./intent-contract.js";
import { compatible, lifecycle, requirementState } from "./semantic-history.js";
import { legacyReply, type SemanticBinding, evaluationReply, semanticModel, semanticNeed, semanticSnapshot, semanticUsage, type SemanticResult } from "./semantic-contract.js";
import type { expectation } from "./skill-assessment.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const key = z.string().min(1).max(256);
const tick = z.number().int().nonnegative();
const action = z.enum(["write-product", "write-test", "verify", "read"]);
const candidate = z.strictObject({
  name: key, scope: key, version: digest.nullable(), authorized: z.boolean().nullable(),
  sourceIdentity: digest.optional(),
  action: action.optional(), capability: key.optional(),
});
// Logical identity within the wake's deduplicated inventory, not a file
// revision. Receipts carry these same fields and a separate content digest.
export function localSourceIdentity(runtime: string, scope: string, name: string) {
  return ["host", "project", "config"].includes(scope)
    ? sha256Of(JSON.stringify([runtime, scope, name])) : undefined;
}

/** Trusted metadata only, captured before ranking. null means unverified.
 * action/capability describe what the method does, never its expected grade. */
export type IntentCandidate = z.infer<typeof candidate>;
export const intentProvenance = z.object({
  rules: z.literal(1), fingerprint: digest, revision: tick, cutoff: tick,
  runId: key, instanceId: key, taskId: key, unitId: key, phase: key, runtime: key,
  dispatch: z.enum(["valid", "invalid"]), scope: z.enum(["approved", "pending", "rejected", "none"]),
  action, sourceId: key, sourceVersion: key, pathIds: z.array(key), deny: z.array(action), readOnly: z.boolean(),
  capabilities: z.array(z.object({
    name: key, sourceId: key, sourceVersion: key, at: tick, state: z.enum(["confirmed", "unconfirmed"]),
  })),
  candidates: z.array(candidate).max(256),
});

type Plan = z.infer<typeof expectation>;
type Group = Plan["groups"][number];
export interface IntentExpectationInput {
  root: IntentRoot;
  /** Dispatcher-owned assignment, independent of the incoming reference. */
  binding: IntentBinding;
  reference: unknown;
  runtime: string;
  /** Core verdict on this exact binding, including exclusions and aliases. */
  scope?: "approved" | "pending" | "rejected";
  candidates: readonly IntentCandidate[];
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** One task per snapshot. Rebuild on new evidence, task or runtime.
 * No text, path matching, discovery, ranking or call observations here. */
export function freezeIntentExpectation(input: IntentExpectationInput): Plan {
  const { root, binding: b, runtime, reference } = input;
  const at = new Date().toISOString();
  const gap = (basis: string): Plan => freeze({
    version: 1, at, role: "unknown", groups: [{ mode: "unknown", basis, ids: [] }],
  });
  const { revision, unitId, pathIds, runId, instanceId, taskId, phase, role } = b;
  const facts = resolveIntentFacts(root, { revision, unitId, pathIds }, b);
  if (facts.kind !== "facts") return gap("invalid intent binding");
  if (input.candidates.length > 256 || facts.capabilities.length > 256 || role.length > 256)
    return gap("intent snapshot exceeds budget");
  const dispatched = resolveIntentFacts(root, reference, b);
  const valid = dispatched.kind === "facts" && dispatched.binding.pathIds.length === pathIds.length;
  const versions = new Map(root.intent.contract.sources.map(s => [s.id, s.version]));
  const parsed = intentProvenance.safeParse({
    rules: 1, fingerprint: root.fingerprint, revision, cutoff: b.at, runId, instanceId, taskId, unitId, phase,
    runtime, dispatch: valid ? "valid" : "invalid", scope: facts.scope === "none" ? "none" : input.scope ?? "pending",
    pathIds, deny: facts.deny, readOnly: facts.readOnly,
    action: facts.action, sourceId: facts.sourceId, sourceVersion: versions.get(facts.sourceId),
    capabilities: facts.capabilities.map(c => ({ ...c, sourceVersion: versions.get(c.sourceId) })),
    candidates: input.candidates,
  });
  if (!parsed.success) return gap("invalid intent metadata");
  const intent = parsed.data;
  const groups: Group[] = [];
  const names = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { name } of intent.candidates) {
    if (names.has(name)) ambiguous.add(name);
    names.add(name);
  }
  for (const c of intent.candidates) {
    if (!names.delete(c.name)) continue;
    const id = "skill:" + c.name;
    function add(mode: Group["mode"], basis: string) {
      // Only alternatives for the same obligation share a denominator.
      const equivalent = mode === "required" && groups.find(g => g.mode === mode && g.basis === basis);
      if (equivalent) equivalent.ids.push(id);
      else groups.push({ mode, basis, ids: [id] });
    }
    const builtin = c.scope === "builtin";
    const review = builtin && c.name === "change-review";
    const method = builtin && c.name === "implementation" ? "write-product"
      : builtin && c.name === "regression-test" ? "write-test" : c.action;
    const fact = intent.capabilities.find(f => f.name === c.capability);
    if (ambiguous.has(c.name)) add("unknown", "ambiguous candidate identity");
    else if (c.authorized === false) add("forbidden", "not authorized");
    else if (method && facts.deny.includes(method)) add("forbidden", "root prohibition");
    else if (method && method !== facts.action) add("forbidden", "outside assigned action");
    else if (review && !["reviewer", "inspector"].includes(role)) add("forbidden", "outside review role");
    else if (!c.authorized) add("unknown", "unverified source");
    else if (facts.scope === "pending" && intent.scope !== "approved") add("unknown", "write scope unverified");
    // A verified local header and an unconfirmed fact suffice to defer.
    // Never invent a body digest for an unopened method.
    else if (fact?.state === "unconfirmed" && (c.version || ["host", "project", "config"].includes(c.scope)))
      add("deferred", "capability unconfirmed");
    else if (!c.version && !(fact && c.sourceIdentity &&
      c.sourceIdentity === localSourceIdentity(runtime, c.scope, c.name))) add("unknown", "unverified source");
    else if (fact) add("required", "capability " + fact.name);
    else if (c.capability) add("optional", "no matching capability");
    else if (review) add("required", "independent review");
    else if (method) add("required", "assigned " + method);
    else add("unknown", "missing capability metadata");
  }
  if (!groups.length) groups.push({ mode: "unknown", basis: "no candidate metadata", ids: [] });
  const plan: Plan = { version: 1, at, role, intent, groups };
  return Buffer.byteLength(JSON.stringify(plan)) > 64 * 1024 ? gap("intent snapshot exceeds budget") : freeze(plan);
}

// Only the evaluation side crosses this boundary. The source excerpts,
// descriptions and free-form model explanations never enter the call log.
const snapshot = semanticSnapshot.shape;
const source = snapshot.sources.element.omit({ text: true }).extend({ ref: key, digest });
const method = snapshot.candidates.element.omit({ description: true }).extend({
  ref: key,
  digest,
  version: digest.nullable(),
});
const bindingSchema = z
  .strictObject({
    ...snapshot,
    digest,
    sources: z.array(source).min(1).max(256),
    candidates: z.array(method).max(256),
  })
  .refine(
    (b) =>
      b.sources.some((s) => s.kind === "request") &&
      b.sources.every((s, i) => s.ref === "s" + i && s.at <= b.cutoff) &&
      b.candidates.every((c, i) => c.ref === "c" + i && c.at <= b.cutoff) &&
      new Set(b.sources.map((s) => s.id)).size === b.sources.length &&
      new Set(b.candidates.map((c) => c.name)).size === b.candidates.length,
  );
const usageReceipt = z.strictObject({
  purpose: z.enum(["evaluate", "select"]),
  callId: key.refine((id) => id.trim().length > 0),
  model: semanticModel,
  usage: semanticUsage.nullable(),
});
const receipts = (schema: typeof usageReceipt) =>
  z
    .array(schema)
    .max(2)
    .refine(
      (rs) =>
        rs.every((r, i) => r.purpose === (i === 0 ? "evaluate" : "select")) &&
        new Set(rs.map((r) => r.callId)).size === rs.length,
    );

const rawReceipts = receipts(usageReceipt);

export const semanticProvenance = z.strictObject({
  rules: z.literal(1),
  binding: bindingSchema.nullable(),
  outcome: z.enum(["classified", "no_match", "unknown"]),
  cites: z.array(key).max(32),
  reason: digest.nullable(),
  lifecycle: lifecycle.optional(),
  /** Verified requirement positions, parallel to groups. Absent in older records. */
  needs: z.array(semanticNeed.nullable()).max(256).optional(),
  receipts: receipts(usageReceipt.extend({ callId: digest })),
  proof: digest,
});
type Provenance = z.infer<typeof semanticProvenance>;
const hash = (value: unknown) => sha256Of(JSON.stringify(value));

// Bind the persisted projection to the decision and its evaluation receipt.
// This detects inconsistent records, not a signature from the provider.
function proof(plan: Pick<Plan, "at" | "role" | "groups">, data: Omit<Provenance, "proof">) {
  return hash([
    plan.at,
    plan.role,
    plan.groups.map((g) => [g.mode, g.basis, g.ids]),
    data.rules,
    data.binding,
    data.outcome,
    data.cites,
    data.reason,
    data.receipts,
    // Keep proofs of records without requirement evidence unchanged.
    ...(data.needs ? [data.needs] : []),
    ...(data.lifecycle ? [data.lifecycle] : []),
  ]);
}

export function validSemanticPlan(plan: Plan) {
  const s = semanticProvenance.safeParse(plan.semantic);
  if (!s.success || plan.intent || plan.version !== 1) return false;
  const data = s.data;
  const b = data.binding;
  return (
    !!b &&
    b.role === plan.role &&
    data.receipts[0]?.purpose === "evaluate" &&
    !!data.reason &&
    data.cites.length > 0 &&
    data.cites.every((id) => b.sources.some((x) => x.ref === id)) &&
    (!data.needs ||
      (data.needs.length === plan.groups.length &&
        data.needs.every((n, i) =>
          !n || (plan.groups[i]!.mode === "required" && b.sources.some((x) => x.ref === n.ref))))) &&
    (!data.lifecycle || (data.lifecycle.edges.length === plan.groups.length &&
      data.lifecycle.edges.every((edge,i) => !edge || (plan.groups[i]!.mode === "required" && !!data.needs?.[i])))) &&
    data.proof === proof(plan, data)
  );
}

export function privateBinding(b: SemanticBinding) {
  return {
    ...b,
    sources: b.sources.map((s) => ({ ...s, id: sha256Of(s.id), version: sha256Of(s.version) })),
    candidates: b.candidates.map((c) => ({ ...c, source: sha256Of(c.source) })),
  };
}

export function evaluationHistory(binding: SemanticBinding, plans: readonly Plan[]) {
  const current = privateBinding(binding);
  const state = requirementState();
  const prior = plans.filter(p => p.semantic?.lifecycle && validSemanticPlan(p) &&
    compatible(p.semantic.binding!, current));
  prior.sort((a,b) => a.semantic!.lifecycle!.depth - b.semantic!.lifecycle!.depth);
  for (const p of prior) state.append(p.semantic!);
  return state;
}

export function semanticExpectation(
  result: Pick<SemanticResult, "binding" | "evaluation" | "receipts" | "needs" | "lifecycle">,
): Plan {
  const at = new Date().toISOString();
  const parsed = bindingSchema.safeParse(result.binding);
  const calls = rawReceipts.safeParse(result.receipts);
  const evaluation = (result.lifecycle ? evaluationReply : legacyReply).safeParse(result.evaluation);
  const b = parsed.data;
  const e = evaluation.data;
  const needs = result.needs?.length === e?.groups.length ? result.needs?.map((n) => n && { ...n }) : undefined;
  const safeCalls = (calls.data ?? []).map((r) => ({ ...r, callId: sha256Of(r.callId) }));
  const finish = (groups: Group[], binding: Provenance["binding"], valid: boolean): Plan => {
    const plan = { version: 1 as const, at, role: binding?.role ?? "unknown", groups };
    const data = {
      rules: 1 as const,
      binding,
      receipts: safeCalls,
      outcome: valid && e ? e.outcome : ("unknown" as const),
      cites: valid && e ? e.cites : [],
      reason: valid && e ? sha256Of(e.basis) : null,
      ...(valid && result.lifecycle ? { lifecycle: {
        ...result.lifecycle, edges:groups.map((_,i) => result.lifecycle!.edges[i] ?? null),
      } } : {}),
      ...(valid && needs?.some((n) => n) ? { needs } : {}),
    };
    return freeze({ ...plan, semantic: { ...data, proof: proof(plan, data) } });
  };
  const binding = b ? privateBinding(b) : null;
  const gap = () => {
    const groups: Group[] = [{ mode: "unknown", basis: "missing independent evaluation evidence", ids: [] }];
    const missing = finish(groups, binding, false);
    return Buffer.byteLength(JSON.stringify(missing)) <= 64 * 1024 ? missing : finish(groups, null, false);
  };
  if (!b || !e || !safeCalls.length) return gap();
  const names = new Map(b.candidates.map((c) => [c.ref, "skill:" + c.name]));
  const covered = e.groups.flatMap((g) => g.ids);
  const evidence = new Set(b.sources.map((s) => s.ref));
  if (
    (e.outcome === "classified" && new Set(covered).size !== names.size) ||
    covered.some((id) => !names.has(id)) ||
    [...e.cites, ...e.groups.flatMap((g) => g.cites)].some((id) => !evidence.has(id))
  )
    return gap();

  const groups: Group[] = e.groups.map((g) => ({
    mode: g.mode,
    ids: g.ids.map((id) => names.get(id)!),
    basis: "evaluate " + g.cites.join(",") + " " + sha256Of(g.basis),
  }));
  // Two requirements can share methods, citations and explanation. Keep their
  // findings addressable without changing the basis of any other group.
  const label = (g: Group) => JSON.stringify([g.mode, g.basis, [...g.ids].sort()]);
  const labels = groups.map(label);
  groups.forEach((g, i) => {
    if (labels.filter(l => l === labels[i]).length < 2) return;
    if (result.lifecycle && g.mode === "required") g.basis += " group " + i;
    else if (needs?.[i]) g.basis += " need " + hash(needs[i]);
  });
  if (e.outcome === "no_match") {
    for (const id of names.values())
      groups.push({ mode: "unrelated", ids: [id], basis: "no match " + e.cites.join(",") });
    if (!names.size) groups.push({ mode: "optional", ids: [], basis: "empty inventory" });
  }
  if (e.outcome === "unknown")
    groups.push({ mode: "unknown", ids: [...names.values()], basis: "insufficient evidence" });
  const plan = finish(groups, binding, true);
  return Buffer.byteLength(JSON.stringify(plan)) <= 64 * 1024 ? plan : gap();
}
