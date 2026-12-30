import childProcess, { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Delivery, type DeliveryFacts, deriveDelivery } from "../src/delivery-status.js";
import { SOLO_REVIEW_PENDING } from "../src/review-gate.js";
import { digestOf } from "../src/review-evidence.js";
import * as archive from "../src/solo-evidence-replay.js";
import { submitReview } from "../src/review-submit.js";
import { buildStatusReport, buildTaskListReport } from "../src/status.js";
import { buildWatchFrame } from "../src/status-watch.js";
import { git, write } from "./helpers.js";
import { BRANCH, evidenceReply, type FixtureOptions, makeReviewFixture, reply, type ReviewFixture, wake } from "./review-fixture.js";

type Case = { name: string; facts: DeliveryFacts; expected: Pick<Delivery, "state" | "reason" | "evidence"> };
const dir = path.join(import.meta.dirname, "fixtures/delivery");
const cases = fs.readdirSync(dir).sort().map((f) => ({ file: f, ...(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as Case) }));

describe("deriveDelivery: the shared fixtures", () => {
  it.each(cases)("$name", ({ file, name, facts, expected }) => {
    expect(file).toBe(`${name}.json`);
    const before = JSON.stringify(facts);
    const got = deriveDelivery(facts);
    expect({ state: got.state, reason: got.reason, evidence: got.evidence }).toEqual(expected);
    expect(got.detail).not.toBe("");
    // A run that is going on needs nothing from the user; every other state says what to do.
    if (got.state !== "running") expect(got.next.length).toBeGreaterThan(0);
    for (const n of got.next) if (n.command) expect(n.command.slice(-2)).toEqual(["-p", "demo"]);
    expect(JSON.stringify(facts)).toBe(before);
  });

  it("covers every state and stays free of paths and secrets", () => {
    expect(new Set(cases.map((c) => c.expected.state))).toEqual(new Set(["running", "waiting", "blocked", "in_review", "deliverable", "stopped"]));
    for (const c of cases) expect(JSON.stringify(c)).not.toMatch(/\/Users\/|\/home\/|token|secret|@/i);
  });

  it("calls nothing deliverable when any one piece of evidence is taken away", () => {
    const ready = () => structuredClone(cases.find((c) => c.name === "deliverable-reviewed")!.facts);
    expect(deriveDelivery(ready()).state).toBe("deliverable");
    const without: ((f: DeliveryFacts) => void)[] = [
      (f) => { delete f.gate; },
      (f) => { delete f.gate!.run; },
      (f) => { delete f.gate!.run!.head; },
      (f) => { delete f.gate!.run!.base; },
      (f) => { delete f.gate!.run!.branchTip; },
      (f) => { delete f.gate!.run!.headTree; },
      (f) => { delete f.gate!.run!.verify; },
      (f) => { delete f.gate!.run!.verify!.diffHash; },
      (f) => { delete f.gate!.run!.implRuntime; f.gate!.ledger = { corrupt: false, entries: f.gate!.ledger.entries.map((e) => ({ ...e, impl_runtime: "" })) }; },
      (f) => { delete f.gate!.inputDigest; },
      (f) => { f.gate!.ledger = { entries: [], corrupt: false }; },
      (f) => { f.gate!.ledger = { ...f.gate!.ledger, corrupt: true }; },
      (f) => { f.run.outcome_verified = false; },
      (f) => { delete f.run.outcome; },
      (f) => { delete f.run.end_reason; },
    ];
    for (const drop of without) {
      const f = ready();
      drop(f);
      expect(deriveDelivery(f).state, drop.toString()).not.toBe("deliverable");
    }
  });
});

let f: ReviewFixture;
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  f?.env.cleanup();
});

