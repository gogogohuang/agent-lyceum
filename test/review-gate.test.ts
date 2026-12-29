import { describe, expect, it } from "vitest";
import { crossRuntimeBlock, teamRunFindings } from "../src/review-gate.js";
import type { ResolvedProject } from "../src/config.js";

function project(runtimes: Record<string, string>): ResolvedProject {
  const agents = Object.fromEntries(Object.entries(runtimes).map(([name, runtime]) => [name, { name, runtime }]));
  return { lead: "lead", agents, pipeline: { enabled: false, maxReviewRounds: 2 } } as unknown as ResolvedProject;
}

describe("crossRuntimeBlock", () => {
  it("stays open when every agent shares a runtime", () => {
    expect(crossRuntimeBlock(project({ lead: "claude-code", fe: "claude-code" }), { implementers: [{ agent: "fe" }] }, "worktree")).toBeUndefined();
  });
  it("names the other runtime when nobody has passed", () => {
    const why = crossRuntimeBlock(
      project({ lead: "claude-code", fe: "claude-code", qa: "codex" }),
      { implementers: [{ agent: "fe" }], reviews: [] },
      "worktree",
    );
    expect(why).toContain("qa");
    expect(why).toContain("verdict: pass");
  });
  it("accepts a pass from the other runtime in this segment", () => {
    expect(
      crossRuntimeBlock(
        project({ lead: "claude-code", fe: "claude-code", qa: "codex" }),
        {
          implementers: [{ agent: "fe" }],
          reopened: [{ at: "2026-11-27T00:00:00.000Z" }],
          reviews: [
            { reviewer: "qa", verdict: "pass", at: "2026-11-26T00:00:00.000Z" },
            { reviewer: "qa", verdict: "pass", at: "2026-11-27T01:00:00.000Z" },
          ],
        },
        "worktree",
      ),
    ).toBeUndefined();
  });
  it("ignores a pass from before the reopen", () => {
    expect(
      crossRuntimeBlock(
        project({ lead: "claude-code", fe: "claude-code", qa: "codex" }),
        {
          implementers: [{ agent: "fe" }],
          reopened: [{ at: "2026-11-27T00:00:00.000Z" }],
          reviews: [{ reviewer: "qa", verdict: "pass", at: "2026-11-26T00:00:00.000Z" }],
        },
        "worktree",
      ),
    ).toContain("qa");
  });
  it("does not treat a shared-folder task, even without read_only, as authorship", () => {
    expect(
      crossRuntimeBlock(
        project({ lead: "claude-code", fe: "codex", qa: "claude-code" }),
        {
          implementers: [],
          wakes: [{ agent: "fe", at: "2026-11-27T01:00:00.000Z", handling: [{ type: "task" }] }],
          reviews: [{ reviewer: "fe", verdict: "pass", at: "2026-11-27T02:00:00.000Z" }],
        },
        "shared",
      ),
    ).toBeUndefined();
  });
  it("turns the gate off when verify.cross_runtime is false", () => {
    const p = project({ lead: "claude-code", fe: "codex", qa: "claude-code" });
    p.verify = { max_rejections: 2, bind_task: false, cross_runtime: false, commands: [] };
    expect(
      crossRuntimeBlock(p, { implementers: [{ agent: "fe", at: "2026-11-27T01:00:00.000Z" }], reviews: [] }, "worktree"),
    ).toBeUndefined();
  });
  it("ignores an implementer from before the reopen", () => {
    expect(
      crossRuntimeBlock(
        project({ lead: "claude-code", fe: "codex", qa: "claude-code" }),
        {
          implementers: [{ agent: "fe", at: "2026-11-26T00:00:00.000Z" }],
          reopened: [{ at: "2026-11-27T00:00:00.000Z" }],
          reviews: [{ reviewer: "fe", verdict: "pass", at: "2026-11-27T02:00:00.000Z" }],
        },
        "worktree",
      ),
    ).toBeUndefined();
  });
  it("ignores the lead's own pass", () => {
    const why = crossRuntimeBlock(
      project({ lead: "claude-code", fe: "codex", qa: "claude-code" }),
      {
        implementers: [{ agent: "fe" }],
        reviews: [{ reviewer: "lead", verdict: "pass", at: "2026-11-27T01:00:00.000Z" }],
      },
      "worktree",
    );
    expect(why).toContain("qa");
  });
  it("does not block when only the lead uses another runtime", () => {
    expect(
      crossRuntimeBlock(
        project({ lead: "codex", fe: "claude-code", qa: "claude-code" }),
        {
          implementers: [{ agent: "fe", at: "2026-11-27T01:00:00.000Z" }],
          reviews: [{ reviewer: "lead", verdict: "pass", at: "2026-11-27T01:00:00.000Z" }],
        },
        "worktree",
      ),
    ).toBeUndefined();
  });
  it("does not block when the other runtime also wrote code", () => {
    expect(
      crossRuntimeBlock(
        project({ lead: "claude-code", fe: "claude-code", qa: "codex" }),
        {
          implementers: [
            { agent: "fe", at: "2026-11-27T01:00:00.000Z" },
            { agent: "qa", at: "2026-11-27T01:00:00.000Z" },
          ],
          reviews: [{ reviewer: "qa", verdict: "pass", at: "2026-11-27T01:00:00.000Z" }],
        },
        "worktree",
      ),
    ).toBeUndefined();
  });
  it("notes when the lead cannot delegate, and when only the lead uses another runtime", () => {
    const blocked = project({ lead: "claude-code", fe: "codex" });
    blocked.agents.lead!.canMessage = [];
    blocked.agents.fe!.canMessage = ["lead"];
    const found = teamRunFindings(blocked);
    expect(found.map((f) => f.level)).toEqual(["info", "warn", "info"]);
    expect(found[0]!.message).toContain("does not edit the repository");
    expect(found[0]!.message).toContain("run --agent");
    expect(found[1]!.message).toContain("cannot send work");
    expect(found[2]!.message).toContain("cross_runtime");
  });
  it("stays quiet for a solo run and for a team that can still get a pass", () => {
    const solo = project({ lead: "claude-code", fe: "codex" });
    solo.solo = "run";
    expect(teamRunFindings(solo)).toEqual([]);
    const ok = project({ lead: "claude-code", fe: "codex", qa: "cursor" });
    ok.agents.lead!.canMessage = "all";
    expect(teamRunFindings(ok).map((f) => f.level)).toEqual(["info"]);
    expect(teamRunFindings(ok)[0]!.message).toContain("run --agent");
  });
  it("worktree mode still accepts a pass from QA who was only sent a review task", () => {
    expect(
      crossRuntimeBlock(
        project({ lead: "claude-code", fe: "claude-code", qa: "codex" }),
        {
          implementers: [{ agent: "fe" }],
          wakes: [{ agent: "qa", at: "2026-11-27T01:00:00.000Z", handling: [{ type: "task" }] }],
          reviews: [{ reviewer: "qa", verdict: "pass", at: "2026-11-27T02:00:00.000Z" }],
        },
        "worktree",
      ),
    ).toBeUndefined();
  });
});

