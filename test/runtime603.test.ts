import { runTeam } from "../src/dispatcher.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { outboxDir } from "../src/policy.js";
import { FULL_DONE, makeEnv, write } from "./helpers.js";
import { historicalInvestigation } from "./fixtures/solo-evidence/historical.js";
import { replay } from "../src/solo-evidence-replay.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { readLedger } from "../src/review-ledger.js";
import { supplementFor } from "../src/review-preflight.js";
import { submitReview } from "../src/review-submit.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { taskRequiresCrossRuntime } from "../src/solo-runtime-policy.js";
import { buildStatusReport } from "../src/status.js";
import { cleanEnv, parseOne, scenario, script, states, wake, RUN_ID } from "./fixtures/lyceum-skill/status/scenarios.js";
import { evidenceReply } from "./review-fixture.js";

let t: ReturnType<typeof scenario>;
afterEach(() => t?.fx.env.cleanup());
const input = () => ({ home: t.fx.env.home, project: "demo", implRunId: RUN_ID });
const facts = () => collectFacts(input());
const gate = () => gateWithFacts(facts());
const ledger = () => readLedger(t.fx.ledger).entries;
const report = () => buildStatusReport(t.fx.env.project(), RUN_ID).run;
const members = ["lead", "fe-member", "qa-member"];
const required = "## Acceptance criteria\n必須跨 Runtime 獨審。\n";
function switched(task: string, crossRuntime?: boolean) {
  t = scenario(states.completed, { task, members, crossRuntime, reviewerRuntime: "claude-code", wakes: [wake("lead", { runtime: "codex" })] });
  const { env } = t.fx;
  env.editProjectYaml(y => y.replace("lead: {}", "lead: {runtime: codex}"));
  expect(env.project().agents.lead?.runtime).toBe("codex");
  expect(env.project().agents["fe-member"]?.runtime).toBe("claude-code");
  env.editProjectYaml(y => y.replace("lead: {runtime: codex}", "lead: {}").replace("fe-member: {}", "fe-member: {runtime: codex}"));
}
const pipeline = () => runPipelineReview({
  ...input(), runDir: t.fx.runDir, maxRounds: 2, reviewer: "fe-member", record: () => {},
  followup: async () => { throw Error("unexpected implementation"); },
  submit: o => submitReview({ ...o, say: () => {}, invoker: async i => evidenceReply(i.userPrompt) }),
});
async function historical() {
  switched("Ship this change.");
  expect(await pipeline()).toMatchObject({ review: "pass" });
  expect(gate().ok).toBe(true);
  // Model a historical pass that did not enforce the confirmed task policy.
  t.setState(s => { s.solo_task_cross = true; });
  t.refresh();
  expect(gate()).toMatchObject({ ok: false, reason: "runtime-policy" });
  expect(report()?.delivery?.state).toBe("blocked");
  return ledger()[0]!.review_id;
}

