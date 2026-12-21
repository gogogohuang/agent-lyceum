import { realpathSync } from "node:fs";
import { join } from "node:path";
import { runTeam } from "../../../src/dispatcher.js";
import { outboxDir } from "../../../src/policy.js";
import { acquireProjectLock } from "../../../src/project-lock.js";
import { loadRunState } from "../../../src/run-store.js";
import { workflowStage } from "../../../src/solo-workflow.js";
import { FULL_DONE, git, initGitRepo, makeEnv, registerReviewer, write } from "../../helpers.js";

/** Real disposable archive with a scripted author. Caller must register cleanup. */
export async function historicalInvestigation(configured = false, reviewed = false) {
  const env = makeEnv();
  try {
    initGitRepo(env.repo, { "src/a": "one\n" });
    const sha = git(env.repo, "rev-parse", "HEAD").trim();
    if (reviewed) registerReviewer(env, "other");
    const base = env.project();
    const project = { ...base,
      agents: { ...base.agents, lead: { ...base.agents.lead!, runtime: "codex" as const } },
      verify: configured ? {
      max_rejections: 1, bind_task: false, cross_runtime: false,
      commands: [{ name: "unit", run: "exit 0", timeout_sec: 5 }],
    } : undefined, pipeline: { enabled: true, maxReviewRounds: 2, reviewer: reviewed ? "other" : undefined } };
    const runDir = join(project.paths.runs, "historical");
    const task = `---
workflow: ${reviewed ? "feature" : "investigate"}
verify_done: {version: 1, kind: ${reviewed ? "implementation" : "investigation"}, scope: [src], checks: [], risks: [], fixtures: []}
---
Inspect source
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"one"}
`;
    const copyPath = join(runDir, "task.md");
    write(copyPath, task);
    const evidenceLease = acquireProjectLock(project.paths.root, "historical");
    try {
      await runTeam({
        project, runDir, evidenceLease, soloAgent: "lead", log: () => {},
        task: { source: "file", content: task, copyPath, bytes: Buffer.byteLength(task), inline: true },
        invoker: async (input) => {
          const state = loadRunState(runDir);
          const stage = workflowStage(state.workflow!);
          if (stage === "implementation") write(join(input.workspace?.root ?? input.project.dir, "src/b"), "two");
          const row = {
            nonce: state.verify_done?.nonce, id: "AC-01", method: "observation",
            expected: "one", actual: "one", ref: "obs.AC-01", status: "PASS",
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
Observed src/a:1 at ${sha} in ${env.repo} within src: one
## Verify done
${JSON.stringify(configured ? [row, { nonce: row.nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" }] : [row])}
`);
          return { ok: true, text: "", exitCode: 0, timedOut: false };
        },
      });
    } finally {
      evidenceLease.release();
    }
    return { dir: realpathSync(runDir), task, sha, cleanup: () => env.cleanup() };
  } catch (error) {
    env.cleanup();
    throw error;
  }
}
