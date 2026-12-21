import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { checkVerdict, countFindings, parseFindings, type Verdict } from "./review-findings.js";
import { LedgerEntrySchema, type LedgerEntry } from "./review-ledger.js";
import { bindEvidence, type EvidenceBinding, type EvidencePolicy } from "./solo-evidence.js";
import { probePlan, replayProbes } from "./solo-evidence-probes.js";

const text = z.string().max(4096).refine(s => !!s.trim() && !/[\r\n\0]/.test(s));
const detail = z.strictObject({
  id: probePlan.shape.findings.element.shape.id,
  location: text.regex(/^.+:[1-9]\d*$/),
  trigger: text,
  expected: text,
  actual: text,
  method: text,
  disputed: z.boolean(),
}).refine(d => d.actual.trim() !== d.expected.trim());

function requireProof(ok: boolean): asserts ok {
  if (!ok) throw Error("Invalid code review finding evidence");
}

// Additional gate alongside evidenceError, which resolves AC and source references.
// Each FINDING payload is one compact JSON object. Severity and scope stay in the prefix.
export function originalFindings(reply: string, verdict: Verdict) {
  requireProof(Buffer.byteLength(reply) <= 262144);
  const lines = reply.trimEnd().split(/\r?\n/);
  const findings = parseFindings(reply);
  const check = checkVerdict(verdict, findings);
  requireProof(check.ok && !check.adjusted && findings.length <= 64 &&
    lines.filter(l => /^\s*FINDING\b/i.test(l)).length === findings.length &&
    lines.filter(l => /^\s*REVIEW_VERDICT\b/i.test(l)).length === 1 &&
    lines.at(-1)?.trim() === "REVIEW_VERDICT: " + verdict);
  const rows = findings.map(({severity, scope, text}) => ({
    severity, scope, ...detail.parse(JSON.parse(text)),
  }));
  requireProof(new Set(rows.map(r => r.id)).size === rows.length);
  return { rows, completed: true, approved: verdict === "pass" };
}

// Dispatcher selects the unique previous rejection from this delivery, never
// from the fix author's reply. deliveryId is the ledger key, not the epoch.
export interface FindingContext {
  policy: EvidencePolicy;
  binding: EvidenceBinding;
  deliveryId: string;
  reviewedHead: string;
  prior: { entry: LedgerEntry; reply: string };
}

export function findingTargets({policy, binding, deliveryId, reviewedHead, prior}: FindingContext) {
  const entry = LedgerEntrySchema.parse(prior.entry);
  const {data} = binding;
  requireProof(policy.kind === "code-review" && policy.risks.length > 0 &&
    bindEvidence(policy,data).bindingId === binding.bindingId && entry.v === 2 &&
    !!deliveryId && entry.delivery_id === deliveryId && entry.impl_run_id === data.run &&
    entry.base === data.baseSha && entry.head === reviewedHead &&
    entry.verify_head === entry.head && entry.head !== data.sourceSha &&
    entry.verdict === "changes_requested" && entry.raw_verdict === entry.verdict &&
    entry.verdict_adjusted === false && Buffer.byteLength(prior.reply) <= 262144 &&
    createHash("sha256").update(prior.reply).digest("hex") === entry.reply_sha256);
  const {rows} = originalFindings(prior.reply, entry.verdict);
  requireProof(isDeepStrictEqual(countFindings(parseFindings(prior.reply)), entry.findings));
  // Reintroduce the exact reviewed tree under the corrected test overlay.
  // probeRequests checks ancestry, distinct mutant tree and restoration.
  return rows.map(({id,disputed}) => ({
    id, head: entry.head, disputed, ...(disputed ? { mutant: entry.head } : {}),
  }));
}

export function retestRecord(context: FindingContext, proof: {bytes:string;pin:string}) {
  const targets = findingTargets(context);
  const {policy,binding,prior} = context;
  requireProof(prior.entry.v === 2 && replayProbes(policy,binding,proof.bytes,proof.pin));
  requireProof(isDeepStrictEqual(JSON.parse(proof.bytes).plan.findings,targets));
  return {
    bindingId:binding.bindingId, priorDigest:prior.entry.reply_sha256,
    ids:targets.map(t=>t.id), risks:policy.risks, pin:proof.pin,
  };
}

// pin must be read independently from the trusted stage journal. Live callers
// serializeProbes first. Replay performs the same checks without Git or a shell.
export function validateRetest(context: FindingContext, reply: string, verdict: Verdict,
  proof: {bytes:string;pin:string}) {
  try {
    const result = originalFindings(reply, verdict);
    const lines = reply.split(/\r?\n/).filter(l => /^\s*RETESTS\b/i.test(l));
    requireProof(lines.length === 1 && lines[0]!.startsWith("RETESTS: ") &&
      isDeepStrictEqual(JSON.parse(lines[0]!.slice(9)),retestRecord(context,proof)));
    return {completed:true,approved:result.approved};
  } catch {
    return {completed:false,approved:false};
  }
}
