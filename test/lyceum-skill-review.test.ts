import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildStatusReport } from "../src/status.js";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { digestOf } from "../src/review-evidence.js";
import { collectFacts } from "../src/review-facts.js";
import { reviewPreflight } from "../src/review-preflight.js";
import { cleanEnv, doctor, parseOne, RUN_ID, scenario, type Scenario, script, states, wake } from "./fixtures/lyceum-skill/status/scenarios.js";

const here = path.dirname(fileURLToPath(import.meta.url));
let s: Scenario | undefined;
const make = (...a: Parameters<typeof scenario>) => (s = scenario(...a));
afterEach(() => {
  s?.fx.env.cleanup();
  s = undefined;
});
const HEAD = "a".repeat(40);
const passed = { ok: true, entry: { impl_run_id: RUN_ID, review_id: "rev-1", verdict: "pass", head: HEAD, verify_head: HEAD, reviewer_runtime: "codex" } };
const submitted = { stdout: "verdict: pass\nreview_id: rev-1\nruntime: codex (m)\n", stderr: `Reviewing ${HEAD} of run ${RUN_ID} with fe-member (review rev-1)\n`, afterSubmit: { gate: { stdout: passed } } };
const submit = (t: Scenario, more: string[] = ["--authorized"], reviewer = "fe-member", env = {}) =>
  t.run("review.mjs", ["submit", "--run", RUN_ID, "--reviewer", reviewer, "--project", "demo", ...more], env);
const submits = (t: Scenario) => t.calls().filter((c) => c.includes("submit") && !c.includes("--help"));

describe("review candidates (C-AC5)", () => {
  it("directs a busy pipeline to same-run recovery and never submits directly", () => {
    const t = make(states.completed);
    t.editRun(run => Object.assign(run, { review: "skipped", review_retryable: true, review_failure: "busy", review_recovery: "retry", needs_human_review: true }));
    const d = t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data;
    expect(d).toMatchObject({ submittable: false, blockers: [{ reason: "pipeline_unfinished" }] });
    expect(d.blockers[0].next.join(" ")).toContain("resume --run " + RUN_ID + " --confirm-recover");
    expect(t.run("status.mjs", ["show", "--run", RUN_ID]).out.data.delivery.reason).toBe("review_busy");
    expect(submit(t).out.error?.reason).toBe("pipeline_unfinished");
    expect(submits(t)).toEqual([]);
  });

  it("reads both doctor reports in parallel without submitting", () => {
    const t = make();
    const r = t.run("review.mjs", ["candidates", "--run", RUN_ID], { PAIR: "1" });
    expect(r.out.data?.submittable).toBe(true);
    expect(submits(t)).toEqual([]);
  });

  it("finds an independent reviewer on another runtime and starts nothing", () => {
    const t = make();
    const r = t.run("review.mjs", ["candidates", "--run", RUN_ID]);
    expect(r).toMatchObject({ code: 0, out: { ok: true, op: "review.candidates", run_id: RUN_ID } });
    expect(r.out.data).toMatchObject({ implementer_runtimes: ["claude-code"], submittable: true, available: [{ agent: "fe-member", runtime: "codex", cross_runtime: true }] });
    expect(r.out.data.excluded).toEqual([expect.objectContaining({ agent: "lead", why: "worked_on_run" })]);
    expect(submits(t)).toEqual([]);
  });

  it("offers a separate Solo reviewer on the same runtime unless explicitly prohibited", () => {
    const t = make(states.completed, { reviewerRuntime: "claude-code" });
    const d = t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data;
    expect(d.available).toEqual([{ agent: "fe-member", runtime: "claude-code", cross_runtime: false }]);
    expect(d.submittable).toBe(true);
  });

  it("no reviewer: lists why, as blockers", () => {
    const t = make(undefined, { reviewerRuntime: "claude-code", crossRuntime: true });
    const d = t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data;
    expect(d.available).toEqual([]);
    expect(d.submittable).toBe(false);
    expect(d.excluded).toEqual(expect.arrayContaining([expect.objectContaining({ agent: "fe-member", why: "same_runtime" })]));
    expect(d.blockers[0]).toMatchObject({ reason: "no_independent_reviewer" });
  });

  it("an instance of a role counts as the role, and a runtime that is not installed is not available", () => {
    const t = make((st) => { st.wakes.push(wake("fe-member--2", { runtime: "codex" })); });
    expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data.excluded).toEqual(expect.arrayContaining([expect.objectContaining({ agent: "fe-member", why: "worked_on_run" })]));
    t.setState((st) => { st.wakes.pop(); });
    t.override({ doctor: { stdout: doctor({ missing: "codex" }), code: 1 } });
    expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data.excluded).toEqual(expect.arrayContaining([expect.objectContaining({ agent: "fe-member", why: "runtime_missing" })]));
  });
});

