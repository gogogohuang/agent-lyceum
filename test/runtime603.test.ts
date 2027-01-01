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
import { runtimeSkipFor, supplementFor } from "../src/review-preflight.js";
import { submitReview } from "../src/review-submit.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { runtimePolicy, policyFile, taskPolicy } from "../src/solo-runtime-policy.js";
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
const required = "Ship this change.\n## Review policy\ncross_runtime: required\nsource: task\n";
const inherit = required.replace("required", "inherit");
function switched(task: string, crossRuntime?: boolean) {
  t = scenario(states.completed, { task, rawPolicy: true, members, crossRuntime, reviewerRuntime: "claude-code", wakes: [wake("lead", { runtime: "codex" })] });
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
  switched(inherit);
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
  t.refresh();
  expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data).toMatchObject({
    submittable: true, available: [{ agent: "qa-member" }],
  });
  expect(report()?.delivery).toMatchObject({ state: "in_review", reason: "review_pending", evidence: { gate: "rejected" } });
});
it.each([undefined, false, true])("independent same-runtime session with setting %s", async setting => {
  switched(inherit, setting);
  await pipeline();
  expect(gate().ok).toBe(setting !== true);
});
it("keeps the pinned requirement and includes failed writable attempts across a fallback", async () => {
  switched(inherit, false);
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
it.each(["pass", "skip", "legacy", "legacy-inherit"])("uses the Skill with an isolated CLI fixture after a %s", async mode => {
  if (mode === "skip") {
    switched(required);
    expect(await pipeline()).toMatchObject({ review: "skipped", rounds: 0 });
  } else if (mode.startsWith("legacy")) {
    switched("Ship this change.");
    const source = facts().runtimePolicy!.source;
    const file = policyFile(t.fx.runDir, source);
    // Recreate the verified bytes and same-runtime pass of a pre-policy run.
    fs.writeFileSync(file, JSON.stringify({ source, decision: "inherit" }));
    expect(await pipeline()).toMatchObject({ review: "pass" });
    fs.unlinkSync(file);
    expect(gate()).toMatchObject({ ok: false, reason: "runtime-policy" });
    expect(report()?.delivery?.state).toBe("blocked");
    expect(fs.existsSync(file)).toBe(false);
  } else await historical();
  const stateFile = path.join(t.fx.runDir, "state.json");
  const before = fs.readFileSync(stateFile);
  const id = mode === "skip" ? facts().state!.runtime_skip : ledger()[0]!.review_id;
  expect(id).toBeTruthy();
  const policy = mode === "skip" ? { runtime_skip: id } : { supplement: id };
  const link = mode === "skip" ? { resumes_skip: id } : { supplements: id };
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
  if (mode.startsWith("legacy")) {
    const source = facts().runtimePolicy!.source;
    const choice = mode === "legacy" ? "required" : "inherit";
    const resolve = ["resolve-policy", "--decision", choice, "--source", source];
    expect(run("candidates").data).toMatchObject({ submittable: false, review_policy: { intent: "unknown", source } });
    expect(run(...resolve).error?.code).toBe("consent_required");
    expect(run(...resolve.slice(0, -1), "a".repeat(64), "--authorized").ok).toBe(false);
    const recorded = run(...resolve, "--authorized");
    expect(recorded, JSON.stringify(recorded)).toMatchObject({ data: { review_policy: { intent: choice, source } } });
    expect(run("resolve-policy", "--decision", "inherit", "--source", source, "--authorized").ok).toBe(false);
    expect(fs.readFileSync(stateFile)).toEqual(before);
    expect(facts().verifyError).toBeUndefined();
    expect(ledger()).toHaveLength(1);
    if (choice === "inherit") {
      expect(run("gate").data.passed).toBe(true);
      expect(run("candidates").data.submittable).toBe(false);
      return;
    }
  }
  expect(run("show").data).toMatchObject({ delivery: { state: mode === "skip" ? "in_review" : "blocked" }, review_policy: { required: true, ...policy } });
  const candidates = run("candidates");
  expect(candidates, JSON.stringify(candidates)).toMatchObject({ data: { submittable: true, review_policy: policy, available: [{ agent: "qa-member" }] } });
  const args = ["submit", "--reviewer", "qa-member"];
  expect(run(...args).error?.code).toBe("consent_required");
  const result = run(...args, "--authorized");
  expect(result, JSON.stringify(result)).toMatchObject({ data: { ...link, gate: { passed: true, head: t.fx.head } } });
  expect(run("gate").data).toMatchObject({ passed: true, verified_head: t.fx.head, review: link });
  expect(run("show").data.delivery.state).toBe("deliverable");
  expect(run(...args, "--authorized").ok).toBe(false);
  expect(ledger()).toHaveLength(mode === "skip" ? 1 : 2);
  expect(ledger().at(-1)).toMatchObject(link);
  expect(fs.readFileSync(stateFile)).toEqual(before);
  expect(report()?.review).toBe("pass");
  expect(report()?.needs_human_review).toBeFalsy();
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
  switched(inherit, false);
  t.setState(s => { s.wakes = wakes; });
  t.refresh();
  expect((await pipeline()).review).toBe("pass");
  expect(gate().ok).toBe(true);
  expect(wakes).toMatchObject([{ error: "interrupted", runtime: "claude-code" }, { ok: true, runtime: "codex" }]);
  expect(facts().implRuntimes).toEqual(["claude-code", "codex"]);
  t.setState(s => { s.solo_task_cross = true; });
  expect(gate()).toMatchObject({ ok: false, reason: "runtime-policy" });
});

async function skipped() {
  switched(required);
  const result = await pipeline();
  expect(result).toMatchObject({ review: "skipped", rounds: 0, reason: expect.stringMatching(/^runtime-policy:/) });
  expect(supplementFor(facts())).toBeUndefined();
  const token = runtimeSkipFor(facts());
  expect(token).toBeTruthy();
  return { ...input(), reviewer: "qa-member", supplement: "skip:" + token, say: () => {} };
}

it("requires the bound refusal and serializes competing first verdicts", async () => {
  const opts = await skipped();
  const invoker = vi.fn(async (i: { userPrompt: string }) => evidenceReply(i.userPrompt));
  const submit = (supplement?: string) => submitReview({ ...opts, supplement, invoker });
  expect((await submit()).ok).toBe(false);
  expect((await submit("skip:wrong")).ok).toBe(false);
  expect(invoker).not.toHaveBeenCalled();
  const results = await Promise.all([submit(opts.supplement), submit(opts.supplement)]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(invoker).toHaveBeenCalledTimes(1);
  expect(gate().ok).toBe(true);
  expect(runtimeSkipFor(facts())).toBeUndefined();
  t.setState(s => { delete s.runtime_skip; });
  expect(gate().ok).toBe(false);
});

it.each(["other skip", "missing binding", "budget", "verification", "commands", "head", "instructions", "tree"])("refuses runtime skip after %s drift", async change => {
  const opts = await skipped();
  if (change === "other skip") t.setState(s => { s.review_reason = "no-verdict"; });
  if (change === "missing binding") t.setState(s => { delete s.runtime_skip; });
  if (change === "budget") t.setState(s => { s.review_rounds = 2; });
  if (change === "verification") t.setState(s => { s.verify![0]!.commands[0]!.ms++; });
  if (change === "commands") t.fx.env.editProjectYaml(y => y.replace('"true"', '"false"'));
  if (change === "head") t.fx.commitOnBranch("other", "moved");
  if (change === "instructions") fs.appendFileSync(path.join(t.fx.runDir, "task.md"), "new requirement");
  if (change === "tree") t.setState(s => { s.verify![0]!.diff_hash = t.fx.treeOf(t.fx.base); });
  const invoker = vi.fn();
  expect(runtimeSkipFor(facts())).toBeUndefined();
  expect((await submitReview({ ...opts, invoker })).ok).toBe(false);
  expect(invoker).not.toHaveBeenCalled();
  expect(gate().ok).toBe(false);
});

it("stops after the replacement rejects the same head", async () => {
  const opts = await skipped();
  const invoker = vi.fn(async (i: { userPrompt: string }) => evidenceReply(i.userPrompt, "changes_requested"));
  expect(await submitReview({ ...opts, invoker })).toMatchObject({ ok: true });
  expect((await submitReview({ ...opts, invoker })).ok).toBe(false);
  expect(invoker).toHaveBeenCalledTimes(1);
  expect(ledger()).toHaveLength(1);
  expect(gate().ok).toBe(false);
});

it("replays an authorized first review after runtime refusal", async ({ onTestFinished }) => {
  const { env, dir, review, cleanup } = await historicalInvestigation(true, true, true);
  onTestFinished(cleanup);
  env.editProjectYaml(y => y.replace("other-reviewer:\n    runtime: claude-code", "other-reviewer:\n    runtime: codex")
    .replace("verify:", "verify:\n  cross_runtime: true"));
  expect(await review()).toMatchObject({ review: "skipped", rounds: 0 });
  const request = { home: env.home, project: "demo", implRunId: "historical" };
  const supplement = "skip:" + runtimeSkipFor(collectFacts(request));
  const result = await submitReview({ ...request, supplement, reviewer: "qa-member", invoker: async i => evidenceReply(i.userPrompt) });
  expect(result).toMatchObject({ ok: true });
  expect(gateWithFacts(collectFacts(request)).ok).toBe(true);
  expect(replay(dir)).toMatchObject({ status: "PASS", matrix: { review: { approved: true } } });
});

it.each([1, 2])("keeps the previous rejection under a %i-round limit", async max => {
  switched(required);
  const first = await submitReview({ ...input(), reviewer: "qa-member", say: () => {},
    invoker: async i => evidenceReply(i.userPrompt, "changes_requested") });
  expect(first.ok).toBe(true);
  const original = ledger();
  t.fx.fix("src/web/a.txt", "fixed");
  expect(await pipeline()).toMatchObject({ review: "skipped", rounds: 1 });
  const token = runtimeSkipFor(facts());
  expect(token).toBeTruthy();
  t.fx.env.editProjectYaml(y => y + "\nsolo: { pipeline: { enabled: true, reviewer: fe-member, max_review_rounds: " + max + " } }\n");
  const invoker = vi.fn(async (i: { userPrompt: string }) => evidenceReply(i.userPrompt));
  const r = await submitReview({ ...input(), supplement: "skip:" + token, reviewer: "qa-member", invoker, say: () => {} });
  expect(r.ok).toBe(max === 2);
  expect(invoker).toHaveBeenCalledTimes(max - 1);
  expect(gate().ok).toBe(max === 2);
  expect(ledger()).toHaveLength(max);
  expect(ledger()[0]).toEqual(original[0]);
});

it.each(["attempt", "verification", "reviewer"])("voids a first review after concurrent %s drift", async change => {
  const opts = await skipped();
  const result = await submitReview({ ...opts, invoker: async i => {
    if (change === "attempt") fs.writeFileSync(path.join(t.fx.runDir, "review-attempt"), "other");
    if (change === "verification") t.setState(s => { s.verify![0]!.commands[0]!.ms++; });
    if (change === "reviewer") t.fx.env.editProjectYaml(y => y.replace("qa-member: {}", "qa-member: {runtime: codex}"));
    return evidenceReply(i.userPrompt);
  } });
  expect(result).toMatchObject({ ok: false, reason: "voided" });
  expect(ledger()).toHaveLength(0);
  expect(gate().ok).toBe(false);
});

it("does not offer a runtime skip without an eligible reviewer", async () => {
  await skipped();
  t.fx.env.editProjectYaml(y => y.replace("qa-member: {}", "qa-member: {runtime: codex}"));
  t.refresh();
  expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data).toMatchObject({
    submittable: false, available: [], blockers: [{ reason: "no_independent_reviewer" }],
  });
  expect(gate().ok).toBe(false);
});

it("ignores review fixes while retaining user follow-ups and pinned policy", () => {
  switched(inherit, false);
  const dir = path.join(t.fx.runDir, "followups");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "1.md"), required);
  t.setState(s => { s.reopened = [{ at: new Date().toISOString(), review_fix: true }]; });
  expect(facts().runtimePolicy?.task).toBe(false);
  fs.writeFileSync(path.join(dir, "2.md"), required);
  t.setState(s => { s.reopened!.push({ at: new Date().toISOString() }); });
  expect(facts().runtimePolicy?.task).toBe(true);
  t.setState(s => { s.reopened![1]!.review_fix = true; });
  expect(facts().runtimePolicy?.task).toBe(false);
  t.setState(s => { s.solo_task_cross = true; });
  expect(facts().runtimePolicy?.task).toBe(true);
});

