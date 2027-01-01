import { SemanticFailure } from "./semantic-diagnostic.js";
import { requirement, type lifecycle } from "./semantic-history.js";
import type { expectation } from "./skill-assessment.js";
import { z } from "zod";
import { sha256Of } from "./context-manifest.js";

const text = (limit: number) =>
  z
    .string()
    .max(limit)
    .refine((s) => s.trim().length > 0);
const key = text(256);
const tick = z.number().int().nonnegative();
const kind = z.enum(["request", "constraint", "clarification", "dispatch", "evidence"]);
const candidateId = z.string().regex(/^c(?:0|[1-9]\d{0,2})$/);
const sourceId = z.string().regex(/^s(?:0|[1-9]\d{0,2})$/);
const unique = (items: string[]) => new Set(items).size === items.length;
const bounded = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= 64 * 1024;
const hash = (value: unknown) => sha256Of(JSON.stringify(value));

/** Core supplies original excerpts from verified sources, never generated unit summaries.
 * A candidate's version may be null for an unopened local file. */
export const semanticSnapshot = z
  .strictObject({
    version: z.literal(1),
    revision: tick,
    sharedAuthority: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    authority: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    cutoff: tick,
    runId: key,
    instanceId: key,
    taskId: key,
    unitId: key,
    runtime: z.enum(["codex", "claude-code"]),
    role: key,
    phase: key,
    sources: z
      .array(
        z.strictObject({
          kind,
          id: key,
          version: key,
          at: tick,
          text: text(32768),
        }),
      )
      .min(1)
      .max(256),
    candidates: z
      .array(
        z.strictObject({
          name: key,
          scope: key,
          source: key,
          version: key.nullable(),
          authorized: z.literal(true),
          description: text(4096),
          at: tick,
        }),
      )
      .max(256),
  })
  .refine(
    (s) =>
      bounded(s) &&
      s.sources.some((x) => x.kind === "request") &&
      unique(s.sources.map((x) => x.id)) &&
      unique(s.candidates.map((x) => x.name)) &&
      [...s.sources, ...s.candidates].every((x) => x.at <= s.cutoff),
  );

export type SemanticSnapshot = z.infer<typeof semanticSnapshot>;

const visible = {
  role: key,
  phase: key,
  sources: z
    .array(z.strictObject({ id: sourceId, kind, text: text(32768) }))
    .min(1)
    .max(256),
  candidates: z.array(z.strictObject({ id: candidateId, description: text(4096) })).max(256),
};
function validView(v: ReturnType<typeof project>) {
  return (
    bounded(v) &&
    v.sources.some((x) => x.kind === "request") &&
    v.sources.every((s, i) => s.id === "s" + i) &&
    v.candidates.every((c, i) => c.id === "c" + i)
  );
}
const basis = text(512);
const cites = z.array(sourceId).min(1).max(32).refine(unique);
const ids = z.array(candidateId).max(256).refine(unique);
// A passage grounds the judgment. Only a validated lifecycle edge identifies it.
// Explanations and citations never do. Null means no evidence was given.
const needKind = z.enum(["change", "test", "verify", "review", "investigate", "document", "other"]);
const need = z.strictObject({ kind: needKind, source: sourceId, quote: text(512) });
export const evaluationRequest = z
  .strictObject({
    purpose: z.literal("evaluate"),
    ...visible,
    history: z
      .array(
        need.extend({
          id: requirement.shape.id,
          newEvidence: z.array(sourceId).max(256).refine(unique).optional(),
        }),
      )
      .max(256)
      .optional(),
  })
  .refine(validView)
  .refine(
    (v) =>
      !v.history ||
      (unique(v.history.map((h) => h.id)) &&
        v.history.every(
          (h) =>
            v.sources.some((s) => s.id === h.source && s.kind !== "evidence" && s.text.includes(h.quote)) &&
            h.newEvidence?.every((id) => v.sources.some((s) => s.kind === "evidence" && s.id === id)) !==
              false,
        )),
  );
