import path from "node:path";
import { missingSections } from "./format.js";

/** Newest state format a run that names a reviewer is written as. Checkout runs stay at 4. */
export const SOLO_REVIEW_SCHEMA_VERSION = 5;
/** How many `changes_requested` replies one segment accepts before the run ends `partial`. */
export const MAX_REVIEW_SEND_BACKS = 2;
/** How many times a reviewer is reminded to send a verdict before the run ends `partial`. */
export const MAX_REVIEW_NUDGES = 2;

export const REVIEW_PHASES = ["pending", "judged", "settled"] as const;
export type ReviewPhase = (typeof REVIEW_PHASES)[number];

/**
 * One review of one parked done. Written before the reviewer is woken and updated at each step.
 * Resume reads this record, not a router counter or a leftover transition.
 * A reminder or a revised report replaces `wake` when that new wake is claimed.
 */
export interface ReviewWakeRecord {
  /** Parked done this record is judging (`sourceIdOf` of that file). */
  source: string;
  /** Claim id of the reviewer wake that may produce the verdict. Empty until that wake is claimed. */
  wake: string;
  /** Reply that won, once chosen. A second reply for this wake is rejected. */
  reply?: string;
  verdict?: "pass" | "changes_requested" | "fail";
  /** Reminders already owed for this segment. Recorded before `sent` changes. */
  owed: number;
  /** Reminders already handed to the reviewer in this segment. A revised report keeps this. */
  sent: number;
  phase: ReviewPhase;
  /**
   * `false`: opened, but the reviewer wake is not claimed yet, so no reply is this wake's.
   * `true`: `wake` is that claim id. Only a settle of that claim may admit a reply.
   * Absent: a record saved before claim binding. `prior` is the snapshot from when it was opened.
   */
  bound?: boolean;
  /** `sent` already counted for the segment when this record was opened. A nudge is redelivered only above this. */
  floor?: number;
  /** Ignored. Older saves listed outbox names here. A reply is admitted only from this wake's own directory. */
  prior?: string[];
  /** The segment ended with no verdict. Replay closes the run again without a reply id. */
  terminal?: "no-verdict";
  /** Outcome note published with a terminal judgment. */
  note?: string;
}

/**
 * `admit` may be recorded. `second` is another reply for this wake. `older` is not this wake.
 * A bound record admits a file only when it is inside the directory of the claim being settled.
 */
export function reviewAdmission(
  record: ReviewWakeRecord | undefined,
  fileDir: string,
  owningWake: string | undefined,
  owningDir: string | undefined,
): "admit" | "second" | "older" {
  if (!record || record.phase === "settled") return "older";
  if (record.bound !== true || !owningWake || record.wake !== owningWake) return "older";
  if (!owningDir || path.resolve(fileDir) !== path.resolve(owningDir)) return "older";
  if (record.reply) return "second";
  return "admit";
}

export interface SoloReviewState {
  reviewer: string;
  send_backs: number;
  nudges: number;
  /** The `done` moved out of the outbox. Set while the reviewer is the one being woken. */
  pending_source?: string;
  /** The next implementer wake must resume the stored session. Cleared only after that wake succeeds. */
  keep_session?: true;
  /** Reviewer reply already used to finish the run. A resume does not judge it again. */
  consumed_reply?: string;
  /** The wake in progress. Absent on v5 states saved before this field existed. */
  record?: ReviewWakeRecord;
  /**
   * The reply that settled `source`. Written before the terminal outcome and kept,
   * with `pending_source`, until that outcome is saved. Recovery replays this reply id
   * only when `record` is absent (a v5 state from before the wake record).
   */
  transition?: { source: string; reply: string; outcome: "completed" | "partial"; note?: string };
}

/** A human-readable refusal, or `undefined` when the flags may start a run. */
export function rejectSoloReviewArgs(input: {
  agent?: string;
  reviewer?: string;
  projectName: string;
  members: readonly string[];
  globalAgents?: readonly string[];
}): string | undefined {
  const { agent, reviewer, projectName, members, globalAgents } = input;
  if (reviewer === undefined) return undefined;
  if (reviewer.trim() === "") return "`--reviewer` needs a member name.";
  if (!agent) return "`--reviewer` needs `--agent <name>`.";
  if (agent === reviewer) return "`--reviewer` must name a different member than `--agent`.";
  if (members.includes(reviewer)) return undefined;
  const call = globalAgents?.includes(reviewer)
    ? ` "${reviewer}" is in the global library: use \`agent-lyceum call ${reviewer}\` to run it outside the project.`
    : "";
  return `Agent "${reviewer}" is not a member of project "${projectName}" (members: ${members.join(", ")}).${call}`;
}

/** `shared` cannot host a reviewer; a worktree or the project checkout can. */
export function reviewerWorkspaceBlock(mode: "shared" | "worktree" | "checkout"): string | undefined {
  if (mode !== "shared") return undefined;
  return "`--reviewer` needs a git worktree or the project checkout. This run shares the project folder, so a reviewer's edits cannot be put back.";
}

/** Reviews whose `at` is before this segment do not count as this segment's `Reviewed-by` or pass. An empty start keeps every review. */
export function reviewsInSegment<T extends { at: string }>(reviews: readonly T[], segmentStart: string): T[] {
  if (segmentStart === "") return [...reviews];
  return reviews.filter((review) => review.at >= segmentStart);
}

export type ReviewerMail =
  | { kind: "verdict"; verdict: "pass" | "changes_requested" | "fail" }
  | { kind: "no-verdict" };

/** Phrase every refusal of a solo reviewer's outbox carries. No `failure` mail is sent with it. */
export const SOLO_REVIEWER_MAIL_REASON = "only one reply with a verdict";

/** A reply to the implementer with one of the three verdicts and every required section. Anything else is `no-verdict`. */
export function classifyReviewerMail(input: {
  type: string;
  to?: string;
  verdict?: string;
  body: string;
  implementer: string;
}): ReviewerMail {
  const verdict = input.verdict;
  if (
    input.type === "reply" &&
    input.to === input.implementer &&
    (verdict === "pass" || verdict === "changes_requested" || verdict === "fail") &&
    missingSections("reply", input.body).length === 0
  ) {
    return { kind: "verdict", verdict };
  }
  return { kind: "no-verdict" };
}