describe("review submit (C-L2)", () => {
  it("without --authorized: consent_required, naming what would run, and nothing is submitted", () => {
    const t = make();
    t.override({ submit: submitted });
    const r = submit(t, []);
    expect(r).toMatchObject({ code: 1, out: { ok: false, error: { code: "consent_required" } } });
    expect(r.out.error!.message).toMatch(/fe-member.*codex/s);
    expect(submits(t)).toEqual([]);
  });

  it("authorized: submits once to the same run, then returns the gate's answer", () => {
    const t = make();
    t.override({ submit: submitted });
    const r = submit(t);
    expect(r).toMatchObject({ code: 0, out: { ok: true, op: "review.submit", run_id: RUN_ID, data: { submitted: true, review: { verdict: "pass", review_id: "rev-1" }, gate: { passed: true, head: HEAD } } } });
    expect(submits(t)).toEqual([["--home", t.fx.env.home, "review", "submit", RUN_ID, "--reviewer", "fe-member", "-p", "demo"]]);
    expect(t.calls().at(-1)).toEqual(expect.arrayContaining(["review", "gate", RUN_ID, "--json"]));
  });

  it("a recorded verdict is not a pass when the gate rejects it", () => {
    const t = make();
    t.override({ submit: { ...submitted, stdout: "verdict: changes_requested\nreview_id: rev-1\nruntime: codex\n", afterSubmit: { gate: { stdout: { ok: false, reason: "verdict-changes_requested", detail: "d" }, code: 1 } } } });
    expect(submit(t).out).toMatchObject({ ok: true, data: { review: { verdict: "changes_requested" }, gate: { passed: false, reason: "verdict-changes_requested" } } });
  });

  it.each(["pass", "exhausted", "fail", "skipped"] as const)("refuses when the pipeline already ended its review as %s", (review) => {
    const t = make((st) => { states.completed(st); st.review = review; });
    t.override({ submit: submitted });
    expect(submit(t).out.error).toMatchObject({ code: "review_unavailable", reason: "pipeline_reviewed" });
    expect(submits(t)).toEqual([]);
  });

  it("refuses when the gate already passes, when the head was rejected and when the budget is used up", async () => {
    const t = make();
    await t.review();
    t.override({ submit: submitted });
    expect(submit(t).out.error).toMatchObject({ code: "review_unavailable", reason: "already_passed" });
    for (const [gate, reason] of [["verdict-changes_requested", "head_rejected"], ["retry-limit", "budget_exhausted"], ["not-committed", "not-committed"]]) {
      t.override({ gate: { stdout: { ok: false, reason: gate, detail: "d" }, code: 1 } });
      expect(submit(t).out.error).toMatchObject({ code: "review_unavailable", reason });
    }
    expect(submits(t)).toEqual([]);
  });

  it("refuses workers before even probing the CLI", () => {
    const t = make();
    for (const env of [{ LYCEUM_BUILD_DIR: "build" }, { AGENT_LYCEUM_AGENT: "lead" }]) {
      expect(submit(t, ["--authorized"], "fe-member", env).out.error?.code).toBe("inside_worker");
    }
    for (const sub of ["projects/demo/runs", "projects/demo/worktrees", "calls"]) {
      const cwd = path.join(t.fx.env.root, sub, "20261225T123456789Z-abc123", "role");
      fs.mkdirSync(cwd, { recursive: true });
      const link = path.join(t.fx.env.root, path.basename(sub) + "-alias");
      fs.symlinkSync(cwd, link);
      expect(t.run("review.mjs", ["submit", "--authorized", "--run", RUN_ID, "--reviewer", "fe-member"], {}, link).out.error?.code).toBe("inside_worker");
    }
    expect(t.calls()).toEqual([]);
    expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data.submittable).toBe(true);
  });

  it("detects an interrupted explicit Solo pipeline even when doctor is silent", () => {
    const t = make(states.completed);
    t.fx.env.editProjectYaml(y => y + "solo:\n  pipeline:\n    enabled: true\n    reviewer: fe-member\n");
    t.override({ submit: submitted });
    expect(submit(t).out.error?.reason).toBe("pipeline_unfinished");
    const d = t.run("status.mjs", ["show", "--run", RUN_ID]).out.data;
    expect(d.delivery.reason).toBe("pipeline_review_unfinished");
    expect(d.next[0].command).toEqual(expect.arrayContaining(["resume", RUN_ID]));
    expect(submits(t)).toEqual([]);
  });

  it("cannot infer a missing Solo runtime from the current role", () => {
    const t = make(undefined, { wakes: [wake("lead")] });
    t.override({ submit: submitted });
    expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data.submittable).toBe(false);
    expect(submit(t).out.ok).toBe(false);
    expect(submits(t)).toEqual([]);
  });

  it.each([true, false])("Team same runtime with cross_runtime %s", (crossRuntime) => {
    const t = make(states.completed, { teamRun: true, crossRuntime, reviewerRuntime: "claude-code", wakes: [wake("lead", {runtime:"claude-code"})] });
    t.override({ submit: submitted });
    expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data.submittable).toBe(!crossRuntime);
    expect(submit(t).out.ok).toBe(!crossRuntime);
    expect(submits(t)).toHaveLength(crossRuntime ? 0 : 1);
  });

  it("refuses when the policy cannot be read even with otherwise valid reports", () => {
    const t = make();
    t.override({ submit: submitted });
    const file = path.join(t.fx.env.root, "answers.json");
    const resolved = JSON.parse(fs.readFileSync(file, "utf8")).resolved;
    delete resolved.stdout.values["solo.pipeline.enabled"];
    delete resolved.stdout.values["verify.cross_runtime"];
    t.override({resolved});
    expect(submit(t).out.error?.code).toBe("source_unreadable");
    expect(submits(t)).toEqual([]);
  });

  it("new head after two rejected reviews still needs preflight", async () => {
    const t = make();
    for (const n of [2, 3]) {
      await t.review("changes_requested");
      t.fx.fix("src/web/a.txt", "a\nfeature\n" + n);
      t.refresh();
      const facts = collectFacts({ home: t.fx.env.home, project: "demo", implRunId: RUN_ID });
      const check = reviewPreflight(facts, facts.facts.run!, t.fx.ledger);
      expect(check).toMatchObject(n === 2 ? { ok: true } : { ok: false, reason: "retry-limit" });
      if (n === 2) expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data.submittable).toBe(true);
    }
    t.override({ submit: submitted });
    const d = t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data;
    expect(d.gate.reason).toBe("wrong-version");
    expect(t.run("status.mjs", ["show", "--run", RUN_ID]).out.data.delivery.reason).toBe("preflight_unknown");
    expect(d.submittable).toBe(false);
    expect(submit(t).out.ok).toBe(false);
    expect(submits(t)).toEqual([]);
  });

  it("the real gate refuses a third solo review", async () => {
    const t = make();
    await t.review("changes_requested");
    t.fx.fix("src/web/a.txt", "a\nfeature\n2\n");
    await t.review("changes_requested");
    t.override({ submit: submitted });
    expect(submit(t).out.error).toMatchObject({ code: "review_unavailable", reason: "budget_exhausted" });
    expect(submits(t)).toEqual([]);
  });

  it.each([
    ["running", states.running, "run_active"],
    ["waiting", states.waiting, "waiting_answer"],
    ["interrupted", states.interrupted, "review_unavailable"],
    ["failed", states.failed, "review_unavailable"],
    ["quota", states.quota, "review_unavailable"],
    ["needs a person", (st: Parameters<typeof states.completed>[0]) => { st.needs_human_review = true; }, "review_unavailable"],
  ])("refuses a run that is %s", (_n, change, code) => {
    const t = make(change as never);
    t.override({ submit: submitted });
    expect(submit(t).out.error!.code).toBe(code);
    expect(submits(t)).toEqual([]);
  });

  it("does not compete with the pipeline", () => {
    const t = make((st) => states.completed(st));
    t.override({ submit: submitted, doctor: { stdout: doctor({ active: RUN_ID, pipeline: "fe-member" }) } });
    expect(submit(t).out.error!.code).toBe("run_active");
    t.override({ doctor: { stdout: doctor({ pipeline: "fe-member" }) } });
    expect(submit(t).out.error).toMatchObject({ code: "review_unavailable", reason: "pipeline_unfinished" });
    expect(submits(t)).toEqual([]);
  });

  it("refuses an implementer, a missing runtime, an unreadable gate and a call from inside a worker", () => {
    const t = make();
    t.override({ submit: submitted });
    expect(submit(t, ["--authorized"], "lead").out.error).toMatchObject({ code: "review_unavailable", reason: "worked_on_run" });
    expect(submit(t, ["--authorized"], "fe-member", { AGENT_LYCEUM_AGENT: "lead" }).out.error!.code).toBe("inside_worker");
    t.override({ gate: { stdout: "?" } });
    expect(submit(t).out.error!.code).toBe("source_unreadable");
    t.override({ gate: { stdout: { ok: false, reason: "no-entry", detail: "d" }, code: 1 }, doctor: { stdout: doctor({ missing: "codex" }), code: 1 } });
    expect(submit(t).out.error!.code).toBe("runtime_missing");
    expect(submits(t)).toEqual([]);
  });

  it.each([
    ["the core refused before the reviewer started", { stderr: "retry-limit: Run x exhausted the review budget\nNext: Seek human review.\n", code: 1 }, { code: "review_unavailable", reason: "retry-limit", reviewer_started: false }],
    ["the reviewer started and gave no verdict", { stderr: `Reviewing ${HEAD} of run x with fe-member (review r)\nno-verdict: The reply has no line.\n`, code: 1 }, { code: "review_unavailable", reason: "no-verdict", reviewer_started: true }],
    ["it was cancelled", { stderr: "Cancelled.\n", code: 130 }, { code: "cancelled" }],
    ["it was killed", { signal: "SIGKILL" }, { code: "launch_unknown" }],
  ])("%s", (_n, answer, error) => {
    const t = make();
    t.override({ submit: answer });
    const r = submit(t);
    expect(r).toMatchObject({ code: 1, out: { ok: false, error } });
    expect(submits(t)).toHaveLength(1);
  });

  it("refuses another run and an unreadable doctor before spending quota", () => {
    const t = make();
    t.editRun((run) => { run.run_id = "other"; });
    expect(submit(t).out.error?.code).toBe("source_unreadable");
    t.editRun(() => {});
    t.override({ doctor: { code: 1 } });
    expect(submit(t).out.error?.code).toBe("source_unreadable");
    expect(submits(t)).toEqual([]);
  });

  it("usage errors start nothing", () => {
    const t = make();
    for (const args of [["submit"], ["submit", "--run", RUN_ID], ["submit", "--run", RUN_ID, "--reviewer", "--authorized"], ["gate"]]) expect(t.run("review.mjs", args)).toMatchObject({ code: 2, out: { error: { code: "usage" } } });
    expect(t.calls()).toEqual([]);
  });
});

