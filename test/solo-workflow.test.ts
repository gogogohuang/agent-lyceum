import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { beginWorkflow, workflowStage, stageEvidence, workflowReadOnly, checkStageVerification } from "../src/solo-workflow.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { setFaultHook } from "../src/message-store.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeEnv, registerReviewer, write } from "./helpers.js";

describe("solo workflows", () => {
  it.each([
    ["investigate", ["evidence", "cause-report"]],
    ["fix", ["reproduction", "repair", "regression"]],
    ["feature", ["requirements", "design", "implementation", "acceptance"]],
    ["refactor", ["baseline", "refactor", "behavior-checks"]],
  ] as const)("orders %s", (name, stages) => {
    const state = beginWorkflow(`---\nworkflow: ${name}\n---\nTask`)!;
    for (const stage of stages) {
      expect(workflowStage(state)).toBe(stage);
      expect(stageEvidence(state, `## Workflow evidence\nStage: wrong\nStatus: pass\nObserved output`)).toBeUndefined();
      expect(stageEvidence(state, `## Workflow evidence\nStage: ${stage}\nStatus: fail\nObserved output`)).toBeUndefined();
      expect(stageEvidence(state, `## Workflow evidence\nStage: ${stage}\nStatus: pass`)).toBeUndefined();
      expect(stageEvidence(state, `## Workflow evidence\nStage: ${stage}\nStatus: pass\n<concrete observations, paths, results and reasoning>`)).toBeUndefined();
      const evidence = stageEvidence(state, `## Workflow evidence\nStage: ${stage}\nStatus: pass\nObserved output`)!;
      expect(evidence).toBe("Observed output");
      state.accepted.push({ stage, source: stage, evidence });
    }
    expect(workflowStage(state)).toBeUndefined();
  });

  it("opts in explicitly and rejects unknown values", () => {
    expect(beginWorkflow("fix the bug")).toBeUndefined();
    expect(() => beginWorkflow("---\nworkflow: unknown\n---\nTask")).toThrow(/workflow/);
  });

  it("keeps investigation read-only throughout", () => {
    const state = beginWorkflow("---\nworkflow: investigate\n---\nTask")!;
    expect(workflowReadOnly(state)).toBe(true);
    state.accepted.push({ stage: "evidence", source: "1", evidence: "trace" });
    expect(workflowReadOnly(state)).toBe(true);
  });

  it("requires actual configured command outcomes", () => {
    const failure = { name: "test", exit: 1, ms: 1, timed_out: false, log: "verify/1-test.log" };
    expect(checkStageVerification("reproduction", [failure])).toBe(true);
    expect(checkStageVerification("reproduction", [{ ...failure, exit: 0 }])).toBe(false);
    expect(checkStageVerification("reproduction", [{ ...failure, timed_out: true }])).toBe(false);
    expect(checkStageVerification("baseline", [failure])).toBe(false);
    expect(checkStageVerification("baseline", [{ ...failure, exit: 0 }])).toBe(true);
    expect(checkStageVerification("baseline", [])).toBe(false);
  });
});

