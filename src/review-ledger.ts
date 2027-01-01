import { isDeepStrictEqual } from "node:util";
import { sha256Of } from "./context-manifest.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { RunState } from "./run-store.js";
import { RUNTIMES } from "./schema.js";
import { isCommitId } from "./attribution.js";
import { appendJsonLine, atomicWrite } from "./fs-util.js";
import { NAME_RE, projectPaths } from "./paths.js";
import { withMutexFile } from "./project-lock.js";

const commitId = z.string().refine(isCommitId, "must be a full lowercase commit id");

/** One review of one committed head (spec 35.4). Only SHAs, digests, ids and runtime names: no local paths. */
const LedgerFields = {
    delivery_id: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    impl_run_id: z.string().min(1),
    review_id: z.string().min(1),
    base: commitId,
    head: commitId,
    input_digest: z.string().min(1),
    verify_head: commitId.nullable(),
    impl_runtime: z.string(),
    reviewer_runtime: z.string(),
    reviewer_model: z.string().nullable(),
    verdict: z.enum(["pass", "changes_requested", "fail"]),
    attempt_no: z.number().int().min(1),
    at: z.string(),
    usage: z.record(z.string(), z.unknown()).optional(),
};

/** v2 (spec 36 D-12) adds optional review-quality fields. Solo reviews include the verified tree and the index and digest of the run’s verify record. */
export const LedgerEntrySchema = z.discriminatedUnion("v", [
  z.object({ v: z.literal(1), ...LedgerFields }).strict(),
  z
    .object({
      v: z.literal(2),
      ...LedgerFields,
      resumes_skip: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      supplements: z.string().regex(NAME_RE).optional(),
      runtime_policy: z.object({
        origin: z.enum(["task", "pinned", "history", "unresolved"]).optional(),
        intent: z.enum(["required", "inherit", "unknown"]).optional(), source: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        required: z.boolean(), pinned: z.boolean(), task: z.boolean(),
        setting: z.union([z.boolean(), z.literal("default")]), conflict: z.boolean(),
      }).strict().optional(),
      reviewer_agent: z.string().regex(NAME_RE).optional(),
      findings: z.object({ blocking: z.number().int().min(0), nit: z.number().int().min(0), in_scope: z.number().int().min(0), out_of_scope: z.number().int().min(0) }).strict().optional(),
      verdict_adjusted: z.boolean().optional(),
      raw_verdict: z.enum(["pass", "changes_requested", "fail"]).optional(),
      evidence: z.object({ tree: commitId, verify_digest: z.string().length(64), verify_index: z.number().int().positive(), read_only: z.literal(true), code: z.object({
        epoch: z.number().int().positive(), nonce: z.string().uuid(), snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
        prompt: z.string().regex(/^[a-f0-9]{64}$/),
      }).strict().optional(), report: z.object({
        epoch: z.number().int().positive(), nonce: z.string().uuid(), snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
        content: z.string().regex(/^[a-f0-9]{64}$/), prompt: z.string().regex(/^[a-f0-9]{64}$/),
      }).strict().optional() }).strict().optional(),
      reply_sha256: z.string().min(1).optional(),
    })
    .strict(),
]);

export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

export const LEDGER_FILE = "review-ledger.jsonl";

export function ledgerPath(home: string, project: string): string {
  return path.join(projectPaths(home, project).root, LEDGER_FILE);
}

/** The ledger has a line that does not parse: nothing may be appended until it is fixed (spec 35 G-10). */
export class LedgerCorruptError extends Error {
  constructor(file: string) {
    super(`The review ledger ${file} has a line that does not parse; fix or remove it before another review is recorded.`);
    this.name = "LedgerCorruptError";
  }
}

export class ReviewLimitError extends Error {}

/** Append one entry under an exclusive lock, in one write. A corrupt ledger throws `LedgerCorruptError`; a `review_id` already in the file is a replay and throws `replayed`. */
export function appendEntry(file: string, entry: LedgerEntry, soloLimit?: number, archiveDir?: string, publishSupplement?: () => void): void {
  const parsed = LedgerEntrySchema.parse(entry);
  withMutexFile(`${file}.lock`, () => {
    const cur = readLedger(file);
    if (cur.corrupt) throw new LedgerCorruptError(file);
    if (cur.entries.some((e) => e.review_id === parsed.review_id)) throw new Error(`replayed: review_id ${parsed.review_id} is already in the ledger`);
    if (soloLimit !== undefined && deliveryEntries(cur.entries, parsed.impl_run_id, parsed.delivery_id).length >= soloLimit) {
      throw new ReviewLimitError("Solo review budget exhausted during submission");
    }
    if (parsed.v === 2 && parsed.supplements) {
      const prior = deliveryEntries(cur.entries, parsed.impl_run_id, parsed.delivery_id).at(-1);
      if (!publishSupplement || prior?.review_id !== parsed.supplements || prior.head !== parsed.head || prior.verdict !== "pass")
        throw new ReviewLimitError("Supplement superseded by another submission");
      publishSupplement();
    } else if (parsed.v === 2 && parsed.resumes_skip) {
      const prior = deliveryEntries(cur.entries, parsed.impl_run_id, parsed.delivery_id);
      if (!publishSupplement || prior.some(e => e.head === parsed.head))
        throw new ReviewLimitError("Policy skip superseded by another submission");
      publishSupplement();
    }
    appendJsonLine(file, parsed, { fsync: true });
    // Publish only after the authoritative append, under the same lock. Missing copies block replay.
    if (archiveDir) {
      const rows = deliveryEntries([...cur.entries, parsed], parsed.impl_run_id);
      atomicWrite(path.join(archiveDir, LEDGER_FILE), rows.map(row => JSON.stringify({ ...row, usage: undefined })).join("\n") + "\n");
    }
  }, "the review ledger lock");
}