describe("with the real CLI and a scripted stand-in for the reviewer's runtime", { timeout: 120_000 }, () => {
  it("not reviewed, submitted, deliverable; a second submit is refused", () => {
    const t = make((st) => states.completed(st), { teamRun: true, crossRuntime: false, reviewerRuntime: "claude-code" });
    const { root, home, repo } = t.fx.env;
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, "fixtures", "runtime", "fake-claude.mjs")}" "$@"\n`, { mode: 0o755 });
    const calls = path.join(root, "script.json");
    fs.writeFileSync(calls, JSON.stringify({ calls: [{ agent: "fe-member", result: "Fine.\nREVIEW_VERDICT: pass" }] }));
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const env = cleanEnv({ HOME: root, PWD: repo, AGENT_LYCEUM_DATA_HOME: home, AGENT_LYCEUM_CONFIG_HOME: t.fx.env.config, FAKE_SCRIPT: calls, PATH: `${bin}:${process.env.PATH}`, LYCEUM_CLI_JSON: JSON.stringify([process.execPath, "--import", tsx, path.join(here, "..", "src", "cli.ts")]) });
    const go = (name: string, ...args: string[]) => {
      const r = spawnSync(process.execPath, [script(name), ...args], { cwd: repo, encoding: "utf8", env });
      return { code: r.status, out: parseOne(r.stdout, r.stderr) };
    };
    const args = ["--run", RUN_ID, "--project", "demo"];
    expect(go("status.mjs", "gate", ...args).out.data).toMatchObject({ passed: false, reason: "no-entry" });
    const first = go("review.mjs", "submit", ...args, "--reviewer", "fe-member", "--authorized");
    expect(first.out, JSON.stringify(first.out)).toMatchObject({ ok: true, data: { review: { verdict: "pass" }, gate: { passed: true, head: t.fx.head } } });
    expect(go("status.mjs", "show", ...args).out.data.delivery.reason).toBe("verification_unknown");
    bindTeam(t);
    expect(go("status.mjs", "show", ...args).out.data.delivery).toMatchObject({ state: "deliverable", evidence: { head: t.fx.head } });
    expect(go("review.mjs", "submit", ...args, "--reviewer", "fe-member", "--authorized").out.error).toMatchObject({ code: "review_unavailable", reason: "already_passed" });
  });
});

