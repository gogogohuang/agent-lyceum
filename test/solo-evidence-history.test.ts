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
import { historyDelivery } from "../src/solo-evidence-proof.js";
import * as probes from "../src/solo-evidence-probes.js";
import { workflowStage } from "../src/solo-workflow.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

for (const mode of ["controlled", "host", "unsupported"]) it("checks history commits and tip " + mode, async ({ onTestFinished }) => {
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
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"abc"}`;
  const task = prepareTask({ text, cwd: env.repo, runDir, evidenceChecks: ["unit"] });
  const evidenceLease = acquireProjectLock(project.paths.root, "history");
  onTestFinished(() => evidenceLease.release());
  onTestFinished(() => { vi.restoreAllMocks(); });
  const phases: string[] = [];
  const available = mode === "controlled" || (mode === "host" && !!probes.macProbe(env.repo, [], {}));
  if (mode === "unsupported") vi.spyOn(probes, "macProbe").mockReturnValue(undefined);
  if (mode === "controlled") vi.spyOn(probes, "macProbe").mockReturnValue(request => {
    phases.push(request.phase);
    return { requestDigest: digestOf(request), exit: 0, assertions: [{ name: "unit", passed: true }] };
  });
  if (mode === "controlled") {
    onTestFinished(() => setFaultHook(undefined));
    setFaultHook(step => { if (step === "evidence:intent") throw Error("interrupted"); });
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
  if (mode === "controlled") {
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
  const file = join(runDir, "evidence-probes-1.json");
  fs.appendFileSync(file, " ");
  expect(snapshot).toThrow();
  fs.unlinkSync(file);
  expect(snapshot).toThrow();
  if (mode === "controlled") expect(phases).toEqual(["commit", "commit", "tip"]);
});