export const selectionRequest = z
  .strictObject({ purpose: z.literal("select"), ...visible })
  .refine(validView);
export type SemanticRequest = z.infer<typeof evaluationRequest> | z.infer<typeof selectionRequest>;

/** Verified position in an original source. The passage itself stays private. */
export const semanticNeed = z
  .strictObject({ kind: needKind, ref: sourceId, from: tick, to: tick })
  .refine((n) => n.from < n.to);
export type SemanticNeed = z.infer<typeof semanticNeed>;
const legacyGroup = z
  .strictObject({
    mode: z.enum(["required", "forbidden", "prohibited", "unrelated", "optional", "deferred", "unknown"]),
    ids: ids.refine((v) => v.length > 0),
    basis,
    cites,
    need: need.nullable(),
  })
  .refine((g) => g.ids.length === 1 || g.mode === "required");

// One method can serve several needs. Any other repeated ID is contradictory.
function separate(groups: z.infer<typeof legacyGroup>[]) {
  const seen = new Map<string, Set<string>>();
  for (const g of groups) {
    const evidence = g.mode === "required" && g.need ? hash([g.need.kind, g.need.source, g.need.quote]) : "";
    for (const id of g.ids) {
      const prior = seen.get(id);
      if (prior && (!evidence || prior.has("") || prior.has(evidence))) return false;
      seen.set(id, (prior ?? new Set()).add(evidence));
    }
  }
  return true;
}

export const legacyReply = z
  .strictObject({
    purpose: z.literal("evaluate"),
    outcome: z.enum(["classified", "no_match", "unknown"]),
    groups: z.array(legacyGroup).max(256),
    basis,
    cites,
  })
  .refine(
    (r) =>
      bounded(r) &&
      separate(r.groups) &&
      (r.outcome === "classified" ? r.groups.some((g) => g.mode !== "unknown") : !r.groups.length),
  );
export const evaluationReply = legacyReply
  .safeExtend({
    groups: z.array(legacyGroup.safeExtend({ requirement: requirement.nullable() })).max(256),
  })
  .refine((r) => r.groups.every((g) => g.mode === "required" || (!g.need && !g.requirement)));
/** Bump when the select instructions or selectionOutcome change what blocks. A block
 * recorded under other rules is then judged again instead of being replayed. */
export const SELECTION_RULES = 5;
const nativeWork = ["implementation", "testing", "documentation", "verification", "investigation", "review"] as const;
/** A closed vocabulary. Diagnostics may persist it, unlike the model's explanation. */
export const missingCapability = z.strictObject({
  capability: z.enum([...nativeWork, "named-skill", "external-access", "domain-expertise", "other"]),
  need: z.enum(["required", "unknown", "native"]),
  source: sourceId,
});
export type MissingCapability = z.infer<typeof missingCapability>;
const selectionFields = z.strictObject({
  purpose: z.literal("select"),
  outcome: z.enum(["selected", "deferred", "no_match", "insufficient", "unknown"]),
  selected: ids,
  deferred: ids,
  basis,
  cites,
});
const consistent = (r: z.infer<typeof selectionFields>, partial: boolean) =>
  bounded(r) &&
  unique([...r.selected, ...r.deferred]) &&
  (r.outcome === "selected" ? r.selected.length > 0 : !r.selected.length || (partial && r.outcome === "insufficient")) &&
  (!r.deferred.length || r.outcome === "selected" || r.outcome === "deferred");
export const selectionReply = selectionFields
  .extend({ missing: z.array(missingCapability).max(32) })
  .refine((r) => consistent(r, true));
/** The format without gaps, asked of Team and reviewer calls. */
export const plainSelectionReply = selectionFields.refine((r) => consistent(r, false));
/** Replies recorded before missing existed stay readable, with the gap unknown. */
export const selectionAnswer = z.union([selectionReply, plainSelectionReply]);
export type SemanticEvaluation = z.infer<typeof legacyReply> | z.infer<typeof evaluationReply>;
export type SemanticSelection = z.infer<typeof selectionAnswer>;

