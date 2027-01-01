import { workflowReview } from "./solo-evidence-proof.js";
import type { RunState } from "./run-store.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { isRealDir, readRegularFileCappedNoFollow, readRegularFileNoFollow } from "./fs-util.js";
import { checkVerdict, countFindings, parseFindings, type Verdict } from "./review-findings.js";
import type { RequirementPart } from "./review-input.js";
import { linkedPass, type LedgerEntry } from "./review-ledger.js";
import type { VerifyRecord } from "./run-store.js";

export const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export interface Target {
  head: string;
  tree: string;
  input_digest: string;
  verify_digest: string;
  verify_index: number;
  required: string[];
}

// IDs point into the verbatim input. Keep the whole task/follow-up as a check
// even when the author did not put every requirement in the checklist.
export function criteria(parts: RequirementPart[]): string[] {
  const ids: string[] = [];
  for (const [i, part] of parts.entries()) {
    if (part.label.startsWith("repo:")) continue;
    const lines = part.bytes.toString("utf8").split(/\r?\n/);
    if (!lines.some((l) => l.trim())) return [];
    const id = i === 0 ? "task" : `followup-${i}`;
    ids.push(id);
    let section = false;
    for (const [j, line] of lines.entries()) {
      if (/^\s*#+\s/.test(line) || /^\s*(?:acceptance criteria|驗收條件|驗收標準|AC)\s*[:：]\s*$/i.test(line)) {
        section = /^\s*(?:#+\s*)?(?:acceptance|驗收|AC\b)/i.test(line);
        continue;
      }
      if (/^\s*(?:[-*+]\s+\[[ xX]\]|AC[- ]?\d*\s*[:：])/i.test(line) || (section && line.trim())) ids.push(`${id}:L${j + 1}`);
    }
  }
  return ids;
}

export function instructions(target: Target, review_id: string, verify: VerifyRecord): string {
  return [
    "Required checks (task and numbered follow-ups in order, L = 1-based line). Check the whole part as well as each listed criterion.",
    `Review target JSON: ${JSON.stringify({ ...target, review_id })}`,
    `Verified commands (1-based): ${JSON.stringify(verify.commands.map((c) => ({ name: c.name, exit: c.exit })))}`,
    'Before the verdict include exactly one REVIEW_EVIDENCE: line with compact JSON. Copy all target JSON fields and add "checks" and "findings".',
    'checks is an array of {"id":"task","result":"pass","ref":"src/file.ts:12"} with result pass or fail. For pass cover every required ID exactly once, all passing.',
    "findings is an array of reference strings, one per FINDING line in order ([] if none). Every verdict needs evidence. For fail include a finding or a failed check.",
    "Each ref must be an existing repository path:line at head or verify:N for the Nth verified command. Cite only relevant evidence. Use changes_requested only for an in-scope blocker.",
  ].join("\n");
}

const ref = z
  .string()
  .min(1)
  .refine((s) => s === s.trim(), "reference has surrounding whitespace");
const schema = z
  .object({
    review_id: z.string(),
    head: z.string(),
    tree: z.string(),
    input_digest: z.string(),
    verify_digest: z.string(),
    verify_index: z.number(),
    required: z.array(z.string()),
    checks: z.array(z.object({ id: z.string(), result: z.enum(["pass", "fail"]), ref }).strict()),
    findings: z.array(ref),
  })
  .strict();

function resolveRef(repo: string, target: Target, commandCount: number, value: string, cache: Map<string, number>, offline?: "finding" | "check"): boolean {
  const match = /^([^\p{Cc}:]+):([1-9]\d*)$/u.exec(value);
  if (!match) return false;
  const file = match[1]!;
  const line = Number(match[2]);
  if (file === "verify") return line <= commandCount;
  if (file.split("/").some((p) => !p || p === "." || p === "..")) return false;
  // Archive consistency only. The caller authenticates ordered structured locations.
  if (offline) return offline === "finding" && !file.includes("\\") && Number.isSafeInteger(line);
  if (!cache.has(file)) {
    try {
      const bytes = execFileSync("git", ["--no-replace-objects", "cat-file", "blob", `${target.tree}:${file}`], {
        cwd: repo,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (bytes.includes(0)) return false;
      const lines = bytes.toString("utf8").split("\n");
      cache.set(file, lines.length - (lines.at(-1) === "" ? 1 : 0));
    } catch {
      return false;
    }
  }
  return line <= cache.get(file)!;
}

export type AcceptanceChecks = z.infer<typeof schema>["checks"];
type ReportChecks = (counts: CheckCounts, checks: AcceptanceChecks) => void;
export interface CheckCounts { passed: number; failed: number; required: number }

export function evidenceError(
  text: string,
  verdict: Verdict,
  target: Target,
  review_id: string,
  repo: string,
  commandCount: number,
  report?: ReportChecks,
  mode?: "offline" | "commands",
): string | undefined {
  const lines = text.split(/\r?\n/);
  const records = lines.filter((l) => /^\s*REVIEW_EVIDENCE\s*:/.test(l));
  if (records.length !== 1) return "expected exactly one REVIEW_EVIDENCE: JSON line";
  const verdicts = lines.filter((l) => /^\s*REVIEW_VERDICT\s*:/.test(l));
  if (verdicts.length !== 1 || verdicts[0]!.split(":").slice(1).join(":").trim() !== verdict)
    return "missing, inconsistent or duplicate verdict";
  if (text.trimEnd().split(/\r?\n/).at(-1)?.trim() !== verdicts[0]!.trim()) return "REVIEW_VERDICT must be last";
  let raw: unknown;
  try {
    raw = JSON.parse(records[0]!.slice(records[0]!.indexOf(":") + 1));
  } catch {
    return "invalid REVIEW_EVIDENCE JSON";
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", ");
  const e = parsed.data;
  for (const [key, expected] of Object.entries({ ...target, review_id })) {
    if (JSON.stringify(e[key as keyof typeof e]) !== JSON.stringify(expected)) return `stale or incorrect ${key}`;
  }
  const findings = parseFindings(text);
  if (lines.filter((l) => /^\s*FINDING\b/i.test(l)).length !== findings.length) return "malformed FINDING line";
  const checked = checkVerdict(verdict, findings);
  if (!checked.ok || checked.adjusted) return "verdict contradicts findings";
  if (e.findings.length !== findings.length) return `expected ${findings.length} finding references, got ${e.findings.length}`;
  const cache = new Map<string, number>();
  const valid = (s: string, finding = false) => resolveRef(repo, target, commandCount, s, cache, mode ? (finding && mode === "offline" ? "finding" : "check") : undefined);
  for (const [i, value] of e.findings.entries()) if (!valid(value, true)) return `invalid reference for finding ${i + 1}: ${value}`;
  const pending = new Set(target.required);
  for (const check of e.checks) {
    if (!pending.delete(check.id)) return `unexpected or duplicate AC ${check.id}`;
    if (!valid(check.ref)) return `invalid reference for ${check.id}: ${check.ref}`;
    if (verdict === "pass" && check.result !== "pass") return `failed AC ${check.id} contradicts pass`;
  }
  if (verdict === "pass" && pending.size) return `missing required AC: ${[...pending].join(", ")}`;
  if (verdict === "fail" && !findings.length && !e.checks.some((c) => c.result === "fail")) return "fail requires a finding or failed AC";
  report?.({ required: target.required.length, passed: e.checks.filter(c => c.result === "pass").length, failed: e.checks.filter(c => c.result === "fail").length }, e.checks);
}

export function storedError(dir: string, entry: LedgerEntry, target: Target, repo: string, commandCount: number, report?: ReportChecks, state?: RunState, prior?: LedgerEntry[]): string | undefined {
  if (entry.v !== 2 || !entry.reviewer_runtime.trim()) return "missing independent evidence";
  const id = entry.review_id;
  if (
    !/^[\w-][\w.-]*$/.test(id) ||
    !isRealDir(path.join(dir, "reviews")) ||
    readRegularFileNoFollow(path.join(dir, "review-attempt"))?.toString() !== id
  )
    return "missing or superseded review attempt";
  if (entry.supplements) {
    const source = prior?.at(-1);
    if (!state || !source || !linkedPass(entry, source, state)) return "Missing or changed supplement source";
    prior = prior!.slice(0, -1);
    const error = checkStoredReply(dir, source, target, repo, commandCount, undefined, state, prior);
    if (error) return error;
  }
  return checkStoredReply(dir, entry, target, repo, commandCount, report, state, prior);
}

function checkStoredReply(dir: string, entry: LedgerEntry, target: Target, repo: string, commandCount: number, report?: ReportChecks, state?: RunState, prior?: LedgerEntry[]): string | undefined {
  const id = entry.review_id;
  if (entry.v !== 2 || !entry.evidence || entry.raw_verdict !== entry.verdict || entry.verdict_adjusted !== false ||
      !/^[\w-][\w.-]*$/.test(id)) return "missing independent evidence";
  const file = path.join(dir, "reviews", id + ".md");
  const capped = entry.evidence.code ? readRegularFileCappedNoFollow(file,262144,{singleLink:true}) : undefined;
  const bytes = capped ? (capped.ok && !capped.truncated ? capped.buf : undefined) : readRegularFileNoFollow(file);
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== entry.reply_sha256) return "missing or changed review reply";
  const text = bytes.toString();
  if (
    entry.evidence.tree !== target.tree ||
    entry.evidence.verify_digest !== target.verify_digest ||
    entry.evidence.verify_index !== target.verify_index ||
    digestOf(countFindings(parseFindings(text))) !== digestOf(entry.findings ?? null)
  )
    return "review metadata mismatch";
  try {
    const workflow = workflowReview(dir, state, target.head, repo, prior);
    if (workflow && "code" in workflow) {
      if (entry.evidence.report || JSON.stringify(workflow.code)!==JSON.stringify(entry.evidence.code) ||
          entry.delivery_id!==state?.deliveries?.at(-1) || entry.impl_run_id!==state?.run_id ||
          entry.base!==state?.result_branch?.base || entry.head!==target.head || entry.verify_head!==target.head ||
          entry.input_digest!==target.input_digest) return "Missing or stale code review receipt";
    } else if (entry.evidence.code || JSON.stringify(workflow?.receipt) !== JSON.stringify(entry.evidence.report)) return "Missing report prompt receipt";
    return workflow?.check(text,entry.verdict) ?? evidenceError(text, entry.verdict, target, id, repo, commandCount, report);
  } catch (error) {
    return "Workflow proof unavailable: " + String(error).slice(0, 200);
  }
}