it("marks a mixed-runtime solo change as awaiting external review", () => {
  const p = project({ lead: "claude-code", qa: "codex" });
  p.solo = "run";
  expect(crossRuntimeBlock(p, { implementers: [{ agent: "lead" }] }, "worktree")).toContain("external review");
});

it("allows a solo delivery with no tracked changes", () => {
  const p = project({ lead: "claude-code", qa: "codex" });
  p.solo = "run";
  expect(crossRuntimeBlock(p, {}, "worktree")).toBeUndefined();
});

it("requires a pass for the selected review head", () => {
  const p = project({ lead: "claude-code", qa: "codex" });
  const head = "a".repeat(40);
  const state = {
    review_target: { base: "b".repeat(40), head },
    reviews: [{ reviewer: "qa", verdict: "pass", at: "", head: "c".repeat(40) }],
  };
  expect(crossRuntimeBlock(p, state, "worktree")).toContain("qa");
  state.reviews[0]!.head = head;
  expect(crossRuntimeBlock(p, state, "worktree")).toBeUndefined();
});

describe("crossRuntimeBlock with the solo pipeline", () => {
  const authored = { implementers: [{ agent: "lead" }] };
  it("does not block a solo run on review when the pipeline reviews it", () => {
    const p = project({ lead: "claude-code", fe: "codex" });
    p.solo = "run";
    p.pipeline = { enabled: true, maxReviewRounds: 2 };
    expect(crossRuntimeBlock(p, authored, "worktree")).toBeUndefined();
  });
  it("still blocks a solo run without the pipeline", () => {
    const p = project({ lead: "claude-code", fe: "codex" });
    p.solo = "run";
    p.pipeline = { enabled: false, maxReviewRounds: 2 };
    expect(crossRuntimeBlock(p, authored, "worktree")).toContain("external review");
  });
});