it.each([undefined, false, true])("#603 runtime switch with task requirement and setting %s", async setting => {
  switched(required, setting);
  expect(facts().runtimePolicy).toMatchObject({ required: true, task: true, conflict: setting === false, setting: setting ?? "default" });
  expect(await pipeline()).toMatchObject({ review: "skipped" });
  expect(gate().ok).toBe(false);
  expect(ledger()).toHaveLength(0);
  expect(report()?.delivery?.state).not.toBe("deliverable");
});
it.each([undefined, false, true])("independent same-runtime session with setting %s", async setting => {
  switched("Ship this change.", setting);
  await pipeline();
  expect(gate().ok).toBe(setting !== true);
});
it("keeps the pinned requirement and includes failed writable attempts across a fallback", async () => {
  switched("Ship this change.", false);
  t.setState(s => {
    s.solo_project_cross = true;
    s.wakes[0]!.ok = false;
    s.wakes.push(wake("lead", { round: 2, runtime: "claude-code", fallback_from: "codex" }));
  });
  expect(facts().implRuntimes).toEqual(["claude-code", "codex"]);
  expect(facts().runtimePolicy?.required).toBe(true);
  t.refresh();
  expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data.available).toEqual([]);
  t.setState(s => { delete s.wakes[0]!.runtime; });
  expect(facts().implRuntimes).toEqual([]);
});
it.each([
  "## Acceptance criteria\n任務驗收明訂跨 Runtime。",
  "## Goal\n必須跨 Runtime 獨審。",
  "## Goal\n必須跨 Runtime 獨審，不需截圖。",
  "## Goal\nCross-runtime review is required, not optional.",
  "## Acceptance criteria\nScreenshots are optional but cross-runtime review is required.",
  "## Acceptance criteria\nCross-runtime review is required, not optional.",
  "## Acceptance criteria\n不用截圖，但必須跨 Runtime 獨審。",
])("enforces explicit legacy requirements after the runtime switch: %s", async task => {
  switched(task, false);
  expect(facts().runtimePolicy).toMatchObject({ required: true, task: true, conflict: true });
  expect((await pipeline()).review).toBe("skipped");
  expect(gate().ok).toBe(false);
});
it("ignores issue quotes and optional preferences", () => {
  expect(taskRequiresCrossRuntime("## Sources\n~~~\n## Review policy\ncross_runtime: true\n~~~")).toBe(false);
  expect(taskRequiresCrossRuntime("## Sources\nRequire cross-runtime review")).toBe(false);
  expect(taskRequiresCrossRuntime("## Acceptance criteria\n不需跨 Runtime 獨審")).toBe(false);
  expect(taskRequiresCrossRuntime("## Goal\n修正跨 Runtime 獨審的顯示")).toBe(false);
  expect(taskRequiresCrossRuntime("## Goal\n不要求跨 Runtime 獨審")).toBe(false);
  expect(taskRequiresCrossRuntime("## Acceptance criteria\n不要求跨 Runtime 獨審")).toBe(false);
  expect(taskRequiresCrossRuntime("## Acceptance criteria\nCross-runtime review is not required.")).toBe(false);
  expect(taskRequiresCrossRuntime("## Acceptance criteria\nCross-runtime review is optional, tests are required.")).toBe(false);
  expect(taskRequiresCrossRuntime("## Acceptance criteria\n必須截圖，不用做跨 Runtime 獨審。")).toBe(false);
  expect(taskRequiresCrossRuntime("## Acceptance criteria\nPrefer a cross-runtime review.")).toBe(false);
  expect(taskRequiresCrossRuntime("## Review policy\ncross_runtime: true")).toBe(true);
});
it("refuses stale commands, exhaustion, rejected heads and mismatched source IDs", async () => {
  const id = await historical();
  const invoke = vi.fn();
  const submit = (supplement: string) => submitReview({ ...input(), reviewer: "qa-member", supplement, invoker: invoke });
  expect((await submit("wrong")).ok).toBe(false);
  for (const review of ["exhausted", "fail"] as const) {
    t.setState(s => { s.review = review; });
    expect((await submit(id)).ok).toBe(false);
  }
  t.setState(s => { s.review = "pass"; });
  t.fx.env.editProjectYaml(y => y.replace('"true"', '"false"'));
  expect(await submit(id)).toMatchObject({ ok: false, reason: "verify-stale" });
  expect(invoke).not.toHaveBeenCalled();
});
it("keeps the original receipt on interruption or drift and consumes exactly one additional round", async () => {
  const supplement = await historical();
  const original = ledger();
  const options = { ...input(), reviewer: "qa-member", supplement, say: () => {} };
  expect((await submitReview({ ...options, invoker: async () => { throw Error("offline"); } })).ok).toBe(false);
  expect(supplementFor(facts())).toBe(supplement);
  const invoker = vi.fn(async (i: { userPrompt: string }) => evidenceReply(i.userPrompt));
  const pass = () => submitReview({ ...options, invoker });
  const calls = await Promise.all([pass(), pass()]);
  expect(calls.filter(r => r.ok)).toHaveLength(1);
  expect(invoker).toHaveBeenCalledTimes(1);
  expect(ledger()).toMatchObject([...original, { supplements: supplement, attempt_no: 2, reviewer_runtime: "claude-code" }]);
  expect(gate().ok).toBe(true);
  expect(report()?.delivery?.state).toBe("deliverable");
  expect((await pass()).ok).toBe(false);
  fs.appendFileSync(path.join(t.fx.runDir, "reviews", supplement + ".md"), "changed");
  expect(gate()).toMatchObject({ ok: false, reason: "invalid-evidence" });
});
it("uses the Skill with an isolated CLI fixture and a scripted reviewer to supplement once", async () => {
  const id = await historical();
  const { root, repo, home, config } = t.fx.env;
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const fake = path.resolve("test/fixtures/runtime/fake-claude.mjs");
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const calls = path.join(root, "script.json");
  fs.writeFileSync(calls, JSON.stringify({ calls: [{ agent: "qa-member", evidence: true, result: "Fine.\nREVIEW_VERDICT: pass" }] }));
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const env = cleanEnv({ HOME: root, PWD: repo, AGENT_LYCEUM_DATA_HOME: home, AGENT_LYCEUM_CONFIG_HOME: config,
    FAKE_SCRIPT: calls, PATH: bin + ":" + process.env.PATH,
    LYCEUM_CLI_JSON: JSON.stringify([process.execPath, "--import", tsx, path.resolve("src/cli.ts")]) });
  const run = (...args: string[]) => {
    const file = args[0] === "show" || args[0] === "gate" ? "status.mjs" : "review.mjs";
    const r = spawnSync(process.execPath, [script(file), ...args, "--run", RUN_ID, "--project", "demo"], { cwd: repo, encoding: "utf8", env });
    return parseOne(r.stdout, r.stderr);
  };
  expect(run("show").data).toMatchObject({ delivery: { state: "blocked" }, review_policy: { required: true, supplement: id } });
  const candidates = run("candidates");
  expect(candidates, JSON.stringify(candidates)).toMatchObject({ data: { submittable: true, review_policy: { supplement: id }, available: [{ agent: "qa-member" }] } });
  const args = ["submit", "--reviewer", "qa-member"];
  expect(run(...args).error?.code).toBe("consent_required");
  const result = run(...args, "--authorized");
  expect(result, JSON.stringify(result)).toMatchObject({ data: { supplements: id, gate: { passed: true, head: t.fx.head } } });
  expect(run("gate").data).toMatchObject({ passed: true, verified_head: t.fx.head, review: { supplements: id } });
  expect(run("show").data.delivery.state).toBe("deliverable");
  expect(run(...args, "--authorized").ok).toBe(false);
  expect(ledger()).toHaveLength(2);
}, 120_000);