export const semanticModel = z.enum(["gpt-6.3-astra", "claude-opus-5-6"]);
export const semanticUsage = z.strictObject({
  inputTokens: tick.optional(),
  outputTokens: tick.optional(),
  cacheReadTokens: tick.optional(),
  cacheWriteTokens: tick.optional(),
});
const receipt = z.strictObject({ callId: key, model: semanticModel, usage: semanticUsage.nullable() });
export type SemanticReceipt = z.infer<typeof receipt>;

/** Adapter must start a fresh tool-free, prompt-only call per request, enforce
 * semanticModel before launch and return transport metadata outside the answer.
 * Return a null answer on failure when a usage receipt is available. */
export type SemanticInvoker = (request: SemanticRequest) => Promise<SemanticReceipt & { answer: unknown }>;

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function project(s: SemanticSnapshot) {
  return {
    role: s.role,
    phase: s.phase,
    sources: s.sources.map(({ kind, text }, i) => ({ id: "s" + i, kind, text })),
    candidates: s.candidates.map(({ description }, i) => ({ id: "c" + i, description })),
  };
}

// Keep lookup identities private. Never persist the request or Skill text here.
function provenance(s: SemanticSnapshot) {
  const { sources, candidates, ...binding } = s;
  return freeze({
    ...binding,
    digest: hash(s),
    sources: sources.map(({ text, ...source }, i) => ({ ...source, ref: "s" + i, digest: sha256Of(text) })),
    candidates: candidates.map(({ description, ...candidate }, i) => ({
      ...candidate,
      ref: "c" + i,
      digest: sha256Of(description),
    })),
  });
}
// Only an exact, unambiguous passage of a cited instruction is evidence.
// Trim edge punctuation so quoting style cannot change the position.
function locate(g: SemanticEvaluation["groups"][number], s: SemanticSnapshot): SemanticNeed | null {
  if (g.mode !== "required" || !g.need || !g.cites.includes(g.need.source)) return null;
  const { kind, source: ref, quote } = g.need;
  const source = s.sources[Number(ref.slice(1))];
  if (!source || source.kind === "evidence") return null;
  const start = source.text.indexOf(quote);
  if (start < 0 || source.text.indexOf(quote, start + 1) >= 0) return null;
  const edge = /^[\s\p{P}`]+/u;
  const from = start + (edge.exec(quote)?.[0].length ?? 0);
  const to = start + quote.replace(/[\s\p{P}`]+$/u, "").length;
  return from < to ? { kind, ref, from, to } : null;
}
export type SemanticBinding = ReturnType<typeof provenance>;
export type SemanticResult = {
  binding: SemanticBinding | null;
  evaluation: SemanticEvaluation | null;
  /** One entry per evaluation group. Null means missing or unverifiable evidence. */
  needs?: readonly (SemanticNeed | null)[];
  lifecycle?: z.infer<typeof lifecycle>;
  selection: SemanticSelection | null;
  receipts: readonly (SemanticReceipt & { purpose: SemanticRequest["purpose"] })[];
  reason?: string;
  gap: "snapshot" | "evaluate" | "select" | null;
};

// Undefined when the reply gave no details, which is not the same as no gap.
function missingCapabilities(s: SemanticSelection | null): readonly MissingCapability[] | undefined {
  return s && "missing" in s ? s.missing : undefined;
}
// The agent covers a gap itself only for ordinary work that an instruction asks for.
// A named method, outside access or an ungrounded claim is never native.
function coveredNatively(gap: MissingCapability, binding: SemanticBinding | null) {
  const source = binding?.sources.find((s) => s.ref === gap.source);
  return gap.need === "native" && nativeWork.some((name) => name === gap.capability) && !!source && source.kind !== "evidence";
}
/** Gaps that the agent cannot be shown to cover itself. */
export function blockingGaps({ selection, binding }: Pick<SemanticResult, "selection" | "binding">) {
  return (missingCapabilities(selection) ?? []).filter((gap) => !coveredNatively(gap, binding));
}
/** The outcome that decides expansion, delivery and blocking. The model classifies each gap,
 * this rule decides. An insufficient reply is released only when it names a capability as its
 * sole reason and the agent covers every gap. Missing evidence or details keep blocking.
 * Only the Solo selection before the call may release. Team and reviewers keep the reply. */
