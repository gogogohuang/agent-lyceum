import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { assemble } from "../src/assemble.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir, proposalsDir, readOnlyPolicy, recordsDir } from "../src/policy.js";
import { loadRunState, newRunState, saveRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { retrieveMemoryDefault, setRetrieveMemoryForTest } from "../src/memory-retrieval.js";
import { FULL_DONE, initGitRepo, makeEnv, makeMemoryEnv, plainMemorySnapshot, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => {
  setRetrieveMemoryForTest(undefined);
  env?.cleanup();
});

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
const CANCELLED: WakeResult = { ok: false, text: "", exitCode: null, timedOut: false, cancelled: true };
const mail = (project: Parameters<typeof outboxDir>[0], from: string, to: string, type: string, subject: string, flags = "") =>
  write(
    path.join(outboxDir(project, from), `${subject.replace(/\W+/g, "-")}.md`),
    `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${flags}${type === "done" ? "outcome: completed\n" : ""}---\n\n${type === "done" ? FULL_DONE : "## Goal\nx\n\n## Acceptance criteria\n- `npm test`\n\n## Scope\nx\n\n## Upstream\nNone\n"}\n`,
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

  it.each([true, false])("keeps the original mode and owner after changing the default (team=%s)", async team => {
    const { project, runDir, task } = setup();
    if (team) initGitRepo(env.repo);
    project.defaultSoloAgent = "fe-member";
    const owner = team ? "lead" : "fe-member";
    const invoker: Invoker = async i => {
      mail(i.project, owner, owner, "done", "finished");
      return OK;
    };
    const options = { project, runDir, invoker, log: () => {} };
    await runTeam({ ...options, task, team });
    const resume = loadRunState(runDir);
    expect(resume.solo_agent).toBe(team ? undefined : owner);
    expect(resume.end_reason).toBe("done");
    project.defaultSoloAgent = "qa-member";
    await runTeam({ ...options, resume, followup: { text: "check again" } });
    expect(loadRunState(runDir).wakes.map(w => w.agent)).toEqual([owner, owner]);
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


it.each([
  ["修復前端 API 測試", "前端元件", "後端 API 測試", "one"],
  ["Fix backend API tests", "Backend services", "Frontend API tests", "one"],
  ["Fix frontend API tests", "Frontend components", "Backend API tests", "one"],
  ["Fix backend API tests", "Translation tools", "Frontend API tests", undefined],
  ["Fix backend API tests", "Backend services", "Backend storage", undefined],
])("matches a clear domain conservatively: %s / %s / %s", (taskText, first, second, expected) => {
  env = makeMemoryEnv();
  const candidates = [first, second].map((text, index) => {
    const name = index ? "two" : "one";
    const dir = path.join(env.root, name);
    const descriptionFile = path.join(dir, "AGENT.md");
    write(descriptionFile, text);
    return { name, dir, descriptionFile, memory: 0 };
  });
  expect(assemble({ taskText, round: 1, candidates, instructionFiles: [] }).persona?.name).toBe(expected);
});

it.each(["read_only", "investigate", "configured", "roster", "tidy", "review"])("limits Team skill delivery and retains read-only policy (%s)", async (mode) => {
  env = makeMemoryEnv();
  if (mode === "roster") env.editProjectYaml((text) => text + "\nreviewers:\n  qa-member: {}\n");
  const project = env.project();
  if (mode === "configured") project.pipeline.reviewer = "qa-member";
  write(path.join(path.dirname(project.agents["qa-member"]!.agentMd), "persona.yaml"), "skills: [contract]");
  for (const name of ["contract", "extra"]) write(path.join(project.paths.skillsDir, name, "SKILL.md"), `action-${name}`);
  write(path.join(project.paths.skillsDir, "checklist/SKILL.md"),
    `---\nlyceum:\n  keywords: [${mode === "read_only" ? "tail keyword" : "Inspect API"}]\n---\naction-checklist`);
  const runDir = path.join(project.paths.runs, "team");
  const target = mode === "review" ? `review_base: ${"a".repeat(40)}\nreview_head: ${"b".repeat(40)}\n` : "";
  const tail = mode === "read_only" ? "\n" + "line\n".repeat(14000) + "tail keyword" : "";
  const task = prepareTask({ text: `---\nskills: [extra]\n${target}---\nInspect API${tail}`, cwd: env.root, runDir });
  const ac = new AbortController();
  const prompts: string[] = [];
  let policy: unknown, expected: unknown;
  const invoker: Invoker = async (i) => {
    prompts.push(i.systemPrompt + "\n" + i.userPrompt);
    if (i.agent.name === "lead") {
      mail(i.project, "lead", "qa-member", "task", "Inspect API", mode === "investigate" ? "playbook: investigate\n" : "read_only: true\n");
      return OK;
    }
    policy = i.policy;
    expected = readOnlyPolicy(i.project, i.agent);
    ac.abort();
    return CANCELLED;
  };
  await runTeam({ project, task, runDir, tidy: mode === "tidy", signal: ac.signal, invoker, log: () => {} });
  expect(prompts).toHaveLength(2);
  expect(policy).toBeDefined();
  expect(policy).toEqual(expected);
  for (const action of ["action-contract", "action-extra", "action-checklist"]) {
    expect(prompts[0]).not.toContain(action);
    expect(prompts[1]!.includes(action)).toBe(mode === "read_only" || mode === "investigate");
  }
});

it.each(["sparse", "conflict", "project", "global", "custom", "audit", "self", "switch", "common", "weak", "long", "global-skill", "unset", "off"])("shares role instructions, relevant memory and a skill step across Solo and assigned Team wakes (%s)", async (source) => {
  env = makeMemoryEnv();
  if (source !== "global") {
    const dir = source === "custom" ? "roles" : "agents";
    env.editProjectYaml((text) => text.replace(/ {2}(fe-member|qa-member):\n/g, `  $1:\n    agent_md: ${dir}/$1/AGENT.md\n`));
  }
  if (source === "audit") env.editProjectYaml((t) => t + "\nreviewers:\n  audit: {}\n");
  const project = env.project();
  if (source !== "unset") project.dispatcher.memory_retrieval = { enabled: source !== "off" };
  const executor = source === "self" ? "qa-member" : ["switch", "common", "weak", "long"].includes(source) ? "fe-member" : "lead";
  const { agentsDir, skillsDir } = project.paths;
  const conflict = source === "conflict";
  const role = source === "sparse" ? "負責後端服務與資料庫。" : "# Service engineer\n維護後端 API、資料庫和整合測試。";
  const taskText = "修復後端 API 測試" + (source === "long" ? "，確保登入失敗時應回傳 HTTP 401" : "");
  if (source === "common") {
    project.pipeline.commonAgent = { runtime: "codex" };
    for (const name of ["fix", "investigate", "feature", "refactor"]) write(path.join(env.home, "playbooks", name, "PLAYBOOK.md"), name);
  }
  if (source === "weak") {
    const mobile = path.join(env.config, "agents", "mobile");
    write(path.join(mobile, "AGENT.md"), "Mobile applications");
    write(path.join(mobile, "persona.yaml"), "keywords: [api, ios, android, mobile]");
  }
  write(project.agents["qa-member"]!.agentMd, role);
  if (source === "custom") {
    write(path.join(path.dirname(project.agents["qa-member"]!.agentMd), "persona.yaml"), "skills: [integration, missing-step]");
  }
  if (source === "audit") {
    project.pipeline.reviewer = "code-reviewer";
    write(path.join(agentsDir, "audit", "AGENT.md"), "審查後端 API 測試");
    write(path.join(project.paths.root, "memory", "audit", "notes.md"), "後端 API 測試 review notes");
  }
  write(path.join(agentsDir, "api-reviewer", "AGENT.md"), role);
  write(path.join(env.config, "agents", "unregistered", "AGENT.md"), role);
  write(project.agents["fe-member"]!.agentMd, "# UI engineer\n負責前端 API 模擬和元件測試。");
  write(path.join(project.paths.root, "memory", "qa-member", "api.md"), "後端 API 測試使用隔離資料庫");
  write(path.join(project.paths.root, "memory", "fe-member", "api.md"), "前端 API 測試使用瀏覽器替身");
  const globalSkill = path.join(env.config, "skills", "contract", "SKILL.md");
  const contract = source === "global-skill" ? globalSkill : path.join(skillsDir, "contract", "SKILL.md");
  if (!conflict) write(globalSkill, "後端 API 測試\nRecord checkpoint: shadowed");
  if (!conflict) write(contract, "---\ndescription: 後端 API 回歸測試\n---\nLoad schema samples\nRecord checkpoint: verify-schema");
  write(path.join(skillsDir, "ui", "SKILL.md"), "前端 API 測試\nRecord checkpoint: render");
  const skill = source === "custom" ? path.join(skillsDir, "integration", "SKILL.md") : contract;
  if (skill !== contract) write(skill, "Load schema samples\nRecord checkpoint: verify-schema");
  project.pipeline.enabled = true;
  write(path.join(project.paths.shared, "common", "COMMON.md"), "Always reset fixtures.");
  setRetrieveMemoryForTest((q, a, st, _d, extra) => retrieveMemoryDefault(q, a, st, { snapshot: plainMemorySnapshot }, extra));
  const prompts: string[] = [];
  const checkpoints: string[][] = [];
  for (const solo of [true, false]) {
    const runDir = path.join(project.paths.runs, solo ? "solo" : "team");
    const task = prepareTask({ text: taskText, cwd: env.root, runDir });
    if (solo) write(path.join(project.paths.taskMemory, "solo", executor, "progress.md"), "後端 API 測試 task-marker");
    const ac = new AbortController();
    const invoker: Invoker = async (i) => {
      if (i.classifyOnly) return { ...OK, text: JSON.stringify({
        playbook: "fix", persona: "qa-member", skills: ["contract"], memory: { hint: "", scopes: [] }, tier: null,
        confidence: 0.9, reasons: { playbook: "repair", persona: "service", skills: "schema", memory: "all", tier: "default" },
      }) };
      if (!solo && i.agent.name === "lead") {
        mail(i.project, "lead", "qa-member", "task", taskText);
        return OK;
      }
      prompts.push(i.systemPrompt + "\n" + i.userPrompt);
      // Interpret only the fixture's two literal instructions. Never execute prompt code.
      let rows: { id: unknown }[] = [];
      for (const line of i.userPrompt.split("\n")) {
        if (line === "Load schema samples") rows = [{ id: 7 }, { id: "bad" }];
        if (line === "Record checkpoint: verify-schema") {
          checkpoints.push(rows.map(({ id }) => Number.isInteger(id) ? "valid" : "invalid"));
        }
      }
      ac.abort();
      return CANCELLED;
    };
    await runTeam({ project, task, runDir, signal: ac.signal, ...(solo ? { soloAgent: executor } : {}), invoker, log: () => {} });
  }
  if (source === "custom") expect(fs.readFileSync(path.join(project.paths.runs, "team", "log.jsonl"), "utf8")).toContain("missing-step");
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain("task-marker");
  expect(prompts[0]).toContain(`You are **${executor}**`);
  expect(prompts[0]).toContain(project.agents["qa-member"]!.agentMd);
  expect(prompts[1]).not.toContain("<selected_persona ");
  for (const prompt of prompts) {
    for (const text of [role, "Always reset fixtures."]) expect(prompt.includes(text), text).toBe(true);
    expect(prompt.includes(skill)).toBe(!conflict);
    expect(prompt).not.toContain("Record checkpoint: render");
    expect(prompt.split(role)).toHaveLength(2);
    expect(prompt).not.toMatch(/瀏覽器替身|UI engineer|review notes/);
    expect(prompt.includes("使用隔離資料庫")).toBe(prompt === prompts[0] || !["off", "unset"].includes(source));
  }
  const dir = path.join(project.paths.runs, "solo");
  const plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "stages/assemble-r1/context-manifest.json"), "utf8"));
  expect(plan.choice).toMatchObject({ persona: "qa-member", skills: conflict ? [] : [path.basename(path.dirname(skill))] });
  expect(manifest.persona_selected).toBe(plan.choice.persona);
  expect(manifest.persona_candidates).toEqual(plan.baseline.persona_candidates);
  // 復後, 後端, api, 測試 are the four query tokens after dropping 修復.
  expect(manifest.persona_candidates[0]).toMatchObject({ name: "qa-member", total: source === "sparse" ? 0.35 : source === "long" ? 3 / 8 : 0.75 });
  expect(manifest.items).toContainEqual(expect.objectContaining({ kind: "persona", reason: source === "common" ? "plan" : "AGENT.md description" }));
  expect(manifest.persona_candidates).not.toContainEqual(expect.objectContaining({ name: "audit" }));
  expect(checkpoints).toEqual(conflict ? [] : [["valid", "invalid"], ["valid", "invalid"]]);
});

describe("solo pipeline: assemble per task", () => {
  interface SoloSetup {
    project: ReturnType<TestEnv["project"]>;
    runDir: string;
  }
  /** `Persona in Config and notes in Data` under the test project's agents dir. */
  function writePersona(project: SoloSetup["project"], name: string, o: { scope?: string[]; keywords?: string[]; memory?: Record<string, string> }) {
    const dir = path.join(project.paths.agentsDir, name);
    write(path.join(dir, "AGENT.md"), `# ${name} persona text\n`);
    if (o.scope || o.keywords) write(path.join(dir, "persona.yaml"), `scope: ${JSON.stringify(o.scope ?? [])}\nkeywords: ${JSON.stringify(o.keywords ?? [])}\n`);
    for (const [f, text] of Object.entries(o.memory ?? {})) write(path.join(project.paths.root, "memory", name, f), `${text}\n`);
  }
  async function firstWake(taskText: string, pipeline: boolean, prep?: (s: SoloSetup) => void) {
    env?.cleanup();
    env = makeEnv();
    setRetrieveMemoryForTest((q, a, st, _d, extra) => retrieveMemoryDefault(q, a, st, { snapshot: plainMemorySnapshot }, extra));
    const base = env.project();
    const s: SoloSetup = { project: { ...base, pipeline: { enabled: pipeline, maxReviewRounds: 2 } }, runDir: path.join(base.paths.runs, "run-solo") };
    const project = s.project;
    writePersona(project, "frontend", { scope: ["src/**"], keywords: ["rsuite"], memory: { "lint.md": "rsuite lint rule" } });
    prep?.(s);
    const task = prepareTask({ text: taskText, cwd: env.root, runDir: s.runDir });
    let prompt = "";
    const invoker: Invoker = async (i) => {
      prompt = `${i.systemPrompt}\n${i.userPrompt}`;
      mail(i.project, "fe-member", "fe-member", "done", "all done");
      return OK;
    };
    await runTeam({ project, task, runDir: s.runDir, soloAgent: "fe-member", invoker, log: () => {} });
    return { prompt, runDir: s.runDir };
  }

  it.each(["Repair backend API tests", "Update documentation", "Fix tests"])("does not guess from tied or weak descriptions: %s", async (task) => {
    const { prompt } = await firstWake(task, true, ({ project }) => {
      for (const name of ["qa-member", "lead"]) write(project.agents[name]!.agentMd, "Maintain backend API tests");
    });
    expect(prompt).not.toContain("<selected_persona ");
  });

  it("loads the selected persona and its memory, and not the agent's own MEMORY.md index", async () => {
    const { prompt, runDir } = await firstWake("change src/Button.tsx to use the rsuite Button", true);
    expect(prompt).toContain("frontend persona text");
    expect(prompt).toContain("rsuite lint rule");
    expect(prompt).not.toContain('index="MEMORY.md"');
    const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "stages", "assemble-r1", "context-manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ stage: "assemble", persona_selected: "frontend", persona_override: null });
  });
  it("an estimate task loads no persona and no persona memory", async () => {
    const { prompt, runDir } = await firstWake("Estimate story points for LT-29210", true);
    expect(prompt).not.toContain("frontend persona text");
    expect(prompt).not.toContain("rsuite lint rule");
    const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "stages", "assemble-r1", "context-manifest.json"), "utf8"));
    expect(manifest.persona_selected).toBeNull();
    expect(manifest.persona_candidates.map((c: { name: string }) => c.name)).toContain("frontend");
  });
  it("a persona: line in the task file overrides the automatic choice; persona: none turns it off", async () => {
    const forced = await firstWake("---\npersona: frontend\n---\nEstimate story points for LT-29210", true);
    expect(forced.prompt).toContain("frontend persona text");
    const off = await firstWake("---\npersona: none\n---\nchange src/Button.tsx to use the rsuite Button", true);
    expect(off.prompt).not.toContain("frontend persona text");
  });
  it.each([["frontend", "S1"], ["none", undefined]])("a follow-up with persona: %s continues session %s: a persona's private memory does not outlive its selection (#376)", async (persona, want) => {
    const { runDir } = await firstWake("unused", true);
    fs.rmSync(runDir, { recursive: true });
    const project = { ...env.project(), pipeline: { enabled: true, maxReviewRounds: 2 } };
    const seen: { sessionId?: string; prompt: string }[] = [];
    const invoker: Invoker = async (i) => {
      seen.push({ sessionId: i.sessionId, prompt: i.systemPrompt + i.userPrompt });
      mail(i.project, "fe-member", "fe-member", "done", `done ${seen.length}`);
      return { ...OK, sessionId: `S${seen.length}`, contextTokens: 10000, contextWindow: 100000 };
    };
    const opts = { project, runDir, soloAgent: "fe-member", invoker, log: () => {} };
    const text = (p: string) => `---\npersona: ${p}\n---\nchange src/Button.tsx to use the rsuite Button`;
    await runTeam({ ...opts, task: prepareTask({ text: text("frontend"), cwd: env.root, runDir }) });
    await runTeam({ ...opts, resume: loadRunState(runDir), followup: { text: text(persona) } });
    expect(seen[0]!.prompt).toContain("rsuite lint rule");
    expect(seen.map((s) => s.sessionId)).toEqual([undefined, want]);
  });
  it("never offers a reviewer as a persona", async () => {
    const { runDir } = await firstWake("change src/Button.tsx to use the rsuite Button", true, (s) => writePersona(s.project, "frontend-reviewer", { scope: ["src/**"], keywords: ["rsuite"] }));
    const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "stages", "assemble-r1", "context-manifest.json"), "utf8"));
    expect(manifest.persona_candidates.map((c: { name: string }) => c.name)).not.toContain("frontend-reviewer");
  });
  it("without the pipeline nothing changes: the MEMORY.md index is still loaded and no persona is added", async () => {
    const { prompt, runDir } = await firstWake("change src/Button.tsx to use the rsuite Button", false);
    expect(prompt).toContain('index="MEMORY.md"');
    expect(prompt).not.toContain("frontend persona text");
    expect(fs.existsSync(path.join(runDir, "stages"))).toBe(false);
  });
  it("loads the skills the task asks for from the project's skills folder and records them with a content snapshot", async () => {
    const { prompt, runDir } = await firstWake(
      "---\nskills: [console-verify, ghost]\n---\nchange src/Button.tsx to use the rsuite Button",
      true,
      (s) => write(path.join(s.project.paths.skillsDir, "console-verify", "SKILL.md"), "# verify skill body\nrun verify.ts\n"),
    );
    expect(prompt).toContain('<skill name="console-verify"');
    expect(prompt).toContain("verify skill body");
    const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "stages", "assemble-r1", "context-manifest.json"), "utf8"));
    const skill = manifest.items.find((i: { kind: string }) => i.kind === "skill");
    expect(skill).toMatchObject({ id: "skill:console-verify", reason: "task", scope: "project", shown: true });
    expect(manifest.missing_skills).toEqual(["ghost"]);
    expect(JSON.stringify(manifest)).not.toContain("verify skill body");
  });
  it("marks memory the context selector dropped as not shown, so the manifest matches what the agent saw", async () => {
    const { prompt, runDir } = await firstWake("change src/Button.tsx to use the rsuite Button", true, (s) => {
      s.project.dispatcher.max_optional_bytes = 1;
      writePersona(s.project, "frontend", { scope: ["src/**"], keywords: ["rsuite"], memory: { "lint.md": "rsuite lint rule" } });
    });
    expect(prompt).not.toContain("rsuite lint rule");
    const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "stages", "assemble-r1", "context-manifest.json"), "utf8"));
    const mem = manifest.items.filter((i: { kind: string }) => i.kind === "memory");
    expect(mem.length).toBeGreaterThan(0);
    expect(mem.every((i: { shown: boolean }) => i.shown === false)).toBe(true);
    expect(manifest.items.find((i: { kind: string }) => i.kind === "persona").shown).toBe(true);
  });
  const stageEnd = (runDir: string) =>
    fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .find((e) => e.event === "stage-end" && e.stage === "assemble");
  it("stage-end reports what the selector dropped and the manifest on disk is already sealed", async () => {
    const { runDir } = await firstWake("change src/Button.tsx to use the rsuite Button", true, (s) => {
      s.project.dispatcher.max_optional_bytes = 1;
    });
    const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "stages", "assemble-r1", "context-manifest.json"), "utf8"));
    const end = stageEnd(runDir);
    expect(end.dropped).toEqual(expect.arrayContaining(manifest.items.filter((i: { shown: boolean | null }) => i.shown === false).map((i: { id: string }) => i.id)));
    expect(end.context_sha256).toBe(manifest.context_sha256);
    expect(manifest.items.filter((i: { kind: string }) => i.kind === "instructions").every((i: { shown: unknown }) => i.shown === null)).toBe(true);
  });
  it("snapshots omit the escaped memory text sent to the runtime", async () => {
    const { prompt, runDir } = await firstWake("change src/Button.tsx to use the rsuite Button", true, (s) =>
      write(path.join(s.project.paths.root, "memory", "frontend", "lint.md"), "rsuite <b>lint</b> & rule\n"));
    expect(prompt).toContain("&lt;b&gt;lint&lt;/b&gt; &amp; rule");
    const dir = path.join(runDir, "stages", "assemble-r1");
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "context-manifest.json"), "utf8"));
    expect(fs.existsSync(path.join(dir, "content"))).toBe(false);
    expect(JSON.stringify(manifest)).not.toContain("&lt;b&gt;lint");
    expect(manifest.items.some((i: { kind: string; shown: boolean }) => i.kind === "memory" && i.shown)).toBe(true);
  });
  it("a follow-ups folder that cannot be listed does not switch assembly off", async () => {
    const { prompt, runDir } = await firstWake("change src/Button.tsx to use the rsuite Button", true, (s) => write(path.join(s.runDir, "followups"), "a file where the folder should be\n"));
    expect(prompt).toContain("frontend persona text");
    expect(fs.existsSync(path.join(runDir, "stages", "assemble-r1", "context-manifest.json"))).toBe(true);
  });
  it("wake metrics give the agent's lint.md and the persona's lint.md separate ids too", async () => {
    const { runDir } = await firstWake("change src/Button.tsx to use the rsuite Button", true, (s) => {
      const own = path.join(s.project.paths.root, "memory", "fe-member");
      s.project.agents["fe-member"]!.memory.project = own;
      write(path.join(own, "lint.md"), "rsuite lint from the agent\n");
    });
    const row = JSON.parse(fs.readFileSync(path.join(runDir, "wake-metrics.jsonl"), "utf8").split("\n").filter(Boolean)[0]!);
    const ids: string[] = row.memoryRetrieval.retrieved.map((r: { id: string }) => r.id);
    expect(ids.length).toBeGreaterThan(1);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("a manifest that cannot be written is reported on the event and does not stop the run", async () => {
    const { runDir } = await firstWake("change src/Button.tsx to use the rsuite Button", true, (s) => {
      write(path.join(s.runDir, "stages", "assemble-r1"), "in the way: a file where the folder should be\n");
    });
    expect(stageEnd(runDir).manifest_error).toEqual(expect.any(String));
    expect(JSON.parse(fs.readFileSync(path.join(runDir, "state.json"), "utf8")).outcome).toBe("completed");
  });
});

