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
import { git, write } from "./helpers.js";
import { BRANCH, evidenceReply, FAIL,makeReviewFixture, type FixtureOptions, type ReviewFixture } from "./review-fixture.js";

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
    const current = JSON.parse(JSON.stringify(report)) as Run;
    // Current frames expose the delivery decision separately from the immutable run outcome.
    const state = current.delivery!.state;
    const expected = { in_review: "待審查", deliverable: "可交付", blocked: "受阻", stopped: "已停止" };
    if (label === "已完成") expect(state).toBe("deliverable");
    else if (label === "待審查") expect(state).toBe("in_review");
    else expect(["blocked", "stopped"]).toContain(state);
    const shown = expected[state as keyof typeof expected];
    expect(runLabel(current)).toBe(shown);
    expect(status(current)).toBe(shown);
    expect(runOverview(current, "up")[1].text).toContain(shown);
    expect(group(current)).toBe(label === "已完成" ? "done" : "attention");
    expect(isOpen(current)).toBe(label !== "已完成");
    // Older Web snapshots must retain all historical labels and grouping.
    const run = { ...current, delivery: undefined };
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

describe("the watcher cache follows everything the gate reads", () => {
  /** The status in the next frame of one long-lived watcher, checked against a report built without any cache. */
  function watching() {
    const cache: FinishedCache = new Map();
    const reviews: SoloReviewCache = new Map();
    return () => {
      const shown = buildWatchFrame(f.env.project(), new Set(), { allTasks: true, cache, reviews, advice: [] }).runs![f.runId]!.run!.review_status;
      expect(shown).toBe(buildStatusReport(f.env.project(), f.runId).run!.review_status);
      return shown;
    };
  }

  it("a failed resubmission withdraws the old pass in the next frame", async () => {
    fixture();
    const shown = watching();
    await review();
    expect(shown()).toBe("passed");
    const ledger = fs.readFileSync(f.ledger, "utf8");
    const failed = await submitReview({
      home: f.env.home, project: "demo", implRunId: f.runId, reviewer: "fe-member", invoker: async () => FAIL("quota"), say: () => {},
    });
    expect(failed).toMatchObject({ ok: false });
    expect(fs.readFileSync(f.ledger, "utf8")).toBe(ledger);
    expect(shown()).toBeUndefined();
    expectShown("部分完成");
  });

  it.each<[string, () => void]>([
    ["the stored reply is edited in place at the same size and mtime", () => {
      const dir = path.join(f.runDir, "reviews");
      const file = path.join(dir, fs.readdirSync(dir)[0]!);
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("pass", "sasp"));
      fs.utimesSync(file, atime, mtime);
    }],
    ["the stored reply is removed", () => fs.rmSync(path.join(f.runDir, "reviews"), { recursive: true })],
    ["a follow-up is added", () => write(path.join(f.runDir, "followups", "1.md"), "One more thing.\n")],
    ["the verify commands change", () => {
      const file = path.join(f.env.home, "projects", "demo", "project.yaml");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('run: "true"', 'run: "false"'));
    }],
  ])("withdraws a pass when %s", async (_name, change) => {
    fixture();
    const shown = watching();
    await review();
    expect(shown()).toBe("passed");
    change();
    expect(shown()).toBeUndefined();
  });
});

describe("only a run that can be reviewed now is 待審查", () => {
  it.each<[string, () => void]>([
    ["no verify record", () => f.setState((s) => { s.verify = []; })],
    ["a verify not bound to the head", () => f.setState((s) => { s.verify!.at(-1)!.head = f.base; })],
    ["a verify of another tree", () => f.setState((s) => { s.verify!.at(-1)!.diff_hash = f.treeOf(f.base); })],
    ["requirements changed after verify", () => fs.writeFileSync(path.join(f.runDir, "task.md"), "Something else.\n")],
    ["no result branch", () => f.setState((s) => { delete s.result_branch; })],
    ["a deleted branch", () => { git(f.env.repo, "branch", "-D", BRANCH); }],
    ["a moved branch", () => { f.commitOnBranch("later.txt", "later\n"); }],
    ["unknown implementation runtimes", () => f.setState((s) => { s.wakes = []; })],
  ])("%s stays 部分完成", (_name, change) => {
    fixture();
    expectShown("待審查");
    change();
    expectShown("部分完成");
  });

  it("an exhausted review budget stays 部分完成 on a new head", async () => {
    fixture();
    await review("changes_requested");
    f.fix("one.txt", "1\n");
    expectShown("待審查");
    await review("changes_requested");
    f.fix("two.txt", "2\n");
    expectShown("部分完成");
  });
});

describe("the default watch follows a pending run that is not the current one", () => {
  const NEWER = "20261217T010203456Z-newer";

  it.each([["pass", "passed"], ["changes_requested", undefined]])("until one frame after a %s verdict", async (verdict, status) => {
    fixture();
    write(path.join(f.env.project().paths.runs, NEWER, "state.json"),
      JSON.stringify({ run_id: NEWER, rounds: 1, max_rounds: 10, last_wake: {}, wakes: [], pid: process.pid }));
    const tracked = new Set<string>();
    const cache: FinishedCache = new Map();
    const reviews: SoloReviewCache = new Map();
    const shown = () => {
      const frame = buildWatchFrame(f.env.project(), tracked, { cache, reviews, advice: [] });
      expect(frame.report!.run!.run_id).toBe(NEWER);
      expect(frame.runs).toHaveProperty(NEWER);
      return frame.runs![f.runId]?.run;
    };
    expect(shown()?.review_status).toBe("pending");
    expect(shown()?.review_status).toBe("pending");
    await review(verdict);
    const last = shown();
    expect(last).toMatchObject({ run_id: f.runId, outcome: "partial" });
    expect(last!.review_status).toBe(status);
    expect(shown()).toBeUndefined();
  });
});
