import { isVerdict, type ReviewRecord, type Verdict } from "./attribution.js";
import type { AttemptRecord, ClaimStatus } from "./message-store.js";
import type { SoloReviewState } from "./run-store.js";

export const MAX_REVIEW_SEND_BACKS = 2;
export const MAX_REVIEW_NUDGES = 2;

/** Human-readable refusal, or undefined when the arguments are fine (D-01). */
export function rejectSoloReviewArgs(input: {
  agent?: string;
  reviewer?: string;
  projectName: string;
  members: readonly string[];
  globalAgents?: readonly string[];
}): string | undefined {
  if (input.reviewer === undefined) return undefined;
  if (input.agent === undefined) return "`--reviewer` needs `--agent <name>`.";
  if (input.reviewer === input.agent) return "`--reviewer` must name a different member than `--agent`.";
  if (!input.members.includes(input.reviewer)) {
    const call = input.globalAgents?.includes(input.reviewer)
      ? ` "${input.reviewer}" is in the global library: use \`agent-lyceum call ${input.reviewer}\` to run it outside the project.`
      : "";
    return `Agent "${input.reviewer}" is not a member of project "${input.projectName}" (members: ${input.members.join(", ")}).${call}`;
  }
  return undefined;
}

/** D-14: a sentence for "shared", undefined for "worktree" and "checkout". */
export function reviewerWorkspaceBlock(mode: "shared" | "worktree" | "checkout"): string | undefined {
  if (mode === "shared") {
    return "`--reviewer` needs a git worktree or the project checkout. This run shares the project folder, so a reviewer's edits cannot be put back.";
  }
  return undefined;
}

/** Plan §5.5a row 4: is this reviewer outbox file an acceptable verdict reply? */
export type ReviewerMailClass = { ok: true; verdict: Verdict } | { ok: false; reason: string };

export function classifyReviewerMail(input: { type: string; to: string; verdict?: unknown; implementer: string }): ReviewerMailClass {
  if (input.type !== "reply") return { ok: false, reason: `reviewer mail must be a \`reply\` (got \`${input.type}\`)` };
  if (input.to !== input.implementer) return { ok: false, reason: `reviewer mail must go to \`${input.implementer}\` (got \`${input.to}\`)` };
  if (!isVerdict(input.verdict)) return { ok: false, reason: "reviewer reply needs `verdict: pass`, `changes_requested` or `fail`" };
  return { ok: true, verdict: input.verdict };
}

/** Shared-outbox file name of one reviewer attempt. A late writer from another attempt cannot overwrite it. */
export function reviewReplyFileName(attemptId: string): string {
  return `reply-${attemptId}.md`;
}

/** Transport token the reviewer copies into `reply_to`. The inbox stores `inputId` alone. */
export function reviewReplyToken(inputId: string, attemptId: string): string {
  return `${inputId}@${attemptId}`;
}

/** Bytes of one reviewer outbox file. Larger files are `oversize` and are not parsed. */
export const REVIEWER_MAIL_MAX_BYTES = 65536;
/** Bytes of the leading frontmatter, both `---` fences included. */
export const REVIEWER_FRONTMATTER_MAX_BYTES = 8192;
/** Other `.md` names considered in one reviewer outbox pass, after the expected reply file. */
export const REVIEWER_OTHER_CAP = 64;

export type ReviewerScalars =
  | { ok: false; reason: `rejected field ${"run_id" | "reply_to" | "type" | "to" | "verdict" | "subject"}` }
  | { ok: true; to: string; type: string; verdict: unknown; subject: string };

export type ReviewerFieldResult =
  | ReviewerScalars
  | { ok: false; reason: "missing or stale reviewer reply_to" }
  | { ok: false; reason: "run_mismatch"; literal: string };

type ScalarKind = "missing" | "null" | "string" | "number" | "boolean" | "container";

function scalarKind(value: unknown): ScalarKind {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "container";
}

function scalarLiteral(value: string | number | boolean): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Object.is(value, -0)) return "-0";
  return Number.isFinite(value) ? value.toString(10) : "NaN";
}

/** How a failed reviewer read is handled. Availability errors propagate; a missing file is absence. */
export function reviewerIoDisposition(reason: string): "throw" | "item" | "absent" {
  if (reason === "open_error:ENOSPC" || reason === "open_error:EIO") return "throw";
  if (reason === "open_error:ENOENT") return "absent";
  return "item";
}

/**
 * Frontmatter fences included, from the start of `bytes`.
 * Over the budget, or no closing fence inside the first 8192 bytes of a file that starts with one: the parser must not run.
 * A file that does not start with a `---` line is left to the parser.
 */