const EXTERNAL_RUN = { teamRun: true, crossRuntime: true, members: ["lead", "fe-member"] } satisfies FixtureOptions;
function completed(o: FixtureOptions = {}) {
  f = makeReviewFixture(o);
  const commands = f.env.project().verify!.commands;
  f.setState((s) => {
    s.outcome = "completed";
    if (!o.teamRun) return;
    const v = s.verify!.at(-1)!;
    v.commands_digest = digestOf(commands);
    v.commands = commands.map(c => ({
      name: c.name, command_digest: digestOf(c), exit: 0, timed_out: false, ms: 1, log: "verify/1-test.log",
    }));
  });
}
function completedWithMarker() {
  completed();
  f.setState((s) => {
    s.schema_version = 6;
    s.workflow = { name: "feature", accepted: [] };
    s.verify_done = {
      epoch: 1, nonce: "00000000-0000-4000-8000-000000000001", initial: f.base,
      digest: "a".repeat(64), phase: "accepted", verifyBase: 0, snapshotId: "b".repeat(64),
    };
  });
}
/** The delivery every surface of the core reports, after checking that they agree. */
function shown(): Delivery {
  const p = f.env.project();
  const detail = buildStatusReport(p, f.runId).run!.delivery!;
  expect(buildTaskListReport(p).runs.find((r) => r.run_id === f.runId)!.delivery).toEqual(detail);
  expect(buildWatchFrame(p, new Set(), { allTasks: true, advice: [] }).runs![f.runId]!.run!.delivery).toEqual(detail);
  expect(JSON.parse(JSON.stringify(detail))).toEqual(detail);
  return detail;
}
function watchDelivery() {
  const opts = { allTasks: true, cache: new Map(), reviews: new Map(), advice: [] };
  return () => buildWatchFrame(f.env.project(), new Set(), opts).runs![f.runId]!.run!.delivery;
}
const review = (verdict: string) => submitReview({
  home: f.env.home, project: "demo", implRunId: f.runId, reviewer: "fe-member",
  invoker: async (i) => (/^Review target JSON/m.test(i.userPrompt) ? evidenceReply(i.userPrompt, verdict) : reply(`REVIEW_VERDICT: ${verdict}`)), say: () => {},
});

