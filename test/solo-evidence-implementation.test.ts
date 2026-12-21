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
import * as probes from "../src/solo-evidence-probes.js";
import { workflowStage } from "../src/solo-workflow.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

for (const mode of ["pointer", "controlled", "false red", "unsupported"]) it("checks implementation base, final tip and replay " + mode, async ({ onTestFinished }) => {
  const env = makeEnv();
  onTestFinished(env.cleanup);
  const fixture = JSON.stringify({ version: 1, overlay: [{path:"test/check",content:"abc"}], oracle: { unit: { pass: "ok!", fail: "bad" }, "risk.api": {pass:"o",fail:"bad"}, "risk.race": {pass:"k",fail:"bad"}, "risk.ui": {pass:"!",fail:"bad"} }, cases: [], findings: [] });
  initGitRepo(env.repo, { "src/a": "abc\n", "solo-probes.json": fixture });
  registerReviewer(env, "other-reviewer");
  env.editProjectYaml(s => s.replace("  lead:\n", "  lead:\n    runtime: codex\n") + "\nsolo: {pipeline: {enabled: true, reviewer: other-reviewer}}\nverify:\n  commands: [{name: unit, run: '[ ! -f test/check ] && exit 0; read x < src/a && [ \"$x\" = fixed ] && printf ok! || { printf bad; exit 1; }', timeout_sec: 5}]\n");
  const project = env.project();
  const runDir = join(project.paths.runs, "implementation");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const base = git(env.repo, "rev-parse", "HEAD");
  const pin = createHash("sha256").update(fixture).digest("hex");
  const text = `---
workflow: refactor
verify_done: {version: 1, kind: implementation, scope: [src], checks: [unit], fixtures: [probes:${pin}], risks: [api,race,ui]}
---
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"fixed"}`;
  const task = prepareTask({ text, cwd: env.repo, runDir, evidenceChecks: ["unit"] });
  const evidenceLease = acquireProjectLock(project.paths.root, "implementation");
  onTestFinished(() => evidenceLease.release());
  onTestFinished(() => { vi.restoreAllMocks(); });
  const phases: string[] = [];
  let tip = "";
  vi.spyOn(probes, "macProbe").mockReturnValue(mode === "unsupported" ? undefined : request => {
    phases.push(request.phase + "@" + request.sha + ":" + request.names.join(","));
    const passed = mode === "false red" || git(env.repo, "show", request.sha + ":src/a") === "fixed";
    return { requestDigest: digestOf(request), exit: passed ? 0 : 1, assertions: request.names.map(name => ({name,passed})) };
  });
  expect(() => prepareTask({ text: text.replace("[api,race,ui]", "[]"), cwd: env.repo, runDir, evidenceChecks: ["unit"] })).toThrow();
  if (mode === "controlled" || mode === "pointer") {
    onTestFinished(() => setFaultHook(undefined));
    setFaultHook(step => { if (step === (mode === "pointer" ? "evidence:pointer" : "evidence:intent")) throw Error("interrupted"); });
  }
  let running = runTeam({ project, runDir, task, evidenceLease, soloAgent: "lead", invoker: async input => {
    const state = loadRunState(runDir);
    const stage = workflowStage(state.workflow!);
    if (stage === "refactor") {
      const cwd = input.workspace?.dir ?? env.repo;
      write(join(cwd,"src/a"),"fixed\n");
      git(cwd,"commit","-am","fix");
      tip = git(cwd,"rev-parse","HEAD");
    }
    const nonce = state.verify_done!.nonce;
    const rows = [{ nonce, id: "AC-01", method: "observation", expected: "fixed", actual: "fixed", ref: "obs.AC-01", status: "PASS" },
      { nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" }];
    write(join(outboxDir(input.project, input.agent.name), stage + ".md"),
      "---\ntype: done\nsubject: Stage\noutcome: completed\n---\n" + FULL_DONE +
      "\n## Workflow evidence\nStage: " + stage + "\nStatus: pass\nPreserve behavior\n## Verify done\n" + JSON.stringify(rows) + "\n");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  } });
  if (mode !== "controlled" && mode !== "pointer") {
    await expect(running).rejects.toThrow(mode === "unsupported" ? "OS isolation unavailable" : "red unit");
    expect(loadRunState(runDir).verify_done!.snapshotId).toBeUndefined();
    return;
  }
  {
    await expect(running).rejects.toThrow("interrupted");
    setFaultHook(undefined);
    running = runTeam({ project, runDir, evidenceLease, resume: loadRunState(runDir),
      invoker: async () => { throw Error("Unexpected wake"); } });
  }
  expect((await running).outcome).toBe("completed");
  const marker = loadRunState(runDir).verify_done!;
  const snapshot = () => readSnapshot(fs.realpathSync(runDir), marker);
  expect(snapshot().binding.data.sourceSha).toBe(tip);
  expect(git(env.repo,"rev-parse","refs/heads/agent-lyceum/implementation/lead")).toBe(tip);
  expect(phases).toEqual(["red@"+base+":unit","green@"+tip+":unit","risk@"+tip+":risk.api,risk.race,risk.ui"]);
  const saved = loadRunState(runDir);
  expect(saved.result_branch).toMatchObject({ branch: "agent-lyceum/implementation/lead", base, head: tip });
  expect(saved.verify?.at(-1)?.head).toBe(tip);
  const file = join(runDir, "evidence-probes-1.json");
  fs.appendFileSync(file, " ");
  expect(snapshot).toThrow();
  fs.unlinkSync(file);
  expect(snapshot).toThrow();
});
