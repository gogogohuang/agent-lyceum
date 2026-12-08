import { describe, expect, it } from "vitest";
import type { ReviewRecord } from "../src/attribution.js";
import type { ResolvedProject } from "../src/config.js";
import { deterministicId, type AttemptRecord, type ClaimStatus } from "../src/message-store.js";
import type { SoloReviewState } from "../src/run-store.js";
import { soloProject } from "../src/solo.js";
import {
  MAX_REVIEW_NUDGES,
  classifyReviewerMail,
  deriveReviewPhase,
  rejectSoloReviewArgs,
  reviewMailIds,
  reviewStatus,
  reviewerAttemptForRouting,
  reviewerWorkspaceBlock,
  reviewsInSegment,
  type ReviewClaimView,
  type ReviewMailView,
  type ReviewSnapshot,
} from "../src/solo-review.js";

const members = ["fe-member", "lead"] as const;
const base = { projectName: "demo", members };

const NEEDS_AGENT = "`--reviewer` needs `--agent <name>`.";
const SAME_NAME = "`--reviewer` must name a different member than `--agent`.";
const STRANGER = `Agent "qa" is not a member of project "demo" (members: fe-member, lead).`;
const GLOBAL_ONLY = `${STRANGER} "qa" is in the global library: use \`agent-lyceum call qa\` to run it outside the project.`;
const SHARED = "`--reviewer` needs a git worktree or the project checkout. This run shares the project folder, so a reviewer's edits cannot be put back.";
const VERDICT_REASON = "reviewer reply needs `verdict: pass`, `changes_requested` or `fail`";

describe("solo review rules", () => {
  it("args: no reviewer accepted", () => {
    expect(rejectSoloReviewArgs(base)).toBeUndefined();
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member" })).toBeUndefined();
  });

  it("args: missing agent", () => {
    expect(rejectSoloReviewArgs({ ...base, reviewer: "qa" })).toBe(NEEDS_AGENT);
    // A member name still needs --agent; membership is not checked first.
    expect(rejectSoloReviewArgs({ ...base, reviewer: "fe-member" })).toBe(NEEDS_AGENT);
  });

  it("args: same name", () => {
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "fe-member" })).toBe(SAME_NAME);
    // Same name is checked before membership, including a name that is not a member and one that is only global.
    expect(rejectSoloReviewArgs({ ...base, agent: "qa", reviewer: "qa" })).toBe(SAME_NAME);
    expect(rejectSoloReviewArgs({ ...base, agent: "qa", reviewer: "qa", globalAgents: ["qa"] })).toBe(SAME_NAME);
  });

  it("args: stranger", () => {
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "qa" })).toBe(STRANGER);
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "qa", members: ["lead", "fe-member"] })).toBe(
      `Agent "qa" is not a member of project "demo" (members: lead, fe-member).`,
    );
  });

  it("args: global-only agent", () => {
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "qa", globalAgents: ["qa"] })).toBe(GLOBAL_ONLY);
  });

  it("args: member reviewer accepted", () => {
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "lead" })).toBeUndefined();
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "lead", globalAgents: ["lead"] })).toBeUndefined();
  });

  it("args: stranger sentence equals soloProject ConfigError", () => {
    const project = { name: "demo", agents: { "fe-member": {}, lead: {} } } as ResolvedProject;
    expect(thrownMessage(() => soloProject(project, "qa"))).toBe(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "qa" }));
    expect(thrownMessage(() => soloProject(project, "qa", { globalAgents: ["qa"] }))).toBe(
      rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "qa", globalAgents: ["qa"] }),
    );
  });

  it("workspace: shared refused, worktree and checkout ok", () => {
    expect(reviewerWorkspaceBlock("shared")).toBe(SHARED);
    expect(reviewerWorkspaceBlock("worktree")).toBeUndefined();
    expect(reviewerWorkspaceBlock("checkout")).toBeUndefined();
  });

  it("classify: reply to implementer with verdict accepted", () => {
    for (const verdict of ["pass", "changes_requested", "fail"] as const) {
      expect(classifyReviewerMail({ type: "reply", to: "fe-member", verdict, implementer: "fe-member" })).toEqual({ ok: true, verdict });
    }
  });

  it("classify: done/ask/task rejected", () => {
    for (const type of ["done", "ask", "task"]) {
      expect(classifyReviewerMail({ type, to: "fe-member", verdict: "pass", implementer: "fe-member" })).toEqual({
        ok: false,
        reason: `reviewer mail must be a \`reply\` (got \`${type}\`)`,
      });
    }
  });

  it("classify: no verdict or bad verdict rejected", () => {
    const cases: unknown[] = [undefined, "", "approve", 1];
    for (const verdict of cases) {
      expect(classifyReviewerMail({ type: "reply", to: "fe-member", verdict, implementer: "fe-member" })).toEqual({
        ok: false,
        reason: VERDICT_REASON,
      });
    }
  });

  it("classify: other recipient rejected", () => {
    expect(classifyReviewerMail({ type: "reply", to: "lead", verdict: "pass", implementer: "fe-member" })).toEqual({
      ok: false,
      reason: "reviewer mail must go to `fe-member` (got `lead`)",
    });
  });

  it("classify: first failure wins", () => {
    expect(classifyReviewerMail({ type: "task", to: "lead", implementer: "fe-member" })).toEqual({
      ok: false,
      reason: "reviewer mail must be a `reply` (got `task`)",
    });
    // A reply to the wrong person, with no verdict, fails on the recipient before the verdict check.
    expect(classifyReviewerMail({ type: "reply", to: "lead", implementer: "fe-member" })).toEqual({
      ok: false,
      reason: "reviewer mail must go to `fe-member` (got `lead`)",
    });
  });

  it("segment: earlier reviews dropped, equal and later kept, empty start keeps all, unparsable at dropped", () => {
    const start = "2026-11-28T01:00:00.000Z";
    const reviews = [
      { at: "2026-11-28T00:00:00.000Z", id: "early" },
      { at: start, id: "equal" },
      { at: "2026-11-28T02:00:00.000Z", id: "later" },
      { at: "not-a-date", id: "bad" },
    ];
    const before = reviews.map((review) => ({ ...review }));
    expect(reviewsInSegment(reviews, start)).toEqual([reviews[1], reviews[2]]);
    expect(reviewsInSegment(reviews, "")).toEqual(reviews);
    expect(reviews).toEqual(before);
    const reversed = [reviews[2], reviews[1]];
    expect(reviewsInSegment(reversed, start)).toEqual(reversed);
  });
});