describe("the collector on a real repo", () => {
  it("blocks an accepted marker without its archived proof", () => {
    completedWithMarker();
    expect(shown()).toMatchObject({ state: "blocked", reason: "evidence_unreadable" });
  });

  it.each<[string, "PASS" | "FAIL", boolean, string]>([
    ["FAIL", "PASS", true, "blocked"],
    ["BLOCKED", "PASS", true, "blocked"],
    ["PASS", "FAIL", true, "blocked"],
    ["PASS", "PASS", false, "blocked"],
    ["PASS", "PASS", true, "deliverable"],
  ])("checks replay %s, mandatory %s and matching head %s", (status, mandatory, matches, expected) => {
    completedWithMarker();
    const proof = {
      historical: true, facts: {}, blockers: [], status, sourceSha: matches ? f.head : f.base,
      matrix: {
        mandatory, rows: [], blockers: [], taskOutcome: "completed",
        review: { required: false, completed: false, approved: false, verdict: null },
        delivery: { observed: false, eligible: false, repo: null, ref: null, sha: null },
      },
    } satisfies ReturnType<typeof archive.replay>;
    const replay = vi.spyOn(archive, "replay").mockReturnValue(proof);
    expect(shown().state).toBe(expected);
    expect(replay).toHaveBeenCalled();
    if (expected === "deliverable") {
      const ledger = path.join(f.runDir, "review-ledger.jsonl");
      replay.mockReturnValue({ historical: true, facts: {}, blockers: ["unexpected ledger"], status: "BLOCKED" });
      write(ledger, "{torn\n");
      expect(shown().state).toBe("blocked");
      replay.mockReturnValue(proof);
      fs.rmSync(ledger);
      expect(shown().state).toBe("deliverable");
    }
  });

  it("a Solo run waits for its review, then is deliverable, then not when the branch moves", async () => {
    f = makeReviewFixture({ crossRuntime: true });
    f.setState((s) => { s.outcome_note = SOLO_REVIEW_PENDING; });
    expect(shown()).toMatchObject({ state: "in_review", reason: "review_pending", evidence: { verification: "passed", review: "missing", gate: "rejected", head: f.head }, details: { gateReason: "no-entry", files: 1, checks: [{ name: "test", passed: true, result: "exit 0" }] } });
    expect(await review("pass")).toMatchObject({ ok: true });
    expect(shown()).toMatchObject({ state: "deliverable", reason: "ready", evidence: { verification: "passed", review: "passed", gate: "passed" } });
    f.commitOnBranch("later.txt", "later\n");
    expect(shown()).toMatchObject({ state: "blocked", reason: "head_moved", evidence: { gate: "rejected" } });
  });

  it("a rejected Solo review is blocked, and a new head waits again", async () => {
    f = makeReviewFixture({ crossRuntime: true });
    f.setState((s) => { s.outcome_note = SOLO_REVIEW_PENDING; });
    await review("changes_requested");
    expect(shown()).toMatchObject({ state: "blocked", reason: "review_changes_requested" });
    f.fix("one.txt", "1\n");
    expect(shown()).toMatchObject({ state: "in_review", reason: "review_pending", evidence: { review: "stale" } });
    await review("changes_requested");
    f.fix("two.txt", "2\n");
    expect(shown()).toMatchObject({ state: "blocked", reason: "review_exhausted", evidence: { review: "exhausted" } });
  });

  it("a completed run whose project asks for no independent review needs only its verify", () => {
    completed();
    expect(shown()).toMatchObject({ state: "deliverable", evidence: { verification: "passed", review: "not_required", gate: "not_required" } });
    f.setState((s) => { s.verify!.at(-1)!.passed = false; });
    expect(shown()).toMatchObject({ state: "blocked", reason: "verification_failed" });
    f.setState((s) => { s.verify = []; });
    expect(shown()).toMatchObject({ state: "blocked", reason: "verification_missing" });
  });

  it("does not accept a Solo verification missing its command binding", () => {
    completed();
    f.setState(s => { delete s.verify!.at(-1)!.commands_digest; });
    expect(shown().state).toBe("blocked");
  });

  it("invalidates a Solo verification when the task changes without review", () => {
    completed();
    expect(shown().state).toBe("deliverable");
    write(path.join(f.runDir, "task.md"), "New requirements");
    expect(shown()).toMatchObject({ state: "blocked", reason: "verification_stale" });
  });

  it.each(["Solo", "Team", "reviewed Team"])("invalidates changed commands for %s", async mode => {
    completed(mode === "reviewed Team" ? EXTERNAL_RUN : { teamRun: mode === "Team" });
    if (mode === "reviewed Team") expect(await review("pass")).toMatchObject({ ok: true });
    expect(shown().state).toBe("deliverable");
    const frame = watchDelivery();
    expect(frame()?.state).toBe("deliverable");
    const file = path.join(f.env.config, "projects/demo/project.yaml");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('run: "true"', 'run: "false"'));
    expect(frame()?.reason).toBe("verification_stale");
    expect(shown()).toEqual(frame());
    expect(shown()).toMatchObject({ state: "blocked", reason: "verification_stale" });
  });

  it("binds Solo followups on warm watch frames", () => {
    completed();
    const frame = watchDelivery();
    expect(frame()?.state).toBe("deliverable");
    write(path.join(f.runDir, "followups", "2.md"), "New scope");
    expect(frame()?.reason).toBe("verification_stale");
    expect(frame()).toEqual(shown());
  });

  it.each([false, true])("requires bound, successful Team results with ledger=%s", async external => {
    completed(external ? EXTERNAL_RUN : { teamRun: true });
    if (external) expect(await review("pass")).toMatchObject({ ok: true });
    expect(shown().state).toBe("deliverable");
    f.setState(s => { delete s.verify![0]!.commands_digest; });
    expect(shown().reason).toBe("verification_unknown");
    const commands = f.env.project().verify!.commands;
    f.setState(s => {
      const v = s.verify![0]!;
      v.commands_digest = digestOf(commands);
      delete v.commands[0]!.command_digest;
    });
    expect(shown().reason).toBe("verification_unknown");
    const result = { name: "test", command_digest: digestOf(commands[0]), exit: 0, timed_out: false, ms: 1, log: "verify/1-test.log" };
    for (const rows of [[], [result, result], [{ ...result, name: "other" }], [{ ...result, exit: 1 }], [{ ...result, command_digest: digestOf("old") }]]) {
      f.setState(s => { s.verify![0]!.commands = rows; });
      expect(shown().reason).toBe("verification_stale");
    }
  });

  it("rejects reordered Team results even with the current command set digest", () => {
    completed({ teamRun: true });
    const file = path.join(f.env.config, "projects/demo/project.yaml");
    write(file, fs.readFileSync(file, "utf8").replace("  commands:", '  commands:\n    - { name: build, run: "true" }'));
    const commands = f.env.project().verify!.commands;
    expect(commands.map(c => c.name)).toEqual(["build", "test"]);
    f.setState(s => {
      const v = s.verify![0]!;
      v.commands_digest = digestOf(commands);
      v.commands.unshift({ ...v.commands[0]!, name: "build", command_digest: digestOf(commands[0]) });
    });
    expect(shown().state).toBe("deliverable");
    f.setState(s => { s.verify![0]!.commands.reverse(); });
    expect(shown().reason).toBe("verification_stale");
  });

  it("a team run counts a pass its own reviewer gave on the reviewed head, not one that is missing", () => {
    completed({ ...EXTERNAL_RUN, wakes: [wake("lead", { runtime: "claude-code" })] });
    expect(shown()).toMatchObject({ state: "in_review", reason: "review_pending" });
    f.setState((s) => { s.reviews = [{ reviewer: "fe-member", verdict: "pass", at: "2026-12-16T01:09:00.000Z" }] as never; });
    expect(shown()).toMatchObject({ state: "deliverable", evidence: { review: "passed", gate: "not_required" } });
  });

  it("a person's flag wins over a green verify", () => {
    completed();
    f.setState((s) => { s.needs_human_review = true; s.review = "skipped"; });
    expect(shown()).toMatchObject({ state: "blocked", reason: "needs_human_review" });
  });

  it("a deleted branch, a torn ledger and a project that is not a repo are unknown, never deliverable", () => {
    completed();
    write(f.ledger, "{torn\n");
    expect(shown()).toMatchObject({ state: "blocked", reason: "evidence_unreadable", evidence: { review: "unknown", gate: "unknown" } });
    fs.rmSync(f.ledger);
    fs.mkdirSync(f.ledger); // reading it throws EISDIR
    expect(shown()).toMatchObject({ state: "blocked", reason: "evidence_unreadable" });
    fs.rmdirSync(f.ledger);
    git(f.env.repo, "branch", "-D", BRANCH);
    expect(shown()).toMatchObject({ state: "stopped", reason: "branch_missing", evidence: { verification: "unknown", gate: "unknown" } });
    fs.renameSync(path.join(f.env.repo, ".git"), path.join(f.env.repo, "gone"));
    expect(shown()).toMatchObject({ state: "blocked", reason: "evidence_unreadable" });
  });

  it("reads a run from before outcomes, results and verify existed", () => {
    f = makeReviewFixture();
    const old = path.join(f.env.project().paths.runs, "20260101-000000");
    write(path.join(old, "state.json"), JSON.stringify({ run_id: "20260101-000000", rounds: 1, max_rounds: 10, last_wake: {}, wakes: [], end_reason: "done" }));
    const run = buildStatusReport(f.env.project(), "20260101-000000").run!;
    expect(run).toMatchObject({ state: "ended", outcome: "partial", outcome_verified: false });
    expect(run.delivery).toMatchObject({ state: "stopped", reason: "outcome_unverified", evidence: { verification: "unknown", review: "unknown", gate: "unknown" } });
  });

  it("only adds `delivery`: every other byte of the report stays", () => {
    completed();
    const { delivery, ...rest } = buildStatusReport(f.env.project(), f.runId).run!;
    expect(delivery).toBeDefined();
    expect(Object.keys(rest)).not.toContain("delivery");
    expect(Object.keys(buildStatusReport(f.env.project(), f.runId).run!).at(-1)).toBe("delivery");
  });
});

