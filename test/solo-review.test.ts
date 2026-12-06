import { describe, expect, it } from "vitest";
import { rejectSoloReviewArgs, reviewerWorkspaceBlock, reviewsInSegment, SOLO_REVIEW_SCHEMA_VERSION } from "../src/solo-review.js";
import { CHECKOUT_SCHEMA_VERSION, STATE_SCHEMA_VERSION } from "../src/run-store.js";

describe("solo review args", () => {
  const members = ["fe-member", "lead"];
  const base = { projectName: "demo", members };

  it("accepts a run with no reviewer", () => {
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member" })).toBeUndefined();
  });

  it("names the missing flag, the same person, a stranger, and a global-only agent", () => {
    expect(rejectSoloReviewArgs({ ...base, reviewer: "qa-member" })).toBe("`--reviewer` needs `--agent <name>`.");
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "fe-member" })).toBe(
      "`--reviewer` must name a different member than `--agent`.",
    );
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "qa" })).toBe(
      'Agent "qa" is not a member of project "demo" (members: fe-member, lead).',
    );
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "qa", globalAgents: ["qa"] })).toBe(
      'Agent "qa" is not a member of project "demo" (members: fe-member, lead). "qa" is in the global library: use `agent-lyceum call qa` to run it outside the project.',
    );
  });

  it("refuses a shared folder and accepts a worktree or a checkout", () => {
    expect(reviewerWorkspaceBlock("shared")).toContain("cannot be put back");
    expect(reviewerWorkspaceBlock("worktree")).toBeUndefined();
    expect(reviewerWorkspaceBlock("checkout")).toBeUndefined();
  });

  it("keeps only reviews from this segment, and leaves checkout at schema 4", () => {
    const reviews = [
      { at: "2026-11-28T00:00:00.000Z", verdict: "pass" },
      { at: "2026-11-28T02:00:00.000Z", verdict: "changes_requested" },
    ];
    expect(reviewsInSegment(reviews, "2026-11-28T01:00:00.000Z")).toEqual([reviews[1]]);
    expect(reviewsInSegment(reviews, "")).toEqual(reviews);
    expect(SOLO_REVIEW_SCHEMA_VERSION).toBe(5);
    expect(STATE_SCHEMA_VERSION).toBe(5);
    expect(CHECKOUT_SCHEMA_VERSION).toBe(4);
  });
});
