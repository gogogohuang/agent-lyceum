import { createHash } from "node:crypto";
import { z } from "zod";

const text = z
  .string()
  .min(1)
  .refine((s) => s.trim() === s);
const logical = text.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const unique = (items: readonly string[]) => new Set(items).size === items.length;
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const common = {
  version: z.literal(1),
  scope: z.array(text).min(1).refine(unique),
  checks: z.array(logical).refine(unique),
  risks: z.array(z.enum(["api", "race", "ui"])).refine(unique),
  fixtures: z.array(text).refine(unique),
};
const schema = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("implementation") }),
  z.strictObject({ ...common, kind: z.literal("report"), estimate: z.enum(["effort", "size"]) }),
  z.strictObject({
    ...common,
    kind: z.literal("history"),
    originalTip: sha,
    targetRef: text
      .regex(/^refs\/heads\/[\w./-]+$/)
      .refine(
        (s) =>
          s.split("/").every((p) => p && !p.startsWith(".") && !p.endsWith(".lock")) &&
          !s.includes("..") &&
          !s.endsWith("."),
      ),
    testOnly: z.array(text).refine(unique).optional(),
  }),
  z.strictObject({ ...common, kind: z.literal("code-review") }),
  z.strictObject({ ...common, kind: z.literal("investigation") }),
]);
export type EvidencePolicy = z.infer<typeof schema>;
export function parsePolicy(raw: unknown, workflow: unknown, configured: readonly string[]) {
  const policy = schema.parse(raw);
  const allowed = {
    implementation: ["fix", "feature", "refactor"],
    report: ["feature"],
    history: ["refactor"],
    "code-review": ["fix", "feature"],
    investigation: ["investigate"],
  };
  if (typeof workflow !== "string" || !allowed[policy.kind].includes(workflow))
    throw new Error("verify_done.kind incompatible with workflow");
  if (!unique(configured) || policy.checks.some((id) => !configured.includes(id)))
    throw new Error("verify_done.checks requires unique configured commands");
  return policy;
}