it("requires a structured decision with a verifiable source", () => {
  expect(taskPolicy("## Review policy\ncross_runtime: true")).toBe("required");
  expect(taskPolicy("~~~\n" + required + "~~~")).toBe("unknown");
  expect(taskPolicy("> ## Review policy\n> cross_runtime: true")).toBe("unknown");
  expect(taskPolicy("## Sources\n> " + required.replaceAll("\n", "\n> "))).toBe("unknown");
  const authority = '\n## Intent Authority\n{"sources":[{"id":"user","version":"1","text":"original"}]}';
  expect(taskPolicy(inherit + authority)).toBe("unknown");
  expect(taskPolicy(inherit.replace("source: task", "source: user") + authority)).toBe("inherit");
  expect(taskPolicy(required.replace("required", "invalid"))).toBe("unknown");
});

it.each(["Ship", inherit.replace("inherit", "unknown"), "## Review policy\ncross_runtime: inherit"])("blocks unresolved policy %s", async task => {
  switched(task, false);
  expect(facts().runtimePolicy?.intent).toBe("unknown");
  expect(report()?.delivery?.state).toBe("blocked");
  const invoker = vi.fn();
  expect(await submitReview({ ...input(), reviewer: "qa-member", invoker })).toMatchObject({ ok: false, reason: "runtime-policy" });
  expect(invoker).not.toHaveBeenCalled();
  expect(gate().ok).toBe(false);
});