function bindTeam(t: Scenario) {
  const commands = t.fx.env.project().verify!.commands;
  t.setState(st => {
    const v = st.verify!.at(-1)!;
    v.commands_digest = digestOf(commands);
    v.commands = commands.map(c => ({
      name: c.name, command_digest: digestOf(c), exit: 0, timed_out: false, ms: 1, log: "verify/1-test.log",
    }));
  });
}

const metric = buildWakeMetricRow({ runId: RUN_ID, round: 1, agentId: "lead", reason: "init", attempt: 0, ok: true, runtime: "claude-code" });
describe.each(["Preview", "current"])("%s first independent review", version => {
  function prepare(t: Scenario) {
    const report = buildStatusReport(t.fx.env.project(), RUN_ID);
    t.override({ submit: submitted, ...(version === "current" ? { show: { stdout: report } } : {}) });
    return report.run!;
  }

  it.each(["first-review-blocked", "policy-parser-false-negative", "incomplete-runtime-evidence"])("%s", finding => {
    const teamRun = finding !== "first-review-blocked";
    const t = make(states.completed, { teamRun, crossRuntime: teamRun,
      wakes: [wake("lead", finding === "incomplete-runtime-evidence" ? {} : { runtime: "claude-code" })] });
    if (finding === "policy-parser-false-negative") t.fx.env.editProjectYaml(y => y.replace('"true"', '"npm run lint && npm test"'));
    if (finding === "incomplete-runtime-evidence") fs.writeFileSync(path.join(t.fx.runDir, WAKE_METRICS_FILE), JSON.stringify(metric) + "\n");
    if (teamRun) bindTeam(t);
    const run = prepare(t);
    const facts = collectFacts({ home: t.fx.env.home, project: "demo", implRunId: RUN_ID });
    expect(reviewPreflight(facts, facts.facts.run!, t.fx.ledger).ok).toBe(true);
    expect(facts.implRuntimes).toEqual(["claude-code"]);
    if (!teamRun) {
      expect(run.review_status).toBeUndefined();
      expect(run.delivery?.reason).toBe("ready");
    }
    const d = t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data;
    expect(d, JSON.stringify(d)).toMatchObject({ submittable: true, implementer_runtimes: facts.implRuntimes, available: [{ agent: "fe-member", runtime: "codex" }] });
    expect(submit(t, []).out.error?.code).toBe("consent_required");
    expect(submit(t).out.data.gate.passed).toBe(true);
    expect(submits(t)).toHaveLength(1);
    expect(t.calls().at(-1)).toContain("gate");
  });

  it("rejects missing, malformed, mismatched and conflicting runtime evidence", () => {
    const t = make(states.completed, { teamRun: true, crossRuntime: true, wakes: [wake("lead")] });
    bindTeam(t);
    prepare(t);
    const file = path.join(t.fx.runDir, WAKE_METRICS_FILE);
    for (const row of ["", "{", ...[{ runId: "other" }, { wakeId: RUN_ID + ":2" }, { agentId: "other" }, { attempt: -1 }].map(change => JSON.stringify({ ...metric, ...change }))]) {
      fs.writeFileSync(file, row + "\n");
      expect(submit(t).out.ok).toBe(false);
    }
    fs.writeFileSync(file, JSON.stringify(metric) + "\n");
    t.setState(st => { st.wakes[0]!.runtime = "codex"; });
    prepare(t);
    expect(submit(t).out.ok).toBe(false);
    expect(submits(t)).toEqual([]);
  }, 30000);

  it("keeps cross-runtime policy with shell operators and refuses the same runtime", () => {
    const t = make(states.completed, { teamRun: true, crossRuntime: true, reviewerRuntime: "claude-code", wakes: [wake("lead", { runtime: "claude-code" })] });
    t.fx.env.editProjectYaml(y => y.replace('"true"', '"npm run lint && npm test"'));
    bindTeam(t);
    prepare(t);
    expect(submit(t).out.error?.reason).toBe("same_runtime");
    expect(submits(t)).toEqual([]);
  });
});
