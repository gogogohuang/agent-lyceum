import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir, proposalsDir, recordsDir } from "../src/policy.js";
import { loadRunState, newRunState, saveRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
const CANCELLED: WakeResult = { ok: false, text: "", exitCode: null, timedOut: false, cancelled: true };
const mail = (project: Parameters<typeof outboxDir>[0], from: string, to: string, type: string, subject: string) =>
  write(
    path.join(outboxDir(project, from), `${subject.replace(/\W+/g, "-")}.md`),
    `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}---\n\n${type === "done" ? FULL_DONE : "## Goal\nx\n\n## Acceptance criteria\n- \`npm test\`\n\n## Scope\nx\n\n## Upstream\nNone\n"}\n`,
  );

function setup() {
  env = makeEnv();
  const project = env.project();
  const runDir = path.join(project.paths.runs, "run-solo");
  return { project, runDir, task: prepareTask({ text: "clarify the login story", cwd: env.root, runDir }) };
}

describe("runTeam with soloAgent", () => {
  it("creates the proposals directory for the agent and reverts its write to the records (spec 30)", async () => {
    const { project, runDir, task } = setup();
    const rec = path.join(recordsDir(project), "lessons", "sneaky.md");
    const invoker: Invoker = async (i) => {
      expect(fs.statSync(proposalsDir(i.project)).isDirectory()).toBe(true);
      write(rec, "---\nstatus: active\ndate: 2026-11-23\ntitle: T\n---\nx\n");
      mail(i.project, "fe-member", "fe-member", "done", "all done");
      return OK;
    };
    await runTeam({ project, task, runDir, soloAgent: "fe-member", invoker, log: () => {} });
    expect(fs.existsSync(rec)).toBe(false);
  });

  it("wakes only that agent, gives it a solo prompt, and ends on its done", async () => {
    const { project, runDir, task } = setup();
    const woken: string[] = [];
    let system = "";
    let agentSeen: { canMessage: unknown; canAskUser: boolean; canEditAgentMd: boolean } | undefined;
    const invoker: Invoker = async (i) => {
      woken.push(i.agent.name);
      system = i.systemPrompt;
      agentSeen = i.agent;
      mail(i.project, "fe-member", "fe-member", "done", "all done");
      return OK;
    };
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", invoker, log: () => {} });
    expect(woken).toEqual(["fe-member"]);
    expect(s.endReason).toBe("done");
    expect(s.outcome).toBe("completed");
    expect(system).toMatch(/working alone/);
    expect(agentSeen).toMatchObject({ canMessage: [], canAskUser: false, canEditAgentMd: false });
    expect(loadRunState(runDir).solo_agent).toBe("fe-member");
  });

  it("also works when the chosen agent is the project's own lead", async () => {
    const { project, runDir, task } = setup();
    const woken: string[] = [];
    let agentSeen: { canMessage: unknown; canAskUser: boolean; canEditAgentMd: boolean } | undefined;
    const invoker: Invoker = async (i) => {
      woken.push(i.agent.name);
      agentSeen = i.agent;
      mail(i.project, "lead", "lead", "done", "all done");
      return OK;
    };
    const s = await runTeam({ project, task, runDir, soloAgent: "lead", invoker, log: () => {} });
    expect(woken).toEqual(["lead"]);
    expect(agentSeen).toMatchObject({ canMessage: [], canAskUser: false, canEditAgentMd: false });
    expect(s.endReason).toBe("done");
  });

  it("lets the solo agent write: its wake has no coordinate policy", async () => {
    const { project, runDir, task } = setup();
    const invoker: Invoker = async (i) => {
      expect(i.policy).toBeUndefined();
      mail(i.project, "lead", "lead", "done", "all done");
      return OK;
    };
    const s = await runTeam({ project, task, runDir, soloAgent: "lead", invoker, log: () => {} });
    expect(s.endReason).toBe("done");
  });

  it("never wakes anyone else, even when the solo agent tries to mail the lead", async () => {
    const { project, runDir, task } = setup();
    const woken: string[] = [];
    const invoker: Invoker = async (i) => {
      woken.push(i.agent.name);
      if (woken.length === 1) mail(i.project, "fe-member", "lead", "task", "hand over");
      else mail(i.project, "fe-member", "fe-member", "done", "all done");
      return OK;
    };
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", invoker, log: () => {} });
    expect(new Set(woken)).toEqual(new Set(["fe-member"]));
    expect(s.endReason).toBe("done");
  });

  it("a resumed run stays solo even when the caller does not say so", async () => {
    const { project, runDir, task } = setup();
    const ac = new AbortController();
    const first: Invoker = (i) =>
      new Promise((resolve) => {
        setTimeout(() => ac.abort(), 20);
        i.signal!.addEventListener("abort", () => resolve(CANCELLED));
      });
    const s1 = await runTeam({ project, task, runDir, soloAgent: "fe-member", invoker: first, signal: ac.signal, log: () => {} });
    expect(s1.endReason).toBe("cancelled");

    const woken: string[] = [];
    const s2 = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        woken.push(i.agent.name);
        mail(i.project, "fe-member", "fe-member", "done", "all done");
        return OK;
      },
      log: () => {},
    });
    expect(woken).toEqual(["fe-member"]);
    expect(s2.endReason).toBe("done");
    expect(fs.existsSync(path.join(runDir, "result.md"))).toBe(true);
  });

  it("refuses to resume a team run after the project shrinks to one agent", async () => {
    const { project, runDir } = setup();
    const old = newRunState({ run_id: path.basename(runDir), project: project.name });
    saveRunState(runDir, old);
    const stateFile = path.join(runDir, "state.json");
    const before = fs.readFileSync(stateFile, "utf8");
    const files = fs.readdirSync(runDir).sort();
    env.editProjectYaml((text) => text.replace(/ {2}fe-member:[\s\S]*$/, ""));

    let woke = false;
    await expect(runTeam({ project: env.project(), resume: loadRunState(runDir), runDir, log: () => {}, invoker: async () => {
      woke = true;
      return OK;
    } })).rejects.toThrow(/started as a team run.*now has only one agent/i);
    expect(woke).toBe(false);
    expect(fs.readFileSync(stateFile, "utf8")).toBe(before);
    expect(fs.readdirSync(runDir).sort()).toEqual(files);
  });

  it("refuses an agent that is not a member of the project, before writing anything", async () => {
    const { project, runDir, task } = setup();
    await expect(runTeam({ project, task, runDir, soloAgent: "nobody", invoker: async () => OK, log: () => {} })).rejects.toThrow(/not a member/);
    expect(fs.existsSync(path.join(runDir, "state.json"))).toBe(false);
  });
});

