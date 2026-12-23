import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SOLO_REVIEW_PENDING } from "../src/review-gate.js";
import { submitReview } from "../src/review-submit.js";
import { loadRunState } from "../src/run-store.js";
import type { SoloReviewCache } from "../src/solo-review-status.js";
import { buildStatusReport, buildTaskListReport, formatRunDetail, formatStatus, formatTaskList } from "../src/status.js";
import { buildWatchFrame, type FinishedCache } from "../src/status-watch.js";
import type { Run } from "../web/src/types.js";
import { evidenceView } from "../web/src/client/evidence-view.js";
import { runOverview } from "../web/src/client/run-overview.js";
import { group, status } from "../web/src/client/task-data.js";
import { isOpen, runLabel } from "../web/src/client/view.js";
import { git } from "./helpers.js";
import { BRANCH, evidenceReply, makeReviewFixture, type FixtureOptions, type ReviewFixture } from "./review-fixture.js";

const EXTERNAL = "Tracked changes require external review by another runtime. This solo run cannot dispatch a reviewer and will finish partial while review is pending.";
/** What 0.x runs recorded before the wording changed. */
const LEGACY = "Independent cross-runtime review is required. This run will finish partial pending review of the delivered revision in a separate read-only review run.";

let f: ReviewFixture;
afterEach(() => f?.env.cleanup());

function fixture(note: string | undefined = SOLO_REVIEW_PENDING, o: FixtureOptions = {}) {
  f = makeReviewFixture({ crossRuntime: true, ...o });
  f.setState((s) => { s.outcome_note = note; });
}
const review = (verdict = "pass") => submitReview({
  home: f.env.home, project: "demo", implRunId: f.runId, reviewer: "fe-member",
  invoker: async (i) => evidenceReply(i.userPrompt, verdict), say: () => {},
});

/** Every surface must say `label`, while the recorded outcome stays partial. */
function expectShown(label: "待審查" | "已完成" | "部分完成") {
  const p = f.env.project();
  const cli = label === "部分完成" ? "已結束：部分完成" : label;
  const listed = buildTaskListReport(p).runs[0]!;
  const detail = buildStatusReport(p, f.runId).run!;
  expect(formatTaskList(p)).toContain(cli);
  expect(formatStatus(p)).toContain(`[${cli}]`);
  expect(formatRunDetail({ dir: f.runDir, state: loadRunState(f.runDir) }, Date.now(), false, p)).toContain(`[${cli}]`);
  for (const report of [listed, detail]) {
    const run = JSON.parse(JSON.stringify(report)) as Run;
    expect(run.outcome).toBe("partial");
    expect(runLabel(run)).toBe(label);
    expect(status(run)).toBe(label);
    expect(runLabel(evidenceView(run, "demo", null).summary)).toBe(label);
    expect(runOverview(run, "up")[1].text).toContain(label);
    expect(group(run)).toBe(label === "已完成" ? "done" : "attention");
    expect(isOpen(run)).toBe(label !== "已完成");
  }
  expect(loadRunState(f.runDir).outcome).toBe("partial");
}

describe("a partial Solo run that only waits for its cross-runtime review", () => {
  it.each([SOLO_REVIEW_PENDING, EXTERNAL, LEGACY])("shows 待審查, then 已完成 once the gate passes: %s", async (note) => {
    fixture(note);
    expectShown("待審查");
    const before = fs.readFileSync(path.join(f.runDir, "state.json"), "utf8");
    expect(await review()).toMatchObject({ ok: true });
    expectShown("已完成");
    expect(fs.readFileSync(path.join(f.runDir, "state.json"), "utf8")).toBe(before);
  });

  it.each(["changes_requested", "fail"])("a %s verdict is neither waiting nor done", async (verdict) => {
    fixture();
    expect(await review(verdict)).toMatchObject({ ok: true });
    expectShown("部分完成");
  });

  it("a pass is withdrawn when the branch moves or the requirements change", async () => {
    fixture();
    await review();
    const task = fs.readFileSync(path.join(f.runDir, "task.md"), "utf8");
    fs.writeFileSync(path.join(f.runDir, "task.md"), "Something else.\n");
    expectShown("部分完成");
    fs.writeFileSync(path.join(f.runDir, "task.md"), task);
    expectShown("已完成");
    f.commitOnBranch("later.txt", "later\n");
    expectShown("部分完成");
  });

  it("a new recorded head waits for its own review", async () => {
    fixture();
    await review();
    f.fix("fix.txt", "fix\n");
    expectShown("待審查");
  });

  it("a damaged ledger proves nothing", async () => {
    fixture();
    await review();
    fs.appendFileSync(f.ledger, "{torn\n");
    expectShown("部分完成");
  });
});

describe("any other partial run stays partial, even with a passing review", () => {
  it.each([
    ["no note", undefined],
    ["a verify failure next to the review note", `Verification failed after 2 rejection(s): \`test\`. ${SOLO_REVIEW_PENDING}`],
    ["a broken completion contract", "Completion contract not met after 2 reminder(s): missing ## Files."],
  ])("%s", async (_name, note) => {
    fixture();
    await review();
    f.setState((s) => { s.outcome_note = note; });
    expectShown("部分完成");
  });

  it("a failed last verify", async () => {
    fixture();
    f.setState((s) => { s.verify!.at(-1)!.passed = false; });
    expectShown("部分完成");
  });

  it("a team run", () => {
    fixture(SOLO_REVIEW_PENDING, { teamRun: true });
    expectShown("部分完成");
  });
});

it("the watch frame follows the ledger and the branch although state.json does not change", async () => {
  fixture();
  const cache: FinishedCache = new Map();
  const reviews: SoloReviewCache = new Map();
  const shown = () => {
    const frame = buildWatchFrame(f.env.project(), new Set(), { allTasks: true, cache, reviews, advice: [] });
    expect(frame.report!.run!.review_status).toBe(frame.runs![f.runId]!.run!.review_status);
    return frame.runs![f.runId]!.run!.review_status;
  };
  expect(shown()).toBe("pending");
  await review();
  expect(shown()).toBe("passed");
  // An unchanged run reuses the gate's answer instead of asking git again on every beat.
  const kept = reviews.get(f.runId);
  expect(shown()).toBe("passed");
  expect(reviews.get(f.runId)).toBe(kept);
  const task = path.join(f.runDir, "task.md");
  const text = fs.readFileSync(task, "utf8");
  fs.writeFileSync(task, "Something else entirely.\n");
  expect(shown()).toBeUndefined();
  fs.writeFileSync(task, text);
  expect(shown()).toBe("passed");
  git(f.env.repo, "branch", "-f", BRANCH, "main");
  expect(shown()).toBeUndefined();
});
