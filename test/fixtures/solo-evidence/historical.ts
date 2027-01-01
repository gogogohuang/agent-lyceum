import "../../native-git.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { runTeam } from "../../../src/dispatcher.js";
import { outboxDir } from "../../../src/policy.js";
import { acquireProjectLock } from "../../../src/project-lock.js";
import { digestOf } from "../../../src/review-evidence.js";
import { submitReview } from "../../../src/review-submit.js";
import { loadRunState } from "../../../src/run-store.js";
import * as probes from "../../../src/solo-evidence-probes.js";
import { runPipelineReview } from "../../../src/solo-pipeline-run.js";
import { workflowStage } from "../../../src/solo-workflow.js";
import { prepareTask } from "../../../src/task.js";
import { FULL_DONE, git, initGitRepo, makeEnv, registerReviewer, write } from "../../helpers.js";

/** Real disposable archive with a scripted author. Caller must register cleanup. */
export async function historicalInvestigation(configured = false, reviewed = false, checkOverlay = false) {
  const env = makeEnv();
  try {
    const fixture = JSON.stringify({
      version: 1, overlay: [{ path: "test/check", content: "fixed\n" }],
      oracle: { unit: { pass: "ok", fail: "bad" }, "risk.api": { pass: "ok", fail: "bad" } },
      cases: [], findings: [],
    });
    const pin = createHash("sha256").update(fixture).digest("hex");
    initGitRepo(env.repo, { "src/a": "one\n", ...(reviewed ? { "solo-probes.json": fixture } : {}) });
    const sha = git(env.repo, "rev-parse", "HEAD");
    if (reviewed) registerReviewer(env, "other-reviewer");
    // The offline planner fixture binds the original exit-only command.
    const command = checkOverlay
      ? '[ ! -f test/check ] && exit 0; read x < src/a && read y < test/check && [ "$x" = "$y" ] && printf ok || { printf bad; exit 1; }'
      : "exit 0";
    env.editProjectYaml(s => s.replace("  lead:\n", "  lead:\n    runtime: codex\n") +
      `\nsolo: {pipeline: {enabled: true${reviewed ? ", reviewer: other-reviewer" : ""}}}\n` +
      (configured ? `verify:\n  commands: [{name: unit, run: '${command}', timeout_sec: 5}]\n` : ""));
    const project = env.project();
    const expected = reviewed ? "fixed" : "one";
    const runDir = join(project.paths.runs, "historical");
    const task = `---
workflow: ${reviewed ? "feature" : "investigate"}
verify_done: {version: 1, kind: ${reviewed ? "implementation" : "investigation"}, scope: [src], ${reviewed ? `checks: [unit], risks: [api], fixtures: [probes:${pin}]` : "checks: [], risks: [], fixtures: []"}}
---
Inspect source
## Review policy
cross_runtime: inherit
source: task
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"${expected}"}
`;
    const prepared = prepareTask({ text: task, cwd: env.repo, runDir, evidenceChecks: configured ? ["unit"] : [] });
    const evidenceLease = acquireProjectLock(project.paths.root, "historical");
    const phases: string[] = [];
    const seam = reviewed ? vi.spyOn(probes, "macProbe").mockImplementation((repo, overlay, oracle) => (request, check) => {
      phases.push(request.phase + "@" + request.sha);
      const source = git(repo, "show", request.sha + ":src/a");
      let passed = source === expected;
      if (checkOverlay) {
        const cwd = join(env.home, "fixture-" + request.seq);
        write(join(cwd, "src/a"), source + "\n");
        for (const file of overlay) write(join(cwd, file.path), file.content);
        const result = spawnSync("/bin/sh", ["-c", check.run], { cwd, encoding: "utf8", timeout: 5000 });
        passed = result.status === 0;
        if (result.status !== (passed ? 0 : 1) ||
            result.stdout !== request.names.map(name => oracle[name]![passed ? "pass" : "fail"]).join(""))
          throw Error("Unexpected probe output");
      }
      return { requestDigest: digestOf(request), exit: passed ? 0 : 1,
        assertions: request.names.map(name => ({ name, passed })) };
    }) : undefined;
    try {
      await runTeam({
        project, runDir, evidenceLease, soloAgent: "lead", log: () => {}, task: prepared,
        invoker: async (input) => {
          const state = loadRunState(runDir);
          const stage = workflowStage(state.workflow!);
          if (stage === "implementation") {
            const cwd = input.workspace?.dir ?? env.repo;
            write(join(cwd, "src/a"), "fixed\n");
            git(cwd, "commit", "-am", "fix");
          }
          const row = {
            nonce: state.verify_done?.nonce, id: "AC-01", method: "observation",
            expected, actual: expected, ref: "obs.AC-01", status: "PASS",
          };
          write(join(outboxDir(input.project, input.agent.name), stage + ".md"),
            `---
type: done
subject: Stage
outcome: completed
---
${FULL_DONE}
## Workflow evidence
Stage: ${stage}
Status: pass
${reviewed ? "Implement API change" : `Observed src/a:1 at ${sha} in ${realpathSync(env.repo)} within src: one`}
## Verify done
${JSON.stringify(configured ? [row, { nonce: row.nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" }] : [row])}
`);
          return { ok: true, text: "", exitCode: 0, timedOut: false };
        },
      });
    } finally {
      seam?.mockRestore();
      evidenceLease.release();
    }
    const review = () => runPipelineReview({
      home: env.home, project: "demo", implRunId: "historical", runDir, maxRounds: 2, reviewer: "other-reviewer",
      record() {}, followup: async () => { throw Error("Unexpected fix"); },
      submit: opts => submitReview({ ...opts, invoker: async ({ userPrompt }) => {
        const target = JSON.parse(/Review target JSON: (.+)/.exec(userPrompt)![1]!);
        const checks = target.required.map((id: string) => ({ id, result: "pass", ref: "verify:1" }));
        const text = "REVIEW_EVIDENCE: " + JSON.stringify({ ...target, checks, findings: [] }) + "\nREVIEW_VERDICT: pass";
        return { ok: true, text, exitCode: 0, timedOut: false };
      } }),
    });
    return { env, dir: realpathSync(runDir), task, sha, phases, review, cleanup: () => env.cleanup() };
  } catch (error) {
    env.cleanup();
    throw error;
  }
}
