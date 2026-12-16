import { missingSections } from "./format.js";

export const SOLO_REVIEW_SCHEMA_VERSION = 5;
export const MAX_REVIEW_SEND_BACKS = 2;
export const MAX_REVIEW_NUDGES = 2;

export type ReviewVerdict = "pass" | "changes_requested" | "fail";

/** One persisted record. A resume reads only this. Every transition is one saveState(). */
export interface SoloReviewState {
  v: 1;
  reviewer: string;
  /** Send-backs and nudges so far in this segment (the run, or one reopen). Both reset to 0 at a reopen. */
  send_backs: number;
  nudges: number;
  /** ISO time the segment started; `reviewsInSegment` uses it. */
  segment_start: string;
  /** The next implementer wake carries the stored session. Removed after that wake's result.ok. */
  keep_session?: true;
  stage: ReviewStage;
}

/** The full content of a done and the meta needed to end the run. After the review is sent the outbox file is not read again, so everything needed to finish is here. */
export interface ReviewReport {
  subject: string;
  body: string;
  from: string;
  head?: string;
  open_pr?: true;
  dispatcher_verification?: { passed: boolean; text: string };
  /** The verify block (already laid out as Markdown); appended to result.md as it is when the run ends. */
  verification_section?: string;
  /** Hash of the implementer's work tree (HEAD plus uncommitted changes) when the review started; a pass covers only this tree. */
  tree?: string;
}

/** How a reviewed run ends, stored in the closed stage so a resume can finish the run the same way. */
export interface ReviewEnd {
  outcome: "completed" | "partial";
  note?: string;
  unresolved?: { verdict: string; subject: string; body: string };
}

export type ReviewStage =
  | { kind: "implementing" }
  /**
   * The done passed the contract and verify and waits for the reviewer. `report` is the done's full content. `nudged`: this
   * turn's mail is the nudge sent from the silent turn before it (`reviewKey(n - 1, "nudge")`), not a "task" of its own.
   */
  | { kind: "review"; source: string; n: number; report: ReviewReport; nudged?: true }
  /** The verdict was read from the winning attempt's directory and is stored here; applying it is a pure function and can be redone. */
  | { kind: "judged"; source: string; n: number; attempt: string; verdict: ReviewVerdict; reply: { subject: string; body: string }; report: ReviewReport }
  /** No verdict. Whether a nudge is left is decided from `nudges` (afterSilence). */
  | { kind: "silent"; source: string; n: number; attempt: string; report: ReviewReport }
  /**
   * Applied: a resume does not judge again. `report` and `end` are what finishing the run needs; while the run's end is not stored
   * yet (a crash after this stage was saved), a resume finishes the run from them.
   */
  | { kind: "closed"; source: string; n: number; verdict: ReviewVerdict | "no-verdict"; report?: ReviewReport; end?: ReviewEnd };

/** A human-readable refusal. undefined when the arguments are fine. */
export function rejectSoloReviewArgs(input: {
  agent?: string;
  reviewer?: string;
  projectName: string;
  members: readonly string[];
  globalAgents?: readonly string[];
}): string | undefined {
  const { agent, reviewer, projectName, members, globalAgents } = input;
  if (reviewer === undefined) return undefined;
  if (agent === undefined) return "`--reviewer` needs `--agent <name>`.";
  if (reviewer === agent) return "`--reviewer` must name a different member than `--agent`.";
  if (!members.includes(reviewer)) {
    const base = `Agent "${reviewer}" is not a member of project "${projectName}" (members: ${members.join(", ")}).`;
    if (globalAgents?.includes(reviewer)) {
      return `${base} "${reviewer}" is in the global library: use \`agent-lyceum call ${reviewer}\` to run it outside the project.`;
    }
    return base;
  }
  return undefined;
}

/** A refusal for a shared folder; undefined for a worktree or the project checkout. */
export function reviewerWorkspaceBlock(mode: "shared" | "worktree" | "checkout"): string | undefined {
  if (mode !== "shared") return undefined;
  return "`--reviewer` needs a git worktree or the project checkout. This run shares the project folder, so a reviewer's edits cannot be put back.";
}

/** Reviews dated before the segment start are not this segment's. An empty `segmentStart` keeps all. */
export function reviewsInSegment<T extends { at: string }>(reviews: readonly T[], segmentStart: string): T[] {
  if (segmentStart === "") return [...reviews];
  return reviews.filter((r) => r.at >= segmentStart);
}

const VERDICTS: readonly string[] = ["pass", "changes_requested", "fail"];

/** A reviewer's mail counts as a verdict only if it is a `reply` to the implementer with one of the three verdicts and every reply section. */
export function classifyReviewerMail(input: {
  type: string;
  to?: string;
  verdict?: string;
  body: string;
  implementer: string;
}): { kind: "verdict"; verdict: ReviewVerdict } | { kind: "no-verdict" } {
  const { type, to, verdict, body, implementer } = input;
  if (type !== "reply" || to !== implementer || verdict === undefined || !VERDICTS.includes(verdict)) return { kind: "no-verdict" };
  if (missingSections("reply", body).length > 0) return { kind: "no-verdict" };
  return { kind: "verdict", verdict: verdict as ReviewVerdict };
}