const inputs = z.strictObject({
  run: text,
  epoch: z.number().int().positive(),
  nonce: logical,
  delivery: text,
  repo: text,
  baseSha: sha,
  sourceSha: sha,
  tree: sha,
  task: z.string().min(1),
  followups: z.array(z.string()),
  criteria: z.array(z.strictObject({ id: logical, label: text })).min(1),
  dependenciesDigest: digest,
  node: text,
  platform: text,
  arch: text,
  environmentDigest: digest,
  fixturesDigest: digest,
  commands: z.array(z.strictObject({ id: logical, digest })),
  verifyIndex: z.number().int().nonnegative().nullable(),
  verifyDigest: digest.nullable(),
  reportDigest: digest,
});
export type EvidenceInputs = z.infer<typeof inputs>;
function hash(...parts: unknown[]) {
  const h = createHash("sha256");
  for (const part of parts) {
    const s = JSON.stringify(part);
    h.update(String(Buffer.byteLength(s)))
      .update(":")
      .update(s);
  }
  return h.digest("hex");
}
export function bindEvidence(policy: EvidencePolicy, input: EvidenceInputs) {
  const data = inputs.parse(input);
  const { commands, criteria, verifyIndex, verifyDigest } = data;
  const ids = commands.map((c) => c.id);
  if (!unique([...ids, ...criteria.map((c) => c.id)]) || policy.checks.some((id) => !ids.includes(id)))
    throw new Error("verify_done conflicting or missing IDs");
  if ((verifyIndex === null) !== (verifyDigest === null) || (commands.length > 0 && verifyIndex === null))
    throw new Error("verify_done missing verify record");
  const requirementsDigest = hash(data.task, data.followups, criteria);
  const bindingId = hash("solo-evidence-v1", schema.parse(policy), data);
  return { data, bindingId, requirementsDigest };
}
export type EvidenceBinding = ReturnType<typeof bindEvidence>;
const claim = z.strictObject({
  id: logical,
  nonce: logical,
  method: z.enum(["command", "observation"]),
  checkId: logical.optional(),
  expected: text,
  actual: text,
  status: z.enum(["PASS", "FAIL", "BLOCKED", "NOT RUN"]),
  ref: logical,
  reason: text.optional(),
});
export type EvidenceClaim = z.infer<typeof claim>;
// Only dispatcher-resolved observations and actual verification records belong here.
export interface EvidenceProofs {
  bindingId: string;
  rows: readonly EvidenceClaim[];
  taskOutcome: "completed" | "partial" | "failed" | "blocked" | null;
  verdict: "pass" | "fail" | "changes_requested" | null;
  delivery: { repo: string | null; ref: string | null; sha: string | null; observed: boolean };
}
export function evaluate(
  policy: EvidencePolicy,
  binding: EvidenceBinding,
  submitted: unknown,
  proofs: EvidenceProofs,
) {
  const { bindingId, data } = binding;
  const current = bindEvidence(policy, data).bindingId === bindingId && proofs.bindingId === bindingId;
  const required = [
    ...data.criteria.map((c) => ({ ...c, kind: "ac" as const })),
    ...data.commands.map((c) => ({ id: c.id, label: c.id, kind: "check" as const })),
  ];
  const ids = new Set(required.map((r) => r.id));
  const checks = new Set(data.commands.map((c) => c.id));
  const blockers: string[] = [];
  function index(raw: unknown, label: string) {
    const map = new Map<string, EvidenceClaim>();
    const parsed = z.array(claim).safeParse(raw);
    if (!parsed.success || !unique(parsed.data.map((c) => c.id)) || parsed.data.some((c) => !ids.has(c.id))) {
      blockers.push("Invalid or duplicate " + label);
    } else for (const row of parsed.data) map.set(row.id, row);
    return map;
  }
  const claims = index(submitted, "claims");
  const trusted = index(proofs.rows, "proofs");
  const rows = required.map((item) => {
    const row = claims.get(item.id);
    const proof = trusted.get(item.id);
    const meta = { ...item, required: true, bindingId };
    if (
      !current ||
      !row ||
      !proof ||
      row.nonce !== data.nonce ||
      JSON.stringify(row) !== JSON.stringify(proof) ||
      (item.kind === "check" && (row.method !== "command" || row.checkId !== item.id)) ||
      (row.method === "command" ? !checks.has(row.checkId ?? "") : row.checkId !== undefined)
    ) {
      const reason = current ? "Missing or mismatched evidence" : "Stale binding";
      blockers.push(item.id + ": " + reason);
      return {
        ...meta,
        method: item.kind === "check" ? ("command" as const) : ("observation" as const),
        expected: null,
        actual: null,
        ref: null,
        status: "BLOCKED" as const,
        reason,
      };
    }
    if (row.status !== "PASS") blockers.push(item.id + ": " + (row.reason ?? row.status));
    const { nonce: _nonce, ...detail } = row;
    return { ...meta, ...detail };
  });
  const mandatory = rows.some((r) => r.status === "BLOCKED")
    ? ("BLOCKED" as const)
    : rows.some((r) => r.status === "FAIL")
      ? ("FAIL" as const)
      : rows.some((r) => r.status === "NOT RUN")
        ? ("NOT RUN" as const)
        : ("PASS" as const);
  const { taskOutcome, verdict, delivery } = proofs;
  const review = {
    required: policy.kind !== "investigation",
    completed: current && verdict !== null,
    verdict: current ? verdict : null,
    approved: current && verdict === "pass",
  };
  const eligible =
    mandatory === "PASS" &&
    taskOutcome === "completed" &&
    (review.approved || (current && !review.required && verdict === null)) &&
    delivery.observed === true &&
    delivery.repo === data.repo &&
    !!delivery.ref &&
    (policy.kind !== "history" || delivery.ref === policy.targetRef) &&
    delivery.sha === data.sourceSha;
  return { rows, blockers, mandatory, taskOutcome, review, delivery: { ...delivery, eligible } };
}