describe("automatic Solo runs", () => {
  it("restores the original Solo owner after cancellation even if a teammate was added", async () => {
    env = makeEnv();
    const team = env.project();
    const project = { ...team, agents: { lead: team.agents.lead! } };
    const runDir = path.join(project.paths.runs, "automatic-solo");
    const task = prepareTask({ text: "Implement the task", cwd: env.root, runDir });
    const ac = new AbortController();
    const first = await runTeam({ project, task, runDir, signal: ac.signal, log: () => {}, invoker: async (i) => {
      expect(i.systemPrompt).toMatch(/working alone/);
      ac.abort();
      return CANCELLED;
    } });
    expect(first.endReason).toBe("cancelled");
    const resume = loadRunState(runDir);
    expect(resume.solo_agent).toBe("lead");
    const rec = path.join(recordsDir(team), "lessons", "unauthorized.md");
    const second = await runTeam({ project: team, resume, runDir, log: () => {}, invoker: async (i) => {
      expect(i.agent.name).toBe("lead");
      expect(i.policy).toBeUndefined();
      write(rec, "unauthorized\n");
      mail(i.project, "lead", "lead", "done", "all done");
      return OK;
    } });
    expect(second.outcome).toBe("completed");
    expect(fs.existsSync(rec)).toBe(false);
  });
});

describe("runTeam with soloAgent and the pipeline", () => {
  it("does not open a pull request: the delivery is reviewed first", async () => {
    const { project, runDir, task } = setup();
    project.solo = "run";
    project.pipeline = { enabled: true, maxReviewRounds: 2 };
    const invoker: Invoker = async (i) => {
      write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\nto: fe-member\ntype: done\nsubject: bye\noutcome: completed\nopen_pr: true\n---\n\n${FULL_DONE}\n`);
      return OK;
    };
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", invoker, log: () => {} });
    expect(s.pr).toMatchObject({ status: "skipped", reason: expect.stringMatching(/solo pipeline reviews the delivery first/) });
  });
});