it("revalidates writing evidence while the supplemental reviewer is answering", async () => {
  const supplement = await historical();
  const result = await submitReview({ ...input(), supplement, reviewer: "qa-member", say: () => {}, invoker: async i => {
    t.setState(s => { s.wakes.push(wake("lead", { round: 2, runtime: "claude-code" })); });
    return evidenceReply(i.userPrompt);
  } });
  expect(result).toMatchObject({ ok: false, reason: "voided" });
  expect(ledger()).toHaveLength(1);
  expect(gate().ok).toBe(false);
});

it.each(["head", "tree", "verification", "instructions", "budget"])("refuses a supplement after %s drift", async change => {
  const supplement = await historical();
  if (change === "head") t.fx.commitOnBranch("other", "moved");
  if (change === "tree") t.setState(s => { s.verify![0]!.diff_hash = t.fx.treeOf(t.fx.base); });
  if (change === "verification") t.setState(s => { s.verify![0]!.commands[0]!.ms++; });
  if (change === "instructions") fs.appendFileSync(path.join(t.fx.runDir, "task.md"), "extra constraint");
  if (change === "budget") t.fx.env.editProjectYaml(y => y + "\nsolo: { pipeline: { enabled: true, reviewer: qa-member, max_review_rounds: 1 } }\n");
  const invoker = vi.fn();
  expect(supplementFor(facts())).toBeUndefined();
  expect((await submitReview({ ...input(), supplement, reviewer: "qa-member", invoker })).ok).toBe(false);
  expect(invoker).not.toHaveBeenCalled();
  expect(ledger()).toHaveLength(1);
});

