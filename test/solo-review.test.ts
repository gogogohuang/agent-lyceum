import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { rejectSoloReviewArgs, reviewerWorkspaceBlock, reviewsInSegment, SOLO_REVIEW_SCHEMA_VERSION } from "../src/solo-review.js";
import { soloReviewProject } from "../src/solo.js";
import { buildReviewerSystemPrompt, buildSystemPrompt } from "../src/prompt.js";
import { outboxDir } from "../src/policy.js";
import { afterEach } from "vitest";
import { makeEnv, type TestEnv } from "./helpers.js";
import { CHECKOUT_SCHEMA_VERSION, loadRunState, newRunState, saveRunState, STATE_SCHEMA_VERSION } from "../src/run-store.js";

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

describe("solo_review in the run state", () => {
  function runDirWith(patch: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solo-review-state-"));
    saveRunState(dir, { ...newRunState({ run_id: "r" }), ...patch } as never);
    return dir;
  }

  it("reads a v2 state without solo_review as undefined", () => {
    expect(loadRunState(runDirWith({})).solo_review).toBeUndefined();
  });

  it("round-trips a v1 record", () => {
    const solo_review = { v: 1, reviewer: "qa-member", send_backs: 1, nudges: 0, segment_start: "", stage: { kind: "implementing" } };
    expect(loadRunState(runDirWith({ schema_version: 5, solo_review })).solo_review).toEqual(solo_review);
  });

  it("refuses a record whose v is not 1 and says to upgrade", () => {
    const solo_review = { v: 2, reviewer: "qa-member", send_backs: 0, nudges: 0, segment_start: "", stage: { kind: "implementing" } };
    expect(() => loadRunState(runDirWith({ schema_version: 5, solo_review }))).toThrow(/Upgrade agent-lyceum/);
  });

  it("refuses a record with no v (the unreleased draft format of #198) with the same clear message, not a schema error", () => {
    const solo_review = { reviewer: "qa-member", send_backs: 0, nudges: 0, stage: { kind: "implementing" } };
    const load = () => loadRunState(runDirWith({ schema_version: 5, solo_review }));
    expect(load).toThrow(/solo_review record with no version/);
    expect(load).toThrow(/Upgrade agent-lyceum/);
    expect(load).not.toThrow(/Run state is invalid/);
  });
});

describe("solo review project and reviewer prompt", () => {
  let env: TestEnv;
  afterEach(() => env?.cleanup());

  it("keeps the implementer solo and lets the reviewer mail only that person", () => {
    env = makeEnv();
    const base = env.project();
    const project = soloReviewProject(base, "fe-member", "qa-member");
    expect(project.solo).toBe("run");
    expect(project.lead).toBe("fe-member");
    expect(project.reviewer).toBe("qa-member");
    expect(project.agents["fe-member"]).toMatchObject({ canMessage: [], canAskUser: false, canEditAgentMd: false });
    expect(project.agents["qa-member"]).toMatchObject({ canMessage: ["fe-member"], canAskUser: false, canEditAgentMd: false });
    expect(base.reviewer).toBeUndefined();
  });

  it("tells the reviewer to send one verdict reply, and still tells the implementer they work alone", () => {
    env = makeEnv();
    const project = soloReviewProject(env.project(), "fe-member", "qa-member");
    const reviewer = buildSystemPrompt(project, project.agents["qa-member"]!);
    const author = buildSystemPrompt(project, project.agents["fe-member"]!);
    expect(reviewer).toContain("reviewing **fe-member**");
    expect(reviewer).toContain("verdict: pass");
    expect(reviewer).toContain("changes_requested");
    expect(reviewer).toContain("fail");
    expect(reviewer).toContain("## Open items");
    expect(reviewer).not.toContain("type: done");
    expect(author).toContain("working alone");
    expect(author).toContain("send `type: done` again");
  });

  it("a solo run without a reviewer does not mention send-backs", () => {
    env = makeEnv();
    const project = soloReviewProject(env.project(), "fe-member", "qa-member");
    const { reviewer: _r, ...rest } = project;
    expect(buildSystemPrompt(rest, rest.agents["fe-member"]!)).not.toContain("send `type: done` again");
  });

  it("puts the outbox path it is given into the reviewer prompt", () => {
    env = makeEnv();
    const project = soloReviewProject(env.project(), "fe-member", "qa-member");
    const out = buildReviewerSystemPrompt(project, project.agents["qa-member"]!, "/x/attempts/a1/outbox");
    expect(out).toContain("/x/attempts/a1/outbox");
    expect(out).not.toContain(outboxDir(project, "qa-member"));
  });
});