describe("teamRunFindings for a one-agent project", () => {
  const solo = (pipeline: boolean) => {
    const p = project({ lead: "claude-code" });
    p.pipeline = { enabled: pipeline, maxReviewRounds: 2, ...(pipeline ? { reviewer: "frontend-reviewer" } : {}) };
    p.verify = { max_rejections: 2, bind_task: false, cross_runtime: true, require_solo_review: true, commands: [] };
    return p;
  };
  it("warns that a delivery waits for review when the pipeline is off", () => {
    expect(teamRunFindings(solo(false)).map((f) => f.level)).toEqual(["info", "warn"]);
  });
  it("says the pipeline reviews each delivery, and does not warn, when it is on", () => {
    const found = teamRunFindings(solo(true));
    expect(found.map((f) => f.level)).toEqual(["info", "info"]);
    expect(found[1]!.message).toContain("frontend-reviewer");
    expect(found[1]!.message).toContain("2");
  });
});

it("uses the actual instance runtime and excludes passes from another slot of the same author", () => {
  const p = project({ lead: "codex", fe: "codex", qa: "claude-code", independent: "codex" });
  const state = {
    instances: { roles: { fe: ["fe", "fe--2"] } },
    implementers: [{ agent: "fe--2", at: "2" }],
    wakes: [{ agent: "fe--2", runtime: "claude-code", at: "1", handling: [] }, { agent: "fe", runtime: "codex", at: "3", handling: [] }],
    reviews: [{ reviewer: "qa", verdict: "pass", at: "4" }, { reviewer: "fe", verdict: "pass", at: "4" }],
  };
  expect(crossRuntimeBlock(p, state, "worktree")).toContain("independent");
  state.reviews.push({ reviewer: "independent", verdict: "pass", at: "5" });
  expect(crossRuntimeBlock(p, state, "worktree")).toBeUndefined();
  delete p.agents.independent;
  expect(crossRuntimeBlock(p, state, "worktree")).toContain("No eligible");
});

describe("reviews from sibling instances", () => {
  function block(...reviews: [string, string][]) {
    return crossRuntimeBlock(
      project({ lead: "codex", fe: "codex", qa: "claude-code" }),
      {
        instances: { roles: { qa: ["qa", "qa--2"] } },
        implementers: [{ agent: "fe", at: "1" }],
        wakes: [{ agent: "qa--2", runtime: "codex", at: "2", handling: [] }],
        reviews: reviews.map(([reviewer, verdict], i) => ({ reviewer, verdict, at: String(i + 3) })),
      },
      "worktree",
    );
  }

  it("keeps the independent pass in either order", () => {
    expect(block(["qa", "pass"], ["qa--2", "pass"])).toBeUndefined();
    expect(block(["qa--2", "pass"], ["qa", "pass"])).toBeUndefined();
  });

  it("rejects a same-runtime pass alone", () => {
    expect(block(["qa--2", "pass"])).toContain("qa");
  });

  it.each(["changes_requested", "fail"])("blocks a later %s from a sibling", (verdict) => {
    expect(block(["qa", "pass"], ["qa--2", verdict])).toContain("qa");
  });
});