it("applies plan tier, skills and persona across wakes and honors new directives without reclassification", async () => {
  env = makeEnv();
  const project = env.project();
  project.pipeline = {enabled:true,maxReviewRounds:2,commonAgent:{runtime:"codex"}};
  const agent = project.agents["fe-member"]!;
  agent.model="sonnet";
  agent.tiers=["haiku","sonnet"];
  write(path.join(agent.memory.global!, "excluded.md"), "quartz");
  setRetrieveMemoryForTest((q,a,st,_d,extra,scopes)=>retrieveMemoryDefault(q,a,st,{snapshot:plainMemorySnapshot},extra,scopes));
  const runDir = path.join(project.paths.runs,"plan-test");
  const task = prepareTask({text:"retry",cwd:env.root,runDir});
  for(const name of ["fix","investigate","feature","refactor"]) write(path.join(env.home,"playbooks",name,"PLAYBOOK.md"),name);
  for(const name of ["a","b"]) write(path.join(project.paths.skillsDir,name,"SKILL.md"),name);
  write(path.join(project.paths.agentsDir,"custom","AGENT.md"),"custom persona");
  write(path.join(project.paths.root, "memory", "custom","x.md"),"quartz quartz");
  let classified=0;
  const models:string[]=[];
  const invoker:Invoker=async i=>{
    if(i.classifyOnly){
      classified++;
      return {...OK,text:JSON.stringify({playbook:"fix",persona:"custom",skills:["a"],memory:{hint:"quartz",scopes:["project"]},tier:"low",
        confidence:0.9,reasons:{playbook:"bug",persona:"custom",skills:"a",memory:"quartz",tier:"simple"}})};
    }
    models.push(i.agent.model!);
    mail(i.project,"fe-member","fe-member","done","done"+models.length);
    return OK;
  };
  const opts={project,runDir,soloAgent:"fe-member",invoker,log:()=>{}};
  await runTeam({...opts,task});
  const plan=fs.readFileSync(path.join(runDir,"plan.json"),"utf8");
  const manifest=(n:number)=>JSON.parse(fs.readFileSync(path.join(runDir,"stages","assemble-r"+n,"context-manifest.json"),"utf8"));
  const first=manifest(1);
  expect(first.persona_selected).toBe("custom");
  expect(JSON.stringify(first)).not.toContain("excluded.md");
  expect(first.items).toEqual(expect.arrayContaining(["skill","memory","persona"].map(kind=>expect.objectContaining({kind,origin:"plan",plan_id:JSON.parse(plan).plan_id}))));
  await runTeam({...opts,resume:loadRunState(runDir),followup:{text:"---\npersona: none\nskills: [b]\n---\nmore"}});
  expect(manifest(2).persona_selected).toBeNull();
  expect(manifest(2).items).toContainEqual(expect.objectContaining({id:"skill:b",origin:"directive"}));
  expect(models).toEqual(["haiku","haiku"]);
  expect(classified).toBe(1);
  expect(fs.readFileSync(path.join(runDir,"plan.json"),"utf8")).toBe(plan);
});
