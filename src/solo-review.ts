/** Newest state format a run that names a reviewer is written as. Checkout runs stay at 4. */
export const SOLO_REVIEW_SCHEMA_VERSION = 5;
/** How many `changes_requested` replies one segment accepts before the run ends `partial`. */
export const MAX_REVIEW_SEND_BACKS = 2;
/** How many times a reviewer is reminded to send a verdict before the run ends `partial`. */
export const MAX_REVIEW_NUDGES = 2;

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
  if (!reviewer) return undefined;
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