describe("solo review phase", () => {
  const ps = "done-1";
  const taskId = "task-id";
  const claimId = "claim-1";

  it("phase row 1: no pending source → none", () => {
    expect(
      deriveReviewPhase(
        snap({
          sourceMissing: true,
          taskDelivered: false,
          reviewIds: new Set([taskId]),
          reviewerUnreadIds: [taskId],
          verdictMail: [mail("m-open", { verdict: "fail" })],
        }),
      ),
    ).toEqual({ kind: "none" });
  });

  it("phase row 1a: source missing → stuck", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, counted: ["final:m-final"] },
          sourceMissing: true,
          verdictMail: [mail("m-final", { read: true })],
        }),
      ),
    ).toEqual({ kind: "stuck", why: "done report missing" });
  });

  it("phase row 2: counted final → finalize with the mail, also when the mail is already read", () => {
    const open = mail("m-open", { verdict: "fail" });
    const unread = mail("m-final");
    const counted = ["send-back:m-old", "final:m-final", "nudge-cap:c-later"];
    expect(deriveReviewPhase(snap({ review: { pending_source: ps, counted }, verdictMail: [open, unread] }))).toEqual({
      kind: "finalize",
      key: "final:m-final",
      mail: unread,
    });
    const read = mail("m-final", { read: true });
    expect(deriveReviewPhase(snap({ review: { pending_source: ps, counted }, verdictMail: [open, read] }))).toEqual({
      kind: "finalize",
      key: "final:m-final",
      mail: read,
    });
  });

  it("phase row 2: counted nudge-cap → finalize without mail", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, counted: ["nudge-cap:claim-9", "final:m-open"] },
          verdictMail: [mail("m-open", { verdict: "changes_requested" })],
        }),
      ),
    ).toEqual({ kind: "finalize", key: "nudge-cap:claim-9" });
  });

  it("phase row 3: unread verdict not yet sent back → judge", () => {
    const skipped = mail("m-old", { verdict: "changes_requested" });
    const chosen = mail("m-new", { verdict: "fail" });
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, counted: ["send-back:m-old"] },
          verdictMail: [mail("m-read", { read: true, verdict: "pass" }), mail("m-bare", { verdict: undefined }), skipped, chosen],
        }),
      ),
    ).toEqual({ kind: "judge", mail: chosen });
  });

  it("phase row 4: task not delivered → send", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, nudges: 1, counted: [`nudge:${claimId}`] },
          taskDelivered: false,
          nudgeDelivered: false,
          reviewIds: new Set([taskId]),
          settling: claim(claimId, "output_ready", [taskId]),
        }),
      ),
    ).toEqual({ kind: "send" });
  });

  it("phase row 4a: counted nudge not delivered → nudge n = nudges", () => {
    const reminderId = "reminder-id";
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, nudges: 1, counted: [`nudge:${claimId}`] },
          nudgeDelivered: false,
          reviewIds: new Set([taskId, reminderId]),
          reviewerUnreadIds: [taskId, reminderId],
          settling: claim(claimId, "output_ready", [taskId]),
        }),
      ),
    ).toEqual({ kind: "nudge", claimId, n: 1 });
  });

  it("phase row 5: unread review mail → reviewing", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps },
          reviewIds: new Set([taskId, "nudge-1"]),
          reviewerUnreadIds: ["nudge-1"],
          settling: claim(claimId, "output_ready", [taskId]),
        }),
      ),
    ).toEqual({ kind: "reviewing" });
  });

  it("phase row 5: no settling, latest claim claimed or abandoned → reviewing", () => {
    const review = { pending_source: ps, nudges: MAX_REVIEW_NUDGES, counted: [] as string[] };
    expect(
      deriveReviewPhase(snap({ review, reviewIds: new Set([taskId]), reviewerClaim: claim(claimId, "claimed", [taskId]) })),
    ).toEqual({ kind: "reviewing" });
    expect(
      deriveReviewPhase(snap({ review, reviewIds: new Set([taskId]), reviewerClaim: claim(claimId, "abandoned", ["other"]) })),
    ).toEqual({ kind: "reviewing" });
  });

  it("phase row 6: nudge counted and delivered, nothing unread → reviewing", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, nudges: 1, counted: [`nudge:${claimId}`] },
          nudgeDelivered: true,
          reviewIds: new Set([taskId]),
          settling: claim(claimId, "committed", [taskId]),
        }),
      ),
    ).toEqual({ kind: "reviewing" });
  });

  it("phase row 7: no verdict, nudges 1 → nudge n = 2", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, nudges: 1, counted: [] },
          reviewIds: new Set([taskId]),
          settling: claim(claimId, "output_ready", [taskId]),
        }),
      ),
    ).toEqual({ kind: "nudge", claimId, n: 2 });
  });

  it("phase row 8: no verdict, nudges 2 → finalize nudge-cap:<claim>", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, nudges: MAX_REVIEW_NUDGES, counted: ["nudge:older-claim"] },
          reviewIds: new Set([taskId]),
          settling: claim(claimId, "output_ready", [taskId]),
          verdictMail: [mail("m-read", { read: true, verdict: "fail" })],
        }),
      ),
    ).toEqual({ kind: "finalize", key: `nudge-cap:${claimId}` });
  });

  it("phase row 9: claim did not handle this review → stuck", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps },
          reviewIds: new Set([taskId]),
          reviewerUnreadIds: ["stray-id"],
          settling: claim(claimId, "output_ready", ["stray-id"]),
          reviewerClaim: claim("older", "claimed", [taskId]),
        }),
      ),
    ).toEqual({ kind: "stuck", why: "no reviewer claim handled this review" });
  });

  it("phase: verdict beats no-verdict (row 3 before rows 6–8)", () => {
    const open = mail("m-open", { verdict: "changes_requested" });
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, nudges: MAX_REVIEW_NUDGES, counted: [] },
          reviewIds: new Set([taskId]),
          settling: claim(claimId, "committed", [taskId]),
          verdictMail: [open],
        }),
      ),
    ).toEqual({ kind: "judge", mail: open });
  });

  it("settling ids are netted out (F4)", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, nudges: 0 },
          reviewIds: new Set([taskId]),
          reviewerUnreadIds: [taskId],
          settling: claim(claimId, "output_ready", [taskId]),
        }),
      ),
    ).toEqual({ kind: "nudge", claimId, n: 1 });
  });

  it("stray reviewer mail is not counted (F5)", () => {
    expect(
      deriveReviewPhase(
        snap({
          review: { pending_source: ps, nudges: 0 },
          reviewIds: new Set([taskId]),
          reviewerUnreadIds: ["stray-id"],
          settling: claim(claimId, "output_ready", [taskId]),
        }),
      ),
    ).toEqual({ kind: "nudge", claimId, n: 1 });
  });

  it("reviewMailIds: task and two nudges, via deterministicId", () => {
    const reviewer = "qa-member";
    expect(reviewMailIds(ps, reviewer, deterministicId)).toEqual(
      new Set([
        deterministicId(`solo-review:${ps}`, reviewer),
        deterministicId(`solo-review-nudge:${ps}:1`, reviewer),
        deterministicId(`solo-review-nudge:${ps}:2`, reviewer),
      ]),
    );
  });

  it("attempt for routing: only output_ready under the settling claim; stale output_ready of another claim ignored (F2)", () => {
    const committed = attempt({ id: "claim-A-a1", claim_id: "claim-A", n: 8, status: "committed" });
    const failed = attempt({ id: "claim-A-a2", claim_id: "claim-A", n: 7, status: "failed" });
    const readyLow = attempt({ id: "claim-A-a3", claim_id: "claim-A", n: 3, status: "output_ready" });
    const readyHigh = attempt({ id: "claim-A-a5", claim_id: "claim-A", n: 5, status: "output_ready" });
    const other = attempt({ id: "claim-B-a9", claim_id: "claim-B", n: 9, status: "output_ready" });
    const attempts = [committed, failed, readyLow, other, readyHigh];
    expect(reviewerAttemptForRouting(attempts, { id: "claim-A" })).toEqual(readyHigh);
    expect(reviewerAttemptForRouting(attempts, undefined)).toEqual(undefined);
  });

  it("status: waiting before first send; nudge-cap wins over earlier verdict (F10)", () => {
    const empty: SoloReviewState = { reviewer: "qa-member", send_backs: 0, nudges: 0, counted: [] };
    const earlier: ReviewRecord = { reviewer: "qa-member", verdict: "pass", subject: "ok", at: "2026-11-28T02:00:00.000Z" };
    const later: ReviewRecord = { reviewer: "qa-member", verdict: "fail", subject: "no", at: "2026-11-28T04:00:00.000Z" };
    const outside: ReviewRecord = {
      reviewer: "qa-member",
      verdict: "changes_requested",
      subject: "fix",
      at: "2026-11-28T00:00:00.000Z",
    };
    expect(reviewStatus(empty, [], "")).toEqual("waiting");
    expect(
      reviewStatus({ ...empty, pending_source: ps, counted: ["final:m1", "nudge-cap:claim-1"] }, [earlier], ""),
    ).toEqual("no_verdict");
    expect(reviewStatus({ ...empty, pending_source: ps, counted: ["send-back:m1"] }, [earlier, later], "")).toEqual("reviewing");
    expect(reviewStatus(empty, [earlier, later], "2026-11-28T01:00:00.000Z")).toEqual("fail");
    expect(reviewStatus(empty, [earlier, outside], "2026-11-28T01:00:00.000Z")).toEqual("pass");
  });
});

function snap(over: Partial<Omit<ReviewSnapshot, "review">> & { review?: Partial<SoloReviewState> } = {}): ReviewSnapshot {
  const { review, ...rest } = over;
  return {
    review: { reviewer: "qa-member", send_backs: 0, nudges: 0, counted: [], ...review },
    implementer: "fe-member",
    reviewIds: new Set<string>(),
    taskDelivered: true,
    nudgeDelivered: false,
    reviewerUnreadIds: [],
    verdictMail: [],
    sourceMissing: false,
    ...rest,
  };
}

function mail(id: string, over: Partial<ReviewMailView> = {}): ReviewMailView {
  return { id, from: "qa-member", type: "reply", verdict: "pass", file: `${id}.md`, read: false, ...over };
}

function claim(id: string, status: ClaimStatus, messageIds: readonly string[]): ReviewClaimView {
  return { id, status, message_ids: messageIds };
}

function attempt(over: Pick<AttemptRecord, "id" | "claim_id" | "n" | "status">): AttemptRecord {
  return { agent: "qa-member", started_at: "2026-12-08T00:00:00.000Z", ...over };
}

function thrownMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error("soloProject did not throw");
}
