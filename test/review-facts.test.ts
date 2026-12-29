import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reviewPreflight } from "../src/solo-delivery.js";
import { loadRunState } from "../src/run-store.js";
import { collectFacts } from "../src/review-facts.js";
import { collectRequirements, inputDigest } from "../src/review-input.js";
import { appendEntry, type LedgerEntry } from "../src/review-ledger.js";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { BRANCH, makeReviewFixture, type ReviewFixture, wake } from "./review-fixture.js";
import { git } from "./helpers.js";

let fx: ReviewFixture;
afterEach(() => fx?.env.cleanup());

const input = () => ({ home: fx.env.home, project: "demo", implRunId: fx.runId });

describe("collectFacts", () => {
  it("reads the run's committed head, base, branch tip, tree and last verify", () => {
    fx = makeReviewFixture();
    const c = collectFacts(input());
    expect(c.head).toBe(fx.head);
    expect(c.base).toBe(fx.base);
    expect(c.runDir).toBe(fx.runDir);
    expect(fs.realpathSync(c.projectDir)).toBe(fs.realpathSync(fx.env.repo));
    expect(c.facts.run).toEqual({
      outcome: "partial",
      id: fx.runId,
      base: fx.base,
      head: fx.head,
      branchTip: fx.head,
      headTree: fx.treeOf(fx.head),
      verify: { passed: true, diffHash: fx.treeOf(fx.head) },
      implRuntime: "claude-code",
    });
    expect(c.problem).toBeUndefined();
  });

  it("recomputes the input digest from the original requirements at head", () => {
    fx = makeReviewFixture();
    const c = collectFacts(input());
    const parts = collectRequirements(fx.runDir, fx.env.repo, fx.head).parts;
    expect(c.facts.inputDigest).toBe(inputDigest(parts));
    expect(c.requirements).toEqual(parts);
    fs.writeFileSync(path.join(fx.runDir, "task.md"), "changed\n");
    expect(collectFacts(input()).facts.inputDigest).not.toBe(c.facts.inputDigest);
  });

  it("uses the last verify record, and sets verifyHead only when it passed on head's tree", () => {
    fx = makeReviewFixture();
    expect(collectFacts(input()).verifyHead).toBe(fx.head);
    fx.setState((s) => s.verify!.push({ at: "x", passed: false, source: "done-2", diff_hash: fx.treeOf(fx.head), commands: [] }));
    const c = collectFacts(input());
    expect(c.facts.run!.verify).toEqual({ passed: false, diffHash: fx.treeOf(fx.head) });
    expect(c.verifyHead).toBeNull();
    fx.setState((s) => s.verify!.push({ at: "y", passed: true, source: "done-3", diff_hash: fx.treeOf(fx.base), commands: [] }));
    expect(collectFacts(input()).verifyHead).toBeNull();
  });

  it("reads the project's policy: verify commands and an explicit cross_runtime", () => {
    fx = makeReviewFixture({ teamRun: true, crossRuntime: true });
    expect(collectFacts(input()).policy).toEqual({ verifyRequired: true, crossRuntimeRequired: true });
    expect(collectFacts(input()).facts).toMatchObject({ verifyRequired: true, crossRuntimeRequired: true });
    fx.env.cleanup();
    fx = makeReviewFixture({ teamRun: true, verify: false });
    const c = collectFacts(input());
    expect(c.policy).toEqual({ verifyRequired: false, crossRuntimeRequired: false });
    expect(c.verifyHead).toBeNull();
  });

  it("collects the runtimes of every successful, writing wake of any agent: recorded, else the agent's configured one", () => {
    fx = makeReviewFixture({ teamRun: true, members: ["lead", "fe-member"], reviewerRuntime: "codex" });
    expect(collectFacts(input()).implRuntimes).toEqual(["claude-code"]);
    fx.setState((s) => {
      s.wakes = [
        wake("lead", { runtime: "claude-code" }),
        wake("lead", { runtime: "codex", fallback_from: "claude-code" }),
        wake("fe-member"), // no runtime recorded: fe-member's configured runtime (codex)
        wake("fe-member--2", { runtime: "cursor" }),
        wake("lead", { runtime: "gemini" as never, ok: false }), // failed: not counted
        wake("qa-member", { runtime: "other" as never, read_only: true }), // read-only: not counted
      ];
    });
    const c = collectFacts(input());
    expect(c.implRuntimes).toEqual(["claude-code", "codex", "cursor"]);
    expect(c.implRuntime).toBe("claude-code,codex,cursor");
    expect(c.facts.run!.implRuntime).toBe("claude-code,codex,cursor");
  });

  it.each([true, false])("counts unchanged writable wakes but excludes true read-only wakes (read_only=%s)", read_only => {
    fx = makeReviewFixture({ wakes: [wake("lead", { runtime: "claude-code" }), wake("lead", { runtime: "codex", read_only })] });
    expect(collectFacts(input()).implRuntimes).toEqual(read_only ? ["claude-code"] : ["claude-code", "codex"]);
  });

  it("prefers what a wake really ran on over the runtime its agent is configured with now", () => {
    fx = makeReviewFixture({ teamRun: true });
    const row = buildWakeMetricRow({ runId: fx.runId, round: 1, agentId: "lead", reason: "init", attempt: 0, ok: true, runtime: "codex" });
    fs.writeFileSync(path.join(fx.runDir, WAKE_METRICS_FILE), `${JSON.stringify(row)}\n`);
    expect(collectFacts(input()).implRuntimes).toEqual(["codex"]);
  });

  it("accepts only corroborated read-only Solo execution for a completed unchanged checkout", () => {
    fx = makeReviewFixture({ wakes: [wake("lead", { read_only: true, runtime: "codex" })] });
    fx.setState(s => { s.outcome = "completed"; s.result_branch!.head = fx.base; s.result_branch!.files = 0; });
    const observed = () => collectFacts(input()).implRuntimes;
    expect(observed()).toEqual([]);
    const row = buildWakeMetricRow({ runId: fx.runId, round: 1, agentId: "lead", reason: "init", attempt: 0, ok: true, runtime: "codex" });
    const receipt = (r: unknown) => fs.writeFileSync(path.join(fx.runDir, WAKE_METRICS_FILE), JSON.stringify(r) + "\n");
    receipt({ ...row, runtime: "claude-code" });
    expect(observed()).toEqual([]);
    receipt({ ...row, agentId: "other" });
    expect(observed()).toEqual([]);
    receipt({ ...row, outcome: "failed" });
    expect(observed()).toEqual([]);
    receipt(row);
    expect(observed()).toEqual(["codex"]);
    fs.appendFileSync(path.join(fx.runDir, WAKE_METRICS_FILE), JSON.stringify(row) + "\n");
    expect(observed()).toEqual([]);
    receipt(row);
    fx.setState(s => { s.result_branch!.files = 1; });
    expect(observed()).toEqual([]);
    fx.setState(s => { s.result_branch!.files = 0; s.outcome = "partial"; });
    expect(observed()).toEqual([]);
  });

  it("has no implementer runtime when the run recorded no successful writing wake", () => {
    fx = makeReviewFixture({ teamRun: true, wakes: [] });
    const c = collectFacts(input());
    expect(c.implRuntimes).toEqual([]);
    expect(c.implRuntime).toBeUndefined();
    expect(c.facts.run!.implRuntime).toBeUndefined();
  });

  it("lists the run's agents: its lead and every agent that woke, by role", () => {
    fx = makeReviewFixture({ teamRun: true, wakes: [wake("lead"), wake("fe-member--2"), wake("qa-member", { read_only: true, ok: false })] });
    expect(collectFacts(input()).implAgents).toEqual(["fe-member", "lead", "qa-member"]);
  });

  it("allows resume with a separate same-runtime reviewer while rejecting the implementation role", () => {
    fx = makeReviewFixture({ reviewerRuntime: "claude-code" });
    const project = fx.env.project();
    project.pipeline = { enabled: true, reviewer: "fe-member", maxReviewRounds: 2 };
    const check = () => reviewPreflight(project, fx.runDir, loadRunState(fx.runDir), undefined, () => {});
    expect(check).not.toThrow();
    project.pipeline.reviewer = "lead";
    expect(check).toThrow(/reviewer is an implementer/);
  });

  it("reports legacy budget and reviewer conflicts together before waking", () => {
    fx = makeReviewFixture({ crossRuntime: true, wakes: [wake("lead", { runtime: "claude-code" }), wake("lead", { round: 2, runtime: "codex" })] });
    const project = fx.env.project();
    project.pipeline = { enabled: true, reviewer: "fe-member", maxReviewRounds: 2 };
    for (const n of [1, 2]) appendEntry(fx.ledger, {
      v: 1, impl_run_id: fx.runId, review_id: "r" + n, base: fx.base, head: fx.head, input_digest: "d",
      verify_head: fx.head, impl_runtime: "claude-code", reviewer_runtime: "codex", reviewer_model: null,
      verdict: "changes_requested", attempt_no: n, at: "t",
    });
    expect(() => reviewPreflight(project, fx.runDir, loadRunState(fx.runDir), "new request", () => {}))
      .toThrow(/Legacy run.*remaining=0.*budget exhausted.*no independent reviewer runtime.*human review/);
  });

  it("reads the ledger, corrupt lines included", () => {
    fx = makeReviewFixture();
    const e: LedgerEntry = { v: 1, impl_run_id: fx.runId, review_id: "r1", base: fx.base, head: fx.head, input_digest: "d", verify_head: fx.head, impl_runtime: "claude-code", reviewer_runtime: "codex", reviewer_model: null, verdict: "pass", attempt_no: 1, at: "t" };
    appendEntry(fx.ledger, e);
    expect(collectFacts(input()).facts.ledger).toEqual({ entries: [e], corrupt: false });
    fs.appendFileSync(fx.ledger, "{not json\n");
    expect(collectFacts(input()).facts.ledger.corrupt).toBe(true);
  });

  it("has no run when the run does not exist, and no head when it has no result branch", () => {
    fx = makeReviewFixture();
    expect(collectFacts({ ...input(), implRunId: "nope" }).facts.run).toBeUndefined();
    expect(collectFacts({ ...input(), implRunId: "../x" }).facts.run).toBeUndefined();
    fx.setState((s) => delete s.result_branch);
    const c = collectFacts(input());
    expect(c.facts.run).toMatchObject({ id: fx.runId });
    expect(c.head).toBeUndefined();
    expect(c.facts.run!.head).toBeUndefined();
  });

  it("reports the branch tip when the branch moved, and no tip when it is gone", () => {
    fx = makeReviewFixture();
    const moved = fx.commitOnBranch("x.txt", "x\n");
    expect(collectFacts(input()).facts.run!.branchTip).toBe(moved);
    git(fx.env.repo, "branch", "-D", BRANCH);
    expect(collectFacts(input()).facts.run!.branchTip).toBeUndefined();
  });

  it("reports a problem instead of throwing when the requirements are too large or the repo is not git", () => {
    fx = makeReviewFixture();
    fs.writeFileSync(path.join(fx.runDir, "task.md"), "x".repeat(300 * 1024));
    const c = collectFacts(input());
    expect(c.problem?.reason).toBe("requirements-too-large");
    expect(c.facts.inputDigest).toBeUndefined();
    fs.rmSync(path.join(fx.env.repo, ".git"), { recursive: true, force: true });
    expect(collectFacts(input()).problem?.reason).toBe("not-git");
  });

  it("changes nothing: state.json, task.md and the ledger stay byte for byte", () => {
    fx = makeReviewFixture();
    const files = [path.join(fx.runDir, "state.json"), path.join(fx.runDir, "task.md")];
    const before = files.map((f) => fs.readFileSync(f));
    collectFacts(input());
    expect(files.map((f) => fs.readFileSync(f))).toEqual(before);
    expect(fs.existsSync(fx.ledger)).toBe(false);
  });
});