it("replays the linked receipts offline without altering the original pipeline summary", async ({ onTestFinished }) => {
  const { env, dir, review, cleanup } = await historicalInvestigation(true, true, true);
  onTestFinished(cleanup);
  env.editProjectYaml(y => y.replace("other-reviewer:\n    runtime: claude-code", "other-reviewer:\n    runtime: codex"));
  expect(await review()).toMatchObject({ review: "pass", rounds: 1 });
  const state = fs.readFileSync(path.join(dir, "state.json"));
  env.editProjectYaml(y => y.replace("verify:", "verify:\n  cross_runtime: true"));
  const request = { home: env.home, project: "demo", implRunId: "historical" };
  const supplement = supplementFor(collectFacts(request));
  expect(supplement).toBeTruthy();
  const result = await submitReview({ ...request, supplement, reviewer: "qa-member", invoker: async i => evidenceReply(i.userPrompt) });
  expect(result).toMatchObject({ ok: true });
  expect(gateWithFacts(collectFacts(request)).ok).toBe(true);
  expect(replay(dir)).toMatchObject({ status: "PASS", matrix: { review: { approved: true } } });
  expect(fs.readFileSync(path.join(dir, "state.json"))).toEqual(state);
});

it("reviews a resumed Solo run with the interrupted writer still accounted for", async ({ onTestFinished }) => {
  const env = makeEnv();
  onTestFinished(env.cleanup);
  const project = env.project();
  const runDir = path.join(project.paths.runs, "interrupt");
  const task = prepareTask({ text: "Ship this change.", cwd: env.root, runDir });
  const opts = { project, runDir, soloAgent: "lead", log: () => {} };
  const controller = new AbortController();
  let snapshot!: ReturnType<typeof loadRunState>;
  await runTeam({ ...opts, task, signal: controller.signal, invoker: async i => {
    expect(i.agent.runtime).toBe("claude-code");
    snapshot = loadRunState(runDir);
    controller.abort();
    return { ok: false, cancelled: true, text: "", exitCode: 1, timedOut: false };
  } });
  // Restore the active checkpoint as if the process had exited during invocation.
  fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(snapshot));
  env.editProjectYaml(y => y.replace("  lead:\n", "  lead:\n    runtime: codex\n"));
  const result = await runTeam({ ...opts, project: env.project(), resume: snapshot, invoker: async i => {
    write(path.join(outboxDir(i.project, "lead"), "done.md"), "---\ntype: done\nsubject: Finished\noutcome: completed\n---\n" + FULL_DONE);
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  } });
  expect(result.endReason).toBe("done");
  const { wakes } = loadRunState(runDir);
  switched("Ship this change.", false);
  t.setState(s => { s.wakes = wakes; });
  t.refresh();
  expect((await pipeline()).review).toBe("pass");
  expect(gate().ok).toBe(true);
  expect(wakes).toMatchObject([{ error: "interrupted", runtime: "claude-code" }, { ok: true, runtime: "codex" }]);
  expect(facts().implRuntimes).toEqual(["claude-code", "codex"]);
  t.setState(s => { s.solo_task_cross = true; });
  expect(gate()).toMatchObject({ ok: false, reason: "runtime-policy" });
});