export function reviewerFrontmatterBudget(bytes: Buffer): "frontmatter over 8192 bytes" | undefined {
  if (bytes.length < 3 || bytes[0] !== 0x2d || bytes[1] !== 0x2d || bytes[2] !== 0x2d) return undefined;
  const window = bytes.subarray(0, Math.min(bytes.length, REVIEWER_FRONTMATTER_MAX_BYTES));
  const fileEnded = bytes.length <= REVIEWER_FRONTMATTER_MAX_BYTES;
  const open = fenceLine(window, 0);
  if (!open.complete && !fileEnded) return "frontmatter over 8192 bytes";
  if (!isFence(window, open.contentStart, open.contentEnd)) return undefined;
  let pos = open.next;
  while (pos < window.length) {
    const line = fenceLine(window, pos);
    if (!line.complete && !fileEnded) return "frontmatter over 8192 bytes";
    if ((line.complete || fileEnded) && isFence(window, line.contentStart, line.contentEnd)) return undefined;
    if (!line.complete) return "frontmatter over 8192 bytes";
    pos = line.next;
  }
  return "frontmatter over 8192 bytes";
}

function fenceLine(bytes: Buffer, from: number): { contentStart: number; contentEnd: number; next: number; complete: boolean } {
  let i = from;
  while (i < bytes.length && bytes[i] !== 0x0a) i++;
  const complete = i < bytes.length;
  let contentEnd = i;
  if (complete && contentEnd > from && bytes[contentEnd - 1] === 0x0d) contentEnd--;
  return { contentStart: from, contentEnd, next: complete ? i + 1 : bytes.length, complete };
}

function isFence(bytes: Buffer, start: number, end: number): boolean {
  return end - start === 3 && bytes[start] === 0x2d && bytes[start + 1] === 0x2d && bytes[start + 2] === 0x2d;
}

/**
 * Field checks in order: run_id, reply_to, type, to, verdict, subject.
 * Containers never go through String(); the first failure stops the rest.
 */
export function reviewerScalars(data: Record<string, unknown>, input: { runId?: string; replyToken: string }): ReviewerFieldResult {
  if (input.runId !== undefined && data.run_id !== undefined) {
    const kind = scalarKind(data.run_id);
    if (kind === "container") return { ok: false, reason: "rejected field run_id" };
    if (kind === "null") return { ok: false, reason: "run_mismatch", literal: "" };
    const literal = scalarLiteral(data.run_id as string | number | boolean);
    if (literal !== input.runId) return { ok: false, reason: "run_mismatch", literal };
  }

  const replyKind = scalarKind(data.reply_to);
  if (replyKind !== "string" || data.reply_to !== input.replyToken) {
    return { ok: false, reason: "missing or stale reviewer reply_to" };
  }

  if (scalarKind(data.type) !== "string") return { ok: false, reason: "rejected field type" };

  const toKind = scalarKind(data.to);
  let to = "";
  if (toKind === "container") return { ok: false, reason: "rejected field to" };
  if (toKind === "string" || toKind === "number" || toKind === "boolean") to = scalarLiteral(data.to as string | number | boolean);

  if (scalarKind(data.verdict) !== "string") return { ok: false, reason: "rejected field verdict" };

  const subjectKind = scalarKind(data.subject);
  let subject = "(no subject)";
  if (subjectKind === "container") return { ok: false, reason: "rejected field subject" };
  if (subjectKind === "string" || subjectKind === "number" || subjectKind === "boolean") subject = scalarLiteral(data.subject as string | number | boolean);

  return { ok: true, to, type: data.type as string, verdict: data.verdict, subject };
}

/** D-16: reviews whose `at` is earlier than the segment start are dropped. Empty segmentStart = keep all. */
export function reviewsInSegment<T extends { at: string }>(reviews: readonly T[], segmentStart: string): T[] {
  if (segmentStart === "") return reviews.slice();
  const start = Date.parse(segmentStart);
  return reviews.filter((review) => Date.parse(review.at) >= start);
}

export interface ReviewMailView {
  id: string;
  from: string;
  type: string;
  verdict?: Verdict;
  file: string;
  /** True when the file is in read/. */
  read: boolean;
}

export interface ReviewClaimView {
  id: string;
  status: ClaimStatus;
  message_ids: readonly string[];
}

export interface ReviewSnapshot {
  review: SoloReviewState;
  implementer: string;
  /** reviewMailIds(review.pending_source, …), built by the caller. Empty when there is no pending_source. */
  reviewIds: ReadonlySet<string>;
  /** Journal: solo-review:<pending_source> delivered. */
  taskDelivered: boolean;
  /** Journal: the current claim's already-counted nudge delivered. */
  nudgeDelivered: boolean;
  /** Raw ids of every unread file in the reviewer's inbox. The function does the F4/F5 netting. */
  reviewerUnreadIds: readonly string[];
  settling?: ReviewClaimView;
  reviewerClaim?: ReviewClaimView;
  /** Mail from the reviewer in the implementer's inbox, unread and read/, in the order the caller lists it. */
  verdictMail: readonly ReviewMailView[];
  sourceMissing: boolean;
}

