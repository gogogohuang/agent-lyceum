import "./native-git.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { setFaultHook } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { digestOf } from "../src/review-evidence.js";
import { loadRunState } from "../src/run-store.js";
import { readSnapshot } from "../src/solo-evidence-finalize.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { submitReview } from "../src/review-submit.js";
import { historyDelivery } from "../src/solo-evidence-proof.js";
import * as probes from "../src/solo-evidence-probes.js";
import { workflowStage } from "../src/solo-workflow.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

for (const mode of ["pointer", "controlled", "host", "unsupported"]) it("checks history commits and tip " + mode, async ({ onTestFinished }) => {
  const env = makeEnv();
  onTestFinished(env.cleanup);
  const fixture = JSON.stringify({ version: 1, overlay: [], oracle: { unit: { pass: "ok", fail: "bad" } }, cases: [], findings: [] });
  initGitRepo(env.repo, { "src/a": "abc\n", "solo-probes.json": fixture });
  registerReviewer(env, "other-reviewer");
  env.editProjectYaml(s => s.replace("  lead:\n", "  lead:\n    runtime: codex\n") + "\nsolo: {pipeline: {enabled: true, reviewer: other-reviewer}}\nverify:\n  commands: [{name: unit, run: 'printf ok', timeout_sec: 5}]\n");
  const project = env.project();
  const runDir = join(project.paths.runs, "history");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const base = git(env.repo, "rev-parse", "HEAD");
  const pin = createHash("sha256").update(fixture).digest("hex");
  const text = `---
workflow: refactor
verify_done: {version: 1, kind: history, originalTip: ${base}, targetRef: refs/heads/absent, scope: [src], checks: [unit], fixtures: [probes:${pin}], risks: []}
---
## Review policy
cross_runtime: inherit
source: task
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"abc"}`;
  const task = prepareTask({ text, cwd: env.repo, runDir, evidenceChecks: ["unit"] });
  const evidenceLease = acquireProjectLock(project.paths.root, "history");
  onTestFinished(() => evidenceLease.release());
  onTestFinished(() => { vi.restoreAllMocks(); });
  const phases: string[] = [];
  const simulated = mode === "controlled" || mode === "pointer";
  const available = simulated || (mode === "host" && !!probes.macProbe(env.repo, [], {}));
  if (mode === "unsupported") vi.spyOn(probes, "macProbe").mockReturnValue(undefined);
  if (simulated) vi.spyOn(probes, "macProbe").mockReturnValue(request => {
    phases.push(request.phase);
    return { requestDigest: digestOf(request), exit: 0, assertions: [{ name: "unit", passed: true }] };
  });
  if (simulated) {
    onTestFinished(() => setFaultHook(undefined));
    setFaultHook(step => { if (step === (mode === "pointer" ? "evidence:pointer" : "evidence:intent")) throw Error("interrupted"); });
  }
  let running = runTeam({ project, runDir, task, evidenceLease, soloAgent: "lead", invoker: async input => {
    const state = loadRunState(runDir);
    const stage = workflowStage(state.workflow!);
    if (stage === "refactor") for (const intent of ["one", "two"])
      git(input.workspace?.dir ?? env.repo, "commit", "--allow-empty", "-m", intent);
    const nonce = state.verify_done!.nonce;
    const rows = [{ nonce, id: "AC-01", method: "observation", expected: "abc", actual: "abc", ref: "obs.AC-01", status: "PASS" },
      { nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" }];
    write(join(outboxDir(input.project, input.agent.name), stage + ".md"),
      "---\ntype: done\nsubject: Stage\noutcome: completed\n---\n" + FULL_DONE +
      "\n## Workflow evidence\nStage: " + stage + "\nStatus: pass\nPreserve behavior\n## Verify done\n" + JSON.stringify(rows) + "\n");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  } });
  if (!available) {
    await expect(running).rejects.toThrow("OS isolation unavailable");
    expect(loadRunState(runDir).verify_done!.snapshotId).toBeUndefined();
    if (mode === "host") console.log("Host isolation unavailable");
    return;
  }
  if (simulated) {
    await expect(running).rejects.toThrow("interrupted");
    setFaultHook(undefined);
    running = runTeam({ project, runDir, evidenceLease, resume: loadRunState(runDir),
      invoker: async () => { throw Error("Unexpected wake"); } });
  }
  expect((await running).outcome).toBe("completed");
  const marker = loadRunState(runDir).verify_done!;
  const snapshot = () => readSnapshot(fs.realpathSync(runDir), marker);
  const { binding, policy } = snapshot();
  if (policy.kind !== "history") throw Error("Expected history");
  expect(historyDelivery(binding.data, policy).observed).toBe(false);
  expect(historyDelivery(binding.data, { ...policy, targetRef: "refs/heads/agent-lyceum/history/lead" }).observed).toBe(true);
  const saved = loadRunState(runDir);
  const tip = binding.data.sourceSha;
  let calls = 0;
  const review = () => runPipelineReview({
    home: env.home, project: "demo", implRunId: "history", runDir, maxRounds: 2, reviewer: "other-reviewer",
    record() {}, followup: async () => { throw Error("Unexpected fix"); },
    submit: opts => submitReview({ ...opts, invoker: async ({ userPrompt }) => {
      calls++;
      const target = JSON.parse(/Review target JSON: (.+)/.exec(userPrompt)![1]!);
      const checks = target.required.map((id: string) => ({ id, result: "pass", ref: "verify:1" }));
      const text = "REVIEW_EVIDENCE: " + JSON.stringify({ ...target, checks, findings: [] }) + "\nREVIEW_VERDICT: pass";
      return { ok: true, text, exitCode: 0, timedOut: false };
    } }),
  });
  if (mode === "controlled") {
    expect((await review()).reason).toContain("History delivery unavailable");
    git(env.repo, "update-ref", policy.targetRef, base);
    expect((await review()).reason).toContain("History delivery unavailable");
    expect(calls).toBe(0);
  } else {
    git(env.repo, "update-ref", policy.targetRef, tip);
    const reviewed = await review();
    expect(reviewed, reviewed.reason).toMatchObject({ review: "pass", rounds: 1 });
    expect(calls).toBe(1);
  }
  expect(saved.result_branch).toMatchObject({ branch: "agent-lyceum/history/lead", base, head: tip });
  expect(saved.verify?.at(-1)?.head).toBe(tip);
  const file = join(runDir, "evidence-probes-1.json");
  fs.appendFileSync(file, " ");
  expect(snapshot).toThrow();
  fs.unlinkSync(file);
  expect(snapshot).toThrow();
  if (simulated) expect(phases).toEqual(["commit", "commit", "tip"]);
});