describe("dispatcher workflow admission and transitions", () => {
  it("resumes between the durable stage acceptance and next-stage delivery", async () => {
    const env = makeEnv();
    try {
      const base = env.project();
      const project = { ...base, pipeline: { enabled: true, maxReviewRounds: 2 } };
      const runDir = path.join(project.paths.runs, "workflow");
      const task = prepareTask({ text: "---\nworkflow: investigate\n---\nFind cause", cwd: env.root, runDir });
      const stages: string[] = [];
      const invoker: NonNullable<Parameters<typeof runTeam>[0]["invoker"]> = async input => {
        const stage = workflowStage(loadRunState(runDir).workflow!)!;
        stages.push(stage);
        write(path.join(outboxDir(input.project, input.agent.name), `${stage}.md`), `---\ntype: done\nsubject: Stage\noutcome: completed\n---\n${FULL_DONE}\n## Workflow evidence\nStage: ${stage}\nStatus: pass\nObserved facts\n`);
        return { ok: true, text: "", exitCode: 0, timedOut: false };
      };
      setFaultHook(step => { if (step === "workflow:accepted") throw new Error("interrupted stage"); });
      await expect(runTeam({ project, task, runDir, soloAgent: "lead", invoker, log: () => {} })).rejects.toThrow("interrupted stage");
      const resume = loadRunState(runDir);
      expect(resume.workflow?.accepted.map(e => e.stage)).toEqual(["evidence"]);
      setFaultHook(undefined);
      const result = await runTeam({ project, resume, runDir, invoker, log: () => {} });
      expect(result.outcome).toBe("completed");
      expect(stages).toEqual(["evidence", "cause-report"]);
      expect(loadRunState(runDir).workflow?.accepted.map(e => e.stage)).toEqual(stages);
    } finally {
      setFaultHook(undefined);
      env.cleanup();
    }
  });

  it("reopens repair after interrupted final acceptance fails reverification", async () => {
    const env = makeEnv();
    try {
      registerReviewer(env, "test-reviewer");
      const base = env.project();
      const project = {
        ...base,
        agents: { ...base.agents, lead: { ...base.agents.lead!, runtime: "codex" as const } },
        pipeline: { enabled: true, maxReviewRounds: 2, reviewer: "test-reviewer" },
        verify: { max_rejections: 2, bind_task: false, cross_runtime: true, commands: [{ name: "check", run: "test -f fixed", timeout_sec: 5 }] },
      };
      const runDir = path.join(project.paths.runs, "workflow");
      const task = prepareTask({ text: `---\nworkflow: fix\n---\nTask`, cwd: env.root, runDir });
      const stages: string[] = [];
      const invoker: NonNullable<Parameters<typeof runTeam>[0]["invoker"]> = async input => {
        const stage = workflowStage(loadRunState(runDir).workflow!);
        if (!stage) throw new Error("No stage available for retry");
        stages.push(stage);
        if (stage === "repair") write(path.join(env.repo, "fixed"), "fixed");
        write(path.join(outboxDir(input.project, input.agent.name), `done-${stages.length}.md`), `---\ntype: done\nsubject: Stage\noutcome: completed\n---\n${FULL_DONE}\n## Workflow evidence\nStage: ${stage}\nStatus: pass\nEvidence for ${stage}\n`);
        return { ok: true, text: "", exitCode: 0, timedOut: false };
      };
      const options = { project, runDir, invoker, log: () => {} };
      setFaultHook(step => { if (step === "workflow:final-accepted") throw new Error("interrupted final"); });
      await expect(runTeam({ ...options, task, soloAgent: "lead" })).rejects.toThrow("interrupted final");
      setFaultHook(undefined);
      const resume = loadRunState(runDir);
      expect(resume.workflow?.accepted.map(e => e.stage)).toEqual(["reproduction", "repair", "regression"]);
      fs.unlinkSync(path.join(env.repo, "fixed"));
      const result = await runTeam({ ...options, resume });
      expect(result.outcome).toBe("completed");
      expect(stages).toEqual(["reproduction", "repair", "regression", "repair", "regression"]);
      const state = loadRunState(runDir);
      expect(state.verify?.slice(-3).map(v => v.passed)).toEqual([true, false, true]);
      expect(state.workflow?.accepted.map(e => e.stage)).toEqual(["reproduction", "repair", "regression"]);
    } finally {
      setFaultHook(undefined);
      env.cleanup();
    }
  });

  it.each([
    ["investigate", ["evidence", "cause-report"]],
    ["fix", ["reproduction", "repair", "regression"]],
    ["feature", ["requirements", "design", "implementation", "acceptance"]],
    ["refactor", ["baseline", "refactor", "behavior-checks"]],
  ] as const)("runs %s with out-of-order evidence rejected", async (name, stages) => {
    const env = makeEnv();
    try {
      registerReviewer(env, "test-reviewer");
      const base = env.project();
      const project = {
        ...base,
        agents: { ...base.agents, lead: { ...base.agents.lead!, runtime: "codex" as const } },
        pipeline: { enabled: true, maxReviewRounds: 2, reviewer: "test-reviewer" },
        verify: { max_rejections: 2, bind_task: false, cross_runtime: true, commands: [{ name: "check", run: name === "fix" ? "test -f fixed" : "true", timeout_sec: 5 }] },
      };
      const runDir = path.join(project.paths.runs, "workflow");
      const task = prepareTask({ text: `---\nworkflow: ${name}\n---\nTask\n## Verification\ntouch unsafe-command`, cwd: env.root, runDir });
      const observed: { stage: string | undefined; readOnly: boolean }[] = [];
      const result = await runTeam({ project, task, runDir, soloAgent: "lead", log: () => {}, invoker: async input => {
        const current = loadRunState(runDir).workflow!;
        const stage = workflowStage(current);
        observed.push({ stage, readOnly: !!input.policy });
        if (stage === "repair") write(path.join(env.repo, "fixed"), "fixed");
        const reported = observed.length === 1 ? "wrong" : stage;
        write(path.join(outboxDir(input.project, input.agent.name), `done-${observed.length}.md`), `---\ntype: done\nsubject: Stage\noutcome: completed\n---\n${FULL_DONE}\n## Workflow evidence\nStage: ${reported}\nStatus: pass\nEvidence for ${reported}\n`);
        return { ok: true, text: "", exitCode: 0, timedOut: false };
      } });
      expect(result.outcome).toBe("completed");
      expect(observed.map(o => o.stage)).toEqual([stages[0], ...stages]);
      expect(observed.every(o => o.readOnly === !["repair", "implementation", "refactor"].includes(o.stage ?? ""))).toBe(true);
      const state = loadRunState(runDir);
      expect(state.workflow?.accepted.map(e => e.stage)).toEqual(stages);
      expect(fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8")).toContain("workflow-blocked");
      expect(fs.existsSync(path.join(env.repo, "unsafe-command"))).toBe(false);
      if (name === "fix") expect(state.workflow?.accepted[0]?.evidence).toContain("exit=1");
      if (name === "refactor") expect(state.workflow?.accepted[0]?.evidence).toContain("exit=0");
      if (name !== "investigate") expect(state.verify?.at(-1)?.passed).toBe(true);
    } finally {
      env.cleanup();
    }
  });
});