export type ReviewPhase =
  | { kind: "none" }
  | { kind: "send" }
  | { kind: "reviewing" }
  | { kind: "judge"; mail: ReviewMailView }
  | { kind: "nudge"; claimId: string; n: number }
  | { kind: "finalize"; key: string; mail?: ReviewMailView }
  | { kind: "stuck"; why: string };

/** Plan §3.2. The first matching row wins. F4/F5 netting of unread ids happens here. */
export function deriveReviewPhase(s: ReviewSnapshot): ReviewPhase {
  const ps = s.review.pending_source;
  if (ps === undefined) return { kind: "none" };
  if (s.sourceMissing) return { kind: "stuck", why: "done report missing" };

  const terminal = s.review.counted.find((key) => key.startsWith("final:") || key.startsWith("nudge-cap:"));
  if (terminal !== undefined) {
    if (terminal.startsWith("nudge-cap:")) return { kind: "finalize", key: terminal };
    const id = terminal.slice("final:".length);
    const found = s.verdictMail.find((item) => item.id === id);
    return found ? { kind: "finalize", key: terminal, mail: found } : { kind: "finalize", key: terminal };
  }

  const judge = s.verdictMail.find(
    (item) => item.read === false && item.verdict !== undefined && !s.review.counted.includes(`send-back:${item.id}`),
  );
  if (judge) return { kind: "judge", mail: judge };
  if (!s.taskDelivered) return { kind: "send" };

  const claim = s.settling ?? s.reviewerClaim;
  const ours =
    claim !== undefined &&
    (claim.status === "output_ready" || claim.status === "committed") &&
    claim.message_ids.some((id) => s.reviewIds.has(id))
      ? claim
      : undefined;
  if (ours !== undefined && s.review.counted.includes(`nudge:${ours.id}`) && !s.nudgeDelivered) {
    return { kind: "nudge", claimId: ours.id, n: s.review.nudges };
  }

  const handled = new Set(s.settling?.message_ids ?? []);
  let unread = 0;
  for (const id of s.reviewerUnreadIds) {
    if (s.reviewIds.has(id) && !handled.has(id)) unread += 1;
  }
  const open = s.settling === undefined && (s.reviewerClaim?.status === "claimed" || s.reviewerClaim?.status === "abandoned");
  if (unread > 0 || open) return { kind: "reviewing" };
  if (ours !== undefined && s.review.counted.includes(`nudge:${ours.id}`)) return { kind: "reviewing" };
  if (ours !== undefined && s.review.nudges < MAX_REVIEW_NUDGES) {
    return { kind: "nudge", claimId: ours.id, n: s.review.nudges + 1 };
  }
  if (ours !== undefined) return { kind: "finalize", key: `nudge-cap:${ours.id}` };
  return { kind: "stuck", why: "no reviewer claim handled this review" };
}

/** The review task and nudges 1..2 for this pending source (plan §4.5). */
export function reviewMailIds(pendingSource: string, reviewer: string, idOf: (sourceKey: string, to: string) => string): Set<string> {
  return new Set([
    idOf(`solo-review:${pendingSource}`, reviewer),
    idOf(`solo-review-nudge:${pendingSource}:1`, reviewer),
    idOf(`solo-review-nudge:${pendingSource}:2`, reviewer),
  ]);
}

/** The output_ready attempt with the largest n under the settling claim (plan §4.4, F2). */
export function reviewerAttemptForRouting(
  attempts: readonly AttemptRecord[],
  settling: { id: string } | undefined,
): AttemptRecord | undefined {
  if (settling === undefined) return undefined;
  let best: AttemptRecord | undefined;
  for (const attempt of attempts) {
    if (attempt.claim_id !== settling.id || attempt.status !== "output_ready") continue;
    if (best === undefined || attempt.n > best.n) best = attempt;
  }
  return best;
}

export type ReviewState = "waiting" | "reviewing" | "pass" | "changes_requested" | "fail" | "no_verdict";

/** Plan §5.11. The first rule that holds. */
export function reviewStatus(review: SoloReviewState, reviews: readonly ReviewRecord[], segmentStart: string): ReviewState {
  if (review.counted.some((key) => key.startsWith("nudge-cap:"))) return "no_verdict";
  if (review.pending_source !== undefined) return "reviewing";
  const last = reviewsInSegment(reviews, segmentStart).at(-1);
  return last ? last.verdict : "waiting";
}