export function selectionOutcome(
  result: Pick<SemanticResult, "selection" | "binding">,
  solo: boolean,
): SemanticSelection["outcome"] | undefined {
  const s = result.selection;
  if (!s || !missingCapabilities(s)?.length || s.outcome === "unknown") return s?.outcome;
  if (blockingGaps(result).length) return "insufficient";
  if (!solo || s.outcome !== "insufficient" || s.basis !== "missing-capability") return s.outcome;
  return s.selected.length ? "selected" : "no_match";
}

/** One invocation per unit and decision point. Null means no usable answer,
 * never permission to fall back to inferred facts or widen discovery. */
export async function decideSemantics(
  raw: unknown,
  invoke: SemanticInvoker,
  prior: readonly z.infer<typeof expectation>[] | "legacy" = [],
): Promise<SemanticResult> {
  let binding: SemanticBinding | null = null;
  let evaluation: SemanticEvaluation | null = null;
  let lifecycle: SemanticResult["lifecycle"];
  let needs: SemanticResult["needs"];
  const receipts: Array<SemanticReceipt & { purpose: SemanticRequest["purpose"] }> = [];
  let gap: SemanticResult["gap"] = "snapshot";
  try {
    const snapshot = semanticSnapshot.parse(raw);
    binding = provenance(snapshot);
    const view = project(snapshot);
    const known = new Set(view.candidates.map((c) => c.id));
    const evidence = new Set(view.sources.map((s) => s.id));
    async function ask(request: SemanticRequest) {
      const { answer, ...metadata } = await invoke(freeze(request));
      const info = receipt.parse(metadata);
      if (receipts.some((r) => r.callId === info.callId)) throw Error("duplicate call");
      receipts.push({ ...info, purpose: request.purpose });
      return answer;
    }
    gap = "evaluate";
    const { evaluationHistory, privateBinding } = await import("./intent-expectation.js");
    const state = prior === "legacy" ? null : evaluationHistory(binding, prior);
    const history = state?.view(snapshot);
    const answer = await ask(
      evaluationRequest.parse({ ...view, purpose: "evaluate", ...(history?.length ? { history } : {}) }),
    );
    const current = state ? evaluationReply.parse(answer) : null;
    const expected = current ?? legacyReply.parse(answer);
    const coverage = expected.groups.flatMap((g) => g.ids);
    if (
      ![...expected.cites, ...expected.groups.flatMap((g) => g.cites)].every((id) => evidence.has(id)) ||
      !coverage.every((id) => known.has(id)) ||
      (expected.outcome === "classified" && new Set(coverage).size !== known.size)
    )
      throw Error("invalid evidence or incomplete inventory");
    needs = expected.groups.map((g) => locate(g, snapshot));
    if (state && current) {
      lifecycle = freeze(
        state.classify(
          current.groups.map((g) =>
            g.mode === "required" && g.requirement ? { ...g.requirement, cites: g.cites } : null,
          ),
          needs,
          privateBinding(binding),
        ),
      );
    }
    evaluation = freeze(expected);
    gap = "select";
    const choice = selectionAnswer.parse(await ask(selectionRequest.parse({ ...view, purpose: "select" })));
    if (
      ![...choice.cites, ...(missingCapabilities(choice) ?? []).map((gap) => gap.source)].every((id) => evidence.has(id)) ||
      ![...choice.selected, ...choice.deferred].every((id) => known.has(id))
    )
      throw Error("invalid choice");
    return freeze({ binding, evaluation, needs, lifecycle, selection: choice, receipts, gap: null });
  } catch (error) {
    const reason = error instanceof SemanticFailure ? error.reason : "invalid or missing response";
    return freeze({ binding, evaluation, needs, lifecycle, selection: null, receipts, gap, reason });
  }
}