it("retains the historical requirement across user follow-ups", () => {
  switched("old request", false);
  const source = facts().runtimePolicy!.source;
  fs.writeFileSync(policyFile(t.fx.runDir, source), JSON.stringify({ source, decision: "required" }));
  write(path.join(t.fx.runDir, "followups/1.md"), inherit);
  t.setState(s => { s.reopened = [{ at: new Date().toISOString() }]; });
  expect(facts().runtimePolicy).toMatchObject({ intent: "required", conflict: true });
});

it.each(["inherit", "required"])("can obtain a first verdict after resolving an unknown pre-call policy to %s", async decision => {
  switched("Legacy");
  expect(await pipeline()).toMatchObject({ review: "skipped", rounds: 0 });
  expect(runtimeSkipFor(facts())).toBeUndefined();
  const source = facts().runtimePolicy!.source;
  fs.writeFileSync(policyFile(t.fx.runDir, source), JSON.stringify({ source, decision }));
  const id = runtimeSkipFor(facts());
  expect(id).toBeTruthy();
  const result = await submitReview({ ...input(), supplement: "skip:" + id, reviewer: decision === "inherit" ? "fe-member" : "qa-member",
    invoker: async i => evidenceReply(i.userPrompt), say: () => {} });
  expect(result).toMatchObject({ ok: true, entry: { resumes_skip: id, runtime_policy: { intent: decision, source } } });
  expect(gate().ok).toBe(true);
  expect(runtimeSkipFor(facts())).toBeUndefined();
});

