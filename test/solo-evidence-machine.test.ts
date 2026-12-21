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
import { replay } from "../src/solo-evidence-replay.js";
import { workflowStage } from "../src/solo-workflow.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

for (const mode of ["controlled", "offline replay", "failed", "mismatch", "duplicate", "unsafe", "missing oracle", "extra oracle", "changed", "unsupported"]) it("checks investigation machine evidence " + mode, async ({ onTestFinished }) => {
  const env = makeEnv();
  onTestFinished(env.cleanup);
  const offline = mode === "offline replay";
  const cases = offline ? ["json", "csv"] : ["json"];
  const pair = { pass: "ok", fail: "bad" };
  const oracle = mode === "missing oracle" ? {} : { "case.json": pair, "case.csv": offline || mode === "extra oracle" ? pair : undefined };
  const fixture = JSON.stringify({ version: 1, overlay: [], oracle, cases, findings: [] });
  initGitRepo(env.repo, { "src/a": "abc\n", "solo-probes.json": fixture });
  registerReviewer(env, "other-reviewer");
  env.editProjectYaml(s => s.replace("  lead:\n", "  lead:\n    runtime: codex\n") + "\nsolo: {pipeline: {enabled: true, reviewer: other-reviewer}}\nverify:\n  commands: [{name: unit, run: 'printf ok', timeout_sec: 5}]\n");
  const project = env.project();
  if (mode === "changed") project.dispatcher.max_rounds = 1;
  const runDir = join(project.paths.runs, "machine");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const base = git(env.repo, "rev-parse", "HEAD");
  const pin = createHash("sha256").update(fixture).digest("hex");
  const text = `---
workflow: investigate
verify_done: {version: 1, kind: investigation, scope: [src], checks: [unit], fixtures: [probes:${pin}], risks: []}
---
INVESTIGATION {"externalSources":[],"machineCases":${JSON.stringify(offline ? cases : mode === "duplicate" ? ["json","json"] : [mode === "unsafe" ? "../x" : mode === "mismatch" ? "csv" : "json"])}}
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"abc"}`;
  const task = prepareTask({ text, cwd: env.repo, runDir, evidenceChecks: ["unit"] });
  const evidenceLease = acquireProjectLock(project.paths.root, "machine");
  onTestFinished(() => evidenceLease.release());
  onTestFinished(() => { vi.restoreAllMocks(); });
  const phases: string[] = [];
  vi.spyOn(probes, "macProbe").mockReturnValue(mode === "unsupported" ? undefined : request => {
    phases.push(request.phase + "@" + request.sha + ":" + request.names.join(","));
    const passed = mode !== "failed";
    return { requestDigest: digestOf(request), exit: passed ? 0 : 1, assertions: request.names.map(name => ({name,passed})) };
  });
  if (mode === "controlled") {
    onTestFinished(() => setFaultHook(undefined));
    setFaultHook(step => { if (step === "evidence:intent") throw Error("interrupted"); });
  }
  let running = runTeam({ project, runDir, task, evidenceLease, soloAgent: "lead", invoker: async input => {
    const state = loadRunState(runDir);
    const stage = workflowStage(state.workflow!);
    if (mode === "changed") {
      const cwd = input.workspace?.dir ?? env.repo;
      write(join(cwd, "src/a"), "abc\nextra\n");
      git(cwd, "commit", "-am", "changed");
    }
    const nonce = state.verify_done!.nonce;
    const rows = [{ nonce, id: "AC-01", method: "observation", expected: "abc", actual: "abc", ref: "obs.AC-01", status: "PASS" },
      { nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" }];
    write(join(outboxDir(input.project, input.agent.name), stage + ".md"),
      "---\ntype: done\nsubject: Stage\noutcome: completed\n---\n" + FULL_DONE +
      "\n## Workflow evidence\nStage: " + stage + "\nStatus: pass\nFINDINGS {\"facts\":[\"obs.AC-01\"],\"hypotheses\":[]}\n## Verify done\n" + JSON.stringify(rows) + "\n");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  } });
  if (!offline && mode !== "controlled") {
    if (mode === "changed") {
      await running;
      expect(loadRunState(runDir).end_reason).toBe("max_rounds");
    } else await expect(running).rejects.toThrow(/machine|oracle|isolation/i);
    if (mode === "failed") expect(phases).toEqual(["machine@"+base+":case.json"]);
    if (mode !== "failed") expect(phases).toEqual([]);
    expect(loadRunState(runDir).verify_done!.snapshotId).toBeUndefined();
    return;
  }
  if (!offline) {
    await expect(running).rejects.toThrow("interrupted");
    setFaultHook(undefined);
    running = runTeam({ project, runDir, evidenceLease, resume: loadRunState(runDir),
      invoker: async () => { throw Error("Unexpected wake"); } });
  }
  expect((await running).outcome).toBe("completed");
  const marker = loadRunState(runDir).verify_done!;
  const snapshot = () => readSnapshot(fs.realpathSync(runDir), marker);
  expect(snapshot().binding.data.sourceSha).toBe(base);
  expect(phases).toEqual(["machine@" + base + ":" + cases.map(id => "case." + id).join(",")]);
  const file = join(runDir, "evidence-probes-1.json");
  if (offline) {
    const root = fs.realpathSync(runDir);
    const journal = join(root, "evidence-journal-1.json");
    const original = fs.readFileSync(file, "utf8");
    const saved = fs.readFileSync(journal, "utf8");
    const intact = (label: string) => expect.soft(replay(root), label).toMatchObject({
      status: "PASS", sourceSha: base, blockers: [], matrix: { mandatory: "PASS" },
    });
    intact("intact machine archive");
    const proof = JSON.parse(original);
    expect(proof.plan.cases).toEqual(cases);
    proof.plan.cases.reverse();
    for (const { request, result } of proof.receipts) {
      request.names.reverse();
      result.assertions.reverse();
      result.requestDigest = digestOf(request);
    }
    const reversed = JSON.stringify(proof);
    const { checksum, ...payload } = JSON.parse(saved);
    expect(checksum).toBe(digestOf(payload));
    expect(payload.receipts[0].probePin).toBe(digestOf(original));
    payload.receipts[0].probePin = digestOf(reversed);
    const changedJournal = JSON.stringify({ ...payload, checksum: digestOf(payload) });
    const { policy, binding } = snapshot();
    expect(probes.replayProbes(policy, binding, reversed, digestOf(reversed))).toBe(true);
    for (const [label, bytes, log] of [
      ["missing", undefined, saved],
      ["altered bytes", original + " ", saved],
      ["substituted proof", reversed, saved],
      // Consistent receipts and pin, but the task still requires json before csv.
      ["case order", reversed, changedJournal],
    ] as const) {
      try {
        if (bytes === undefined) fs.unlinkSync(file);
        else fs.writeFileSync(file, bytes);
        fs.writeFileSync(journal, log);
        expect.soft(replay(root).status, label).toBe("BLOCKED");
      } finally {
        fs.writeFileSync(file, original);
        fs.writeFileSync(journal, saved);
      }
      intact("restored after " + label);
    }
    expect(phases).toEqual(["machine@" + base + ":case.json,case.csv"]);
    return;
  }
  fs.appendFileSync(file, " ");
  expect(snapshot).toThrow();
  fs.unlinkSync(file);
  expect(snapshot).toThrow();
});
