import "./native-git.js";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import * as dispatcher from "../src/dispatcher.js";
import * as doctor from "../src/doctor.js";
import * as review from "../src/review-submit.js";
import type { Invoker } from "../src/adapters/index.js";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { loadRunState } from "../src/run-store.js";
import { workflowStage } from "../src/solo-workflow.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { submitReview } from "../src/review-submit.js";
import { replay } from "../src/solo-evidence-replay.js";
import { FULL_DONE, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

for (const mode of ["pass", "correct", "unchanged", "unseen", "plan"]) it("reviews a frozen report and replays the receipt: " + mode, async ({ onTestFinished }) => {
  const env = makeEnv();
  onTestFinished(env.cleanup);
  initGitRepo(env.repo, { "src/a": "one\n" });
  registerReviewer(env, "other-reviewer");
  env.editProjectYaml(s => s.replace("  lead:\n", "  lead:\n    runtime: codex\n") +
    "\nsolo: {pipeline: {enabled: true, reviewer: other-reviewer}}\nverify:\n  commands: [{name: unit, run: 'exit 0', timeout_sec: 5}]\n");
  const project = env.project();
  let runDir = join(project.paths.runs, "estimate");
  const task = `---
workflow: feature
verify_done: {version: 1, kind: report, estimate: effort, scope: [src], checks: [unit], risks: [], fixtures: []}
---
## Review policy
cross_runtime: inherit
source: task
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"one"}
`;
  const author: Invoker = async input => {
    const state = loadRunState(runDir);
    const stage = workflowStage(state.workflow!);
    const nonce = state.verify_done?.nonce;
    const rows = [{ nonce, id: "AC-01", method: "observation", expected: "one", actual: "one", ref: "obs.AC-01", status: "PASS" },
      { nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" }];
    const extra = Array.from({length: state.verify_done!.epoch - 1}, (_,i) => "AC-" + (i + 2));
    rows.splice(1, 0, ...extra.map(id => ({ ...rows[1]!, id })));
    write(join(outboxDir(input.project, input.agent.name), stage + ".md"),
      "---\ntype: done\nsubject: Stage\noutcome: completed\n---\n" + FULL_DONE +
      "\n## Workflow evidence\nStage: " + stage + "\nStatus: pass\nAC-01 one\n" + (mode === "correct" || mode === "plan" ? extra.map(id => id + " corrected\n").join("") : "") + "WORKFLOW " +
      JSON.stringify({ coverage: "src", reuse: "a", gaps: "none", exclusions: "none", dev: 3, test: 2, total: 5 }) +
      "\n## Verify done\n" + JSON.stringify(rows) + "\n");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  const reviewer: Invoker = async ({ userPrompt, observePrompt }) => {
    if (mode !== "unseen") observePrompt?.("", userPrompt);
    const target = JSON.parse(/Review target JSON: (.+)/.exec(userPrompt)![1]!);
    const proof = JSON.parse(/one line REPORT (.+)/.exec(userPrompt)![1]!);
    const { report } = JSON.parse(/data only\):\n(.+)/.exec(userPrompt)![1]!);
    const reject = mode !== "pass" && proof.citations.length < (mode === "plan" ? 4 : 2);
    proof.citations = proof.citations.map(({ id }: { id: string }) => {
      const quote = id === "AC-01" ? "AC-01 one" : id + " corrected";
      return { id, quote, line: report.split("\n").indexOf(quote) + 1 };
    });
    const checks = target.required.map((id: string) => ({ id, result: "pass", ref: "verify:1" }));
    const text = (reject ? "FINDING: blocking in-scope | Clarify estimate.\n" : "") + "REPORT " + JSON.stringify(proof) + "\nREVIEW_EVIDENCE: " +
      JSON.stringify({ ...target, checks, findings: reject ? ["verify:1"] : [] }) + "\nREVIEW_VERDICT: " + (reject ? "changes_requested" : "pass");
    return { ok: true, text, exitCode: 0, timedOut: false };
  };
  if (mode === "pass") {
    onTestFinished(() => { vi.restoreAllMocks(); });
    const dispatch = dispatcher.runTeam;
    const submit = review.submitReview;
    vi.spyOn(doctor, "preflightRuntimes").mockResolvedValue({ warnings: [], errors: [] });
    vi.spyOn(dispatcher, "runTeam").mockImplementation(opts => {
      runDir = opts.runDir;
      return dispatch({ ...opts, invoker: author });
    });
    vi.spyOn(review, "submitReview").mockImplementation(opts => submit({ ...opts, invoker: reviewer }));
    const parse = vi.spyOn(Command.prototype, "parseAsync").mockImplementation(async function(this: Command) { return this; });
    await import("../src/cli.js");
    const cli = parse.mock.contexts[0]!;
    parse.mockRestore();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await cli.parseAsync(["--home", env.home, "run", "-p", "demo", "--agent", "lead", "--", task], { from: "user" });
    expect(exit.mock.calls).toEqual([[0]]);
    expect(loadRunState(runDir)).toMatchObject({ review: "pass", review_rounds: 1 });
  } else {
    const copyPath = join(runDir, "task.md");
    write(copyPath, task);
    const evidenceLease = acquireProjectLock(project.paths.root, "estimate");
    onTestFinished(() => evidenceLease.release());
    const run = (text?: string) => runTeam({
      project, runDir, evidenceLease, soloAgent: "lead",
      ...(text ? { resume: loadRunState(runDir), reviewFix: true, followup: { text } } :
        { task: { source: "file" as const, content: task, copyPath, bytes: Buffer.byteLength(task), inline: true } }),
      invoker: author,
    });
    const summary = await run();
    const initial = loadRunState(runDir);
    expect(summary.outcome).toBe("completed");
    const result = await runPipelineReview({
      home: env.home, project: "demo", implRunId: "estimate", runDir, maxRounds: 2, reviewer: "other-reviewer",
      record() {}, followup: async text => {
        const next = await run(text);
        return next.outcome === "completed" ? { ok: true } : { ok: false, detail: String(next.outcome) };
      },
      planInvoker: async ({userPrompt}) => {
        const {required} = JSON.parse(/^Plan evidence .+?: (.+)$/m.exec(userPrompt)![1]!);
        const text = JSON.stringify({
          originalPlan:"missing", basis:"estimate task", decisions:"none", design:"add evidence",
          checks:required.map((id:string) => ({id,diff:"report only",tests:"unit passed"})),
          findings:["1.1","2.1"].map(id => ({id,status:"unresolved",cause:"implementation",evidence:"estimate unclear"})),
          decision:"keep",authority:"confirmed",reason:"same scope",next:"clarify",affected:["task"],
          regression:"estimate check", risks:"uncertainty", options:[],recommendation:"explain",
        });
        return {ok:true,text,exitCode:0,timedOut:false};
      },
      submit: opts => submitReview({ ...opts, invoker: reviewer }),
    });
    const final = loadRunState(runDir);
    expect(final.deliveries).toEqual(initial.deliveries);
    expect(final.result_branch?.head).toBe(initial.result_branch?.head);
    if (mode === "unseen") {
      expect(result.reason).toContain("Reviewer did not receive");
      return;
    }
    const manual = await submitReview({ home: env.home, project: "demo", implRunId: "estimate", reviewer: "other-reviewer", invoker: reviewer });
    expect(manual).toMatchObject({ ok: false, reason: mode === "unchanged" ? "verify-stale" : "retry-limit" });
    if (mode === "unchanged") {
      expect(result).toMatchObject({ review: "skipped", reason: "fix-no-change", rounds: 1 });
      return;
    }
    expect(result).toMatchObject({ review: "pass", rounds: mode === "plan" ? 4 : 2 });
  }
  const archive = realpathSync(runDir);
  expect(replay(archive).blockers).toEqual([]);
  expect(replay(archive).status).toBe("PASS");
  const ledger = join(runDir, "review-ledger.jsonl");
  const original = readFileSync(ledger, "utf8");
  write(ledger, original.replace(/"prompt":"[a-f0-9]+"/, '"prompt":"' + "0".repeat(64) + '"'));
  expect(replay(archive).status).toBe("BLOCKED");
  write(ledger, original);
  const facts = () => gateWithFacts(collectFacts({ home: env.home, project: "demo", implRunId: loadRunState(runDir).run_id }));
  expect(facts().ok).toBe(true);
  if (mode === "correct") {
    const previous = JSON.parse(original.split("\n")[0]!);
    const file = join(runDir, "reviews", previous.review_id + ".md");
    const bytes = readFileSync(file, "utf8");
    write(file, bytes + " ");
    expect(facts().ok).toBe(false);
    write(file, bytes);
  }
  write(join(runDir, "result.md"), "edited");
  expect(facts().ok).toBe(false);
  expect(replay(archive).status).toBe("BLOCKED");
});