/** Every line that parses. `corrupt` is true when any non-blank line does not (a torn write, a hand edit): the caller must not skip it silently. */
export function readLedger(file: string): { entries: LedgerEntry[]; corrupt: boolean } {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], corrupt: false };
    throw e;
  }
  const entries: LedgerEntry[] = [];
  let corrupt = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = LedgerEntrySchema.safeParse(JSON.parse(line));
      if (r.success) entries.push(r.data);
      else corrupt = true;
    } catch {
      corrupt = true;
    }
  }
  return { entries, corrupt };
}

export function attemptsFor(entries: readonly LedgerEntry[], implRunId: string): { total: number; changesRequested: number } {
  const mine = entries.filter((e) => e.impl_run_id === implRunId);
  return { total: mine.length, changesRequested: mine.filter((e) => e.verdict === "changes_requested").length };
}

export const requestId = (text: string) => sha256Of(text.trim().replaceAll("\r\n", "\n"));

/** Untagged legacy runs share one budget. Never infer a reset from timestamps or heads. */
export function deliveryEntries(entries: readonly LedgerEntry[], runId: string, delivery?: string) {
  return entries.filter(e => e.impl_run_id === runId && (!delivery || e.delivery_id === delivery));
}

// A shared runtime needs affirmative evidence of a separate reviewer. Older
// entries without an identity remain valid only across runtimes.
export function independentSoloReviewer(entry: LedgerEntry, state: Pick<RunState, "solo_agent" | "wakes">): boolean {
  if (!RUNTIMES.some(rt => rt === entry.reviewer_runtime)) return false;
  const reviewer = entry.v === 2 && entry.reviewer_agent;
  if (!reviewer) return !entry.impl_runtime.split(",").some(rt => rt.trim() === entry.reviewer_runtime);
  return entry.v === 2 && entry.evidence?.read_only === true && !!state.solo_agent && reviewer !== state.solo_agent &&
    !state.wakes.some(w => w.agent.split("--")[0] === reviewer);
}

/** A supplement may change only the reviewer and verdict, never the verification target. */
export function linkedPass(entry: LedgerEntry, previous: LedgerEntry | undefined, state: RunState) {
  return entry.v === 2 && !!entry.supplements && entry.runtime_policy?.required === true &&
    !entry.impl_runtime.split(",").includes(entry.reviewer_runtime) &&
    previous?.v === 2 && previous.review_id === entry.supplements && !previous.supplements &&
    previous.verdict === "pass" && previous.impl_run_id === entry.impl_run_id &&
    previous.delivery_id === entry.delivery_id && previous.head === entry.head && previous.base === entry.base &&
    previous.verify_head === entry.verify_head && previous.input_digest === entry.input_digest &&
    previous.impl_runtime === entry.impl_runtime && previous.impl_runtime.split(",").includes(previous.reviewer_runtime) &&
    independentSoloReviewer(previous, state) && isDeepStrictEqual(previous.evidence, entry.evidence);
}

// Bind a pre-call collision or a missing decision to the exact verified input. A skipped stage is never a synthetic pass.
// Usage is omitted from archived rows, so it cannot participate in replay.
export function skipBinding(state: RunState, writers: string, prior: LedgerEntry[], unresolvedSource?: string) {
  return sha256Of(JSON.stringify([
    state.run_id, state.result_branch, state.deliveries?.at(-1), state.verify, state.verify_done,
    writers, prior.map(row => ({ ...row, usage: undefined })),
    ...(unresolvedSource ? [unresolvedSource] : []),
  ]));
}

export function matchesRuntimeSkip(state: RunState, writers: string, prior: LedgerEntry[], unresolvedSource?: string) {
  const head = state.result_branch?.head;
  return !!head && !!writers && state.solo_agent && state.end_reason === "done" && state.outcome === "completed" &&
    state.review === "skipped" && state.review_reason === "runtime-policy" && state.needs_human_review === true &&
    state.review_rounds === prior.length && prior.every(e => e.head !== head && e.base === state.result_branch?.base &&
      e.verdict === "changes_requested") && state.runtime_skip === skipBinding(state, writers, prior, unresolvedSource);
}

export function linkedSkip(entry: LedgerEntry, state: RunState, prior: LedgerEntry[]) {
  if (entry.v !== 2 || entry.supplements || !entry.resumes_skip || entry.resumes_skip !== state.runtime_skip) return false;
  const policy = entry.runtime_policy;
  if (!policy || policy.intent === "unknown") return false;
  const resolved = !!policy.source && matchesRuntimeSkip(state, entry.impl_runtime, prior, policy.source);
  if (resolved && policy.intent === "inherit" && !policy.required) return independentSoloReviewer(entry, state);
  return policy.required && !entry.impl_runtime.split(",").includes(entry.reviewer_runtime) &&
    (resolved || matchesRuntimeSkip(state, entry.impl_runtime, prior));
}