describe("cost", () => {
  /** Every child process `fn` starts, as `file arg0`. */
  function spawned(fn: () => void): string[] {
    const seen: string[] = [];
    const real = childProcess.execFileSync;
    vi.spyOn(childProcess, "execFileSync").mockImplementation(((file: string, args: string[], o: object) => {
      seen.push(`${file} ${args.find((a) => /^[a-z]/.test(a))}`);
      return real(file, args, o);
    }) as never);
    for (const name of ["spawn", "execFile", "exec", "fork", "spawnSync", "execSync"] as const)
      vi.spyOn(childProcess, name).mockImplementation(((file: string) => { seen.push(`${name} ${file}`); return {} as ChildProcess; }) as never);
    syncBuiltinESMExports();
    try {
      fn();
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    return seen;
  }
  const copies = (n: number, change: (s: Record<string, unknown>) => void = () => {}) => {
    for (let i = 0; i < n; i++) {
      const state = JSON.parse(fs.readFileSync(path.join(f.runDir, "state.json"), "utf8"));
      const id = `20260101T0000${String(i).padStart(2, "0")}000Z-copy`;
      change(state);
      write(path.join(f.env.project().paths.runs, id, "state.json"), JSON.stringify({ ...state, run_id: id }));
    }
  };

  it.each(["branch", "ledger", "requirements"])("refreshes cached history and current on %s changes without mutating earlier frames", async change => {
    completed(EXTERNAL_RUN);
    expect(await review("pass")).toMatchObject({ ok: true });
    const p = f.env.project();
    const opts = { allTasks: true, cache: new Map(), reviews: new Map(), advice: [] };
    const frame = () => buildWatchFrame(p, new Set(), opts);
    const first = frame();
    const original = JSON.stringify(first);
    const previous = first.runs![f.runId]!.run!;
    expect(previous.delivery?.state).toBe("deliverable");
    const state = path.join(f.runDir, "state.json");
    const bytes = fs.readFileSync(state);
    if (change === "branch") f.commitOnBranch("later.txt", "later\n");
    if (change === "ledger") write(f.ledger, "{torn\n");
    if (change === "requirements") write(path.join(f.runDir, "task.md"), "Changed requirements\n");
    const second = frame();
    const fresh = buildStatusReport(p, f.runId).run!;
    expect(fs.readFileSync(state)).toEqual(bytes);
    expect(fresh.review_status).toBe(previous.review_status);
    expect(fresh.delivery?.state).toBe("blocked");
    expect(second.runs![f.runId]!.run).toEqual({ ...previous, delivery: fresh.delivery });
    expect(second.report?.run?.delivery).toEqual(fresh.delivery);
    expect(JSON.stringify(first)).toBe(original);
  });

  it("rechecks a changed verification between listing and building detail", () => {
    completed();
    const p = f.env.project();
    const snapshots: NonNullable<Parameters<typeof buildTaskListReport>[2]> = new Map();
    buildTaskListReport(p, undefined, snapshots);
    const listed = snapshots.get(f.runId)!;
    expect(listed.summary.delivery?.state).toBe("deliverable");
    f.setState(s => { s.verify!.at(-1)!.passed = false; });
    const detail = buildStatusReport(p, f.runId, Date.now(), [], listed);
    expect(detail.run?.delivery?.reason).toBe("verification_failed");
    expect(listed.summary.delivery?.state).toBe("deliverable");
  });

  it("shares the list delivery scan on cold and warm watch frames", () => {
    completed();
    copies(20);
    const p = f.env.project();
    const opts = { allTasks: true, cache: new Map(), reviews: new Map(), advice: [] };
    const scan = () => spawned(() => {
      const frame = buildWatchFrame(p, new Set(), opts);
      expect(Object.keys(frame.runs!)).toHaveLength(21);
      expect(frame.report?.run?.delivery?.state).toBe("deliverable");
    });
    // Only the original has task.md. Check its committed instructions once, never per detail.
    const refs = ["git for-each-ref", "git for-each-ref"];
    expect(scan()).toEqual([...refs, "git rev-parse", "git ls-tree", "git rev-parse", "git ls-tree"]);
    expect(scan()).toEqual(refs);
  });

  it.each([true, false])("batches branch reads and starts no runtime (Team=%s)", teamRun => {
    completed({ teamRun });
    copies(20);
    const scan = () => spawned(() => expect(buildTaskListReport(f.env.project()).runs).toHaveLength(21));
    const instructions = teamRun ? [] : ["git rev-parse", "git ls-tree", "git rev-parse", "git ls-tree"];
    expect(scan()).toEqual(["git for-each-ref", ...instructions]);
    expect(scan()).toEqual(["git for-each-ref"]);
  });

  it("asks git nothing for runs that are not finished", () => {
    completed();
    fs.rmSync(f.runDir, { recursive: true });
    fs.mkdirSync(f.runDir);
    write(path.join(f.runDir, "state.json"), JSON.stringify({ run_id: f.runId, rounds: 1, max_rounds: 9, last_wake: {}, wakes: [], pid: process.pid }));
    copies(3, (s) => { s.end_reason = "agent_failed"; s.outcome = "failed"; });
    expect(spawned(() => buildTaskListReport(f.env.project()))).toEqual([]);
  });

  it("checks a reviewed run in full once, then only when an input changed", async () => {
    completed(EXTERNAL_RUN);
    expect(await review("pass")).toMatchObject({ ok: true });
    const list = () => buildTaskListReport(f.env.project()).runs[0]!.delivery!.state;
    const first = spawned(() => expect(list()).toBe("deliverable"));
    const second = spawned(() => expect(list()).toBe("deliverable"));
    // Ref stamp + HEAD, branch and tree + two checks each for AGENTS.md and CLAUDE.md.
    expect(first).toHaveLength(8);
    expect(first.every(command => command.startsWith("git "))).toBe(true);
    // The project stamp already includes the branch tips, so a hit needs no second scan.
    expect(second).toEqual(["git for-each-ref"]);
    fs.writeFileSync(path.join(f.runDir, "task.md"), "Something else.\n");
    expect(list()).toBe("blocked");
  });
});

it("blocks delivery even with passing evidence when semantic selection failed", () => {
  const facts = structuredClone(cases.find(c => c.name === "deliverable-reviewed")!.facts);
  facts.run.skill_issue = "未載入 Skill（選取失敗，select / sandbox refused）";
  expect(deriveDelivery(facts)).toMatchObject({
    state: "blocked", reason: "skill_unavailable", detail: facts.run.skill_issue,
  });
});

it("distinguishes paused Skill selection from a completed review attempt", () => {
  const facts = structuredClone(cases.find(c => c.name === "deliverable-reviewed")!.facts);
  Object.assign(facts.run, { skill_issue: "missing", review: "skipped", end_reason: "done" });
  expect(deriveDelivery(facts).next[0]?.text).toContain("追加任務");
  facts.run.end_reason = "paused";
  expect(deriveDelivery(facts).next[0]?.text).toContain("續跑");
  Object.assign(facts.run, { end_reason: "done", review: "exhausted" });
  expect(deriveDelivery(facts).reason).toBe("review_exhausted");
});
