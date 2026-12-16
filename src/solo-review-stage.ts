import { MAX_REVIEW_NUDGES, MAX_REVIEW_SEND_BACKS, type SoloReviewState } from "./solo-review.js";

/** Pure transitions of the solo review record: no fs, no clock, no randomness. Inputs are never changed. */

export function afterVerdict(s: SoloReviewState & { stage: { kind: "judged" } }): {
  next: SoloReviewState;
  action: "finish" | "send_back" | "finish_partial";
  note?: string;
} {
  const { source, n, verdict } = s.stage;
  const closed = (): SoloReviewState => ({ ...s, stage: { kind: "closed", source, n, verdict } });
  if (verdict === "pass") return { next: closed(), action: "finish" };
  if (verdict === "changes_requested") {
    if (s.send_backs < MAX_REVIEW_SEND_BACKS) {
      return { next: { ...s, send_backs: s.send_backs + 1, keep_session: true, stage: { kind: "implementing" } }, action: "send_back" };
    }
    return { next: closed(), action: "finish_partial", note: `The reviewer still asked for changes after the send-back limit (${MAX_REVIEW_SEND_BACKS}).` };
  }
  return { next: closed(), action: "finish_partial", note: "The reviewer failed the work." };
}

export function afterSilence(s: SoloReviewState & { stage: { kind: "silent" } }): {
  next: SoloReviewState;
  action: "nudge" | "finish_partial";
  note?: string;
} {
  const { source, n, report } = s.stage;
  if (s.nudges < MAX_REVIEW_NUDGES) {
    return { next: { ...s, nudges: s.nudges + 1, stage: { kind: "review", source, n: n + 1, report, nudged: true } }, action: "nudge" };
  }
  return {
    next: { ...s, stage: { kind: "closed", source, n, verdict: "no-verdict" } },
    action: "finish_partial",
    note: `The reviewer gave no verdict after ${MAX_REVIEW_NUDGES} nudges.`,
  };
}

/** A reopened run starts a new segment: counters reset, the previous segment's closed stage is dropped. */
export function reopened(s: SoloReviewState, at: string): SoloReviewState {
  const { keep_session: _drop, ...rest } = s;
  return { ...rest, send_backs: 0, nudges: 0, segment_start: at, stage: { kind: "implementing" } };
}