it("withholds delivery and submission on older status responses without policy", async () => {
  switched(inherit);
  expect((await pipeline()).review).toBe("pass");
  t.editRun(run => { delete run.review_policy; });
  expect(t.run("status.mjs", ["show", "--run", RUN_ID]).out.data.delivery.state).toBe("blocked");
  expect(t.run("status.mjs", ["gate", "--run", RUN_ID]).out.data.passed).toBe(false);
  expect(t.run("review.mjs", ["candidates", "--run", RUN_ID]).out.data).toMatchObject({ submittable: false, available: [] });
});

it("binds the preflight source to the proposed follow-up as it will be saved", () => {
  switched(inherit);
  const project = t.fx.env.project();
  const state = loadRunState(t.fx.runDir);
  const parts = [{ label: "task", bytes: Buffer.from(inherit) }];
  const proposed = runtimePolicy(project, state, parts, required.trimEnd());
  const saved = runtimePolicy(project, state, [...parts, { label: "followup:1.md", bytes: Buffer.from(required) }]);
  expect(proposed).toEqual(saved);
});

it("does not let an inherit follow-up replace missing original policy evidence", () => {
  switched(inherit);
  const project = t.fx.env.project();
  const state = loadRunState(t.fx.runDir);
  expect(runtimePolicy(project, state, [], inherit).intent).toBe("unknown");
  expect(runtimePolicy(project, state, [], required).required).toBe(true);
});
