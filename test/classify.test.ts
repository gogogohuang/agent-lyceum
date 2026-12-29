import { runInvocation } from "../src/process-runner.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { classify } from "../src/classify.js";
import { PLAYBOOKS } from "../src/playbook.js";
import { assembleWake, PIPELINE_MEMORY_DEFAULTS } from "../src/assemble-wake.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";
import type { WakeInput } from "../src/adapters/types.js";
let env: TestEnv;
afterEach(() => env.cleanup());
const answer = {
  playbook: "fix",
  persona: null,
  skills: [],
  memory: { hint: "retry", scopes: ["project"] },
  tier: null,
  reasons: { playbook: "bug", persona: "none", skills: "none", memory: "retry", tier: "default" },
  confidence: 0.8,
};
function setup(value?: number): import("../src/assemble-wake.js").AssembleWakeInput {
  env = makeEnv();
  env.editProjectYaml(t => t.replace("  wake_timeout_sec: 600\n", value === undefined ? "" : `  wake_timeout_sec: ${value}\n`));
  const project = env.project();
  project.pipeline = { enabled: true, maxReviewRounds: 2, commonAgent: { runtime: "codex", model: "gpt-5", effort: "low" } };
  for (const name of PLAYBOOKS) write(path.join(env.home, "playbooks", name, "PLAYBOOK.md"), name);
  const runDir = path.join(project.paths.runs, "r");
  fs.mkdirSync(runDir, { recursive: true });
  return {
    project,
    runDir,
    round: 1,
    agent: project.agents["fe-member"]!,
    repoDir: env.repo,
    query: "retry",
    taskText: "---\nplaybook: feature\n---\nretry",
    settings: PIPELINE_MEMORY_DEFAULTS,
  };
}
const reply =
  (text: string, ok = true, timedOut = false) =>
  async (_: WakeInput) => ({ ok, text, timedOut, exitCode: ok ? 0 : 1, inputTokens: 12 });
it.each([{ persona: "outside" }, { skills: ["outside"] }, { tier: "high" }, { memory: { ids: ["bad"] } }, { confidence: 2 }])(
  "rejects untrusted choices %j",
  async (bad) => {
    const plan = await classify(setup(), vi.fn(), reply(JSON.stringify({ ...answer, ...bad })));
    expect(plan).toMatchObject({
      source: "deterministic",
      playbook: "unclassified",
      fallback_reason: expect.any(String),
      common_agent: { usage: { inputTokens: 12 } },
    });
  },
);
it.each([
  [true, false],
  [false, false],
  [false, true],
])("keeps usage on malformed JSON, failure and timeout %s %s", async (ok, timeout) => {
  const plan = await classify(setup(), vi.fn(), reply("bad", ok, timeout));
  expect(plan).toMatchObject({ playbook: "unclassified", common_agent: { usage: { inputTokens: 12 } } });
});
it.each([
  { task: "Encode a parcel", required: [], selected: ["wire"], expected: ["wire"] },
  { task: "Seal and encode a parcel", required: ["seal"], selected: ["wire"], expected: ["seal", "wire"] },
  { task: "Encode and seal once", required: ["seal"], selected: ["wire", "seal", "wire"], expected: ["seal", "wire"] },
  { task: "Fix a typo", required: [], selected: [], expected: [] },
])("keeps skill discovery open for $task", async ({ task, required, selected, expected }) => {
  const input = setup();
  input.taskText = task;
  input.taskSkills = required;
  write(path.join(input.project.paths.skillsDir, "hidden/SKILL.md"), "---\ndescription: PRIVATE_SUMMARY\nlyceum: {projects: [other]}\n---\nsecret");
  for (const name of ["wire", "seal"]) write(path.join(input.project.paths.skillsDir, name, "SKILL.md"), name);
  const invoke = vi.fn(reply(JSON.stringify({ ...answer, skills: selected })));
  const plan = await classify(input, vi.fn(), invoke);
  const payload = JSON.parse(invoke.mock.calls[0]![0].userPrompt.split("\n").find((line) => line.startsWith('{"task":'))!);
  expect(payload.fixed).not.toHaveProperty("skills");
  expect(payload.requiredSkills).toEqual(required.length ? required : undefined);
  expect(payload.candidates.skills.map((s: { name: string }) => s.name).sort()).toEqual(["seal", "wire"]);
  expect(plan.source).toBe("common-agent");
  expect(plan.choice.skills).toEqual(expected);
  const wake = assembleWake({ ...input, plan });
  expect(wake.skills.map(({ name, reason }) => [name, reason])).toEqual(expected.map((name) => [name, required.includes(name) ? "task" : "plan"]));
});
it("records declared playbook without showing it and reuses the plan with fixed directives", async () => {
  const input = setup();
  input.taskText = input.taskText.replace("playbook:", "persona: none\nskills: [lint]\nplaybook:");
  input.override = "none";
  input.taskSkills = ["lint"];
  write(path.join(input.project.paths.skillsDir, "lint", "SKILL.md"), "lint");
  write(path.join(input.project.paths.agentsDir, "other", "AGENT.md"), "other");
  const invoke = vi.fn(reply(JSON.stringify({ ...answer, persona: "other" })));
  const log = vi.fn();
  const plan = await classify(input, log, invoke);
  expect(plan).toMatchObject({ declared_playbook: "feature", playbook: "fix", choice: { persona: null, skills: ["lint"] } });
  const wake = invoke.mock.calls[0]![0];
  expect(wake.userPrompt).not.toContain("playbook: feature");
  expect(wake.userPrompt).toContain('"persona":"none"');
  expect(wake.agent).toMatchObject({ runtime: "codex", effort: "low", model: "gpt-5" });
  expect(wake.policy).toBeDefined();
  expect(wake.project.dir).not.toBe(input.repoDir);
  const file = path.join(input.runDir, "plan.json");
  const before = fs.readFileSync(file);
  expect(await classify(input, log, invoke)).toEqual(plan);
  expect(fs.readFileSync(file)).toEqual(before);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith("stage-end", expect.objectContaining({ stage: "classify", reused: true }));
});
it("skips the model without common_agent or complete guidelines", async () => {
  const i = setup(),
    invoke = vi.fn(reply(""));
  delete i.project.pipeline.commonAgent;
  expect((await classify(i, vi.fn(), invoke)).playbook).toBe("unclassified");
  const other = { ...i, runDir: path.join(i.runDir, "next") };
  fs.mkdirSync(other.runDir);
  i.project.pipeline.commonAgent = { runtime: "codex" };
  fs.unlinkSync(path.join(env.home, "playbooks/fix/PLAYBOOK.md"));
  expect((await classify(other, vi.fn(), invoke)).playbook_guideline.fix).toBe("missing");
  expect(invoke).not.toHaveBeenCalled();
});

it("never starts a common agent for a pinned isolated run even on a now trusted host", async () => {
  const invoke = vi.fn();
  await expect(classify({ ...setup(), isolated: true }, vi.fn(), invoke)).rejects.toThrow(/common_agent/);
  expect(invoke).not.toHaveBeenCalled();
});

async function classifyWith(input: ReturnType<typeof setup>, persona: string | null, skills: string[] = []) {
  const invoke = vi.fn(reply(JSON.stringify({ ...answer, persona, skills })));
  const plan = await classify(input, vi.fn(), invoke);
  const prompt = invoke.mock.calls[0]![0].userPrompt;
  const { candidates } = JSON.parse(prompt.split("\n").find((line) => line.startsWith('{"task":'))!);
  return { plan, candidates, prompt };
}

it("filters denied task names from required skills and the pinned selection", async () => {
  const input = setup();
  input.taskSkills = ["restricted"];
  write(path.join(path.dirname(input.agent.agentMd), "persona.yaml"), "skills: [restricted]");
  write(path.join(input.project.paths.skillsDir, "restricted/SKILL.md"), "---\nlyceum: {projects: [other]}\n---\nSENSITIVE");
  const { prompt, plan } = await classifyWith(input, null);
  expect(prompt).not.toMatch(/restricted|SENSITIVE/);
  expect(plan.choice.skills).toEqual([]);
});

it("scopes classifier skills to the configured reviewer when it executes a wake", async () => {
  const input = setup();
  input.project.pipeline.reviewer = input.agent.name;
  write(path.join(input.project.paths.skillsDir, "restricted/SKILL.md"), "SENSITIVE");
  const { prompt } = await classifyWith(input, null);
  expect(prompt).not.toMatch(/restricted|SENSITIVE/);
});

it.each(["audit", "inspector", "api-reviewer"])("rejects excluded %s before pinning the plan", async (name) => {
  const input = setup();
  env.editProjectYaml((text) => text + "\nreviewers:\n  audit: {}\n");
  input.project.pipeline.reviewer = "inspector";
  write(path.join(input.project.paths.agentsDir, name, "AGENT.md"), "Review API changes");
  const { plan, candidates } = await classifyWith(input, name);
  expect(plan).toMatchObject({ source: "deterministic", fallback_reason: "invalid-output" });
  expect(candidates.personas).not.toContainEqual(expect.objectContaining({ name }));
  expect(plan.choice.persona).toBe(assembleWake({ ...input, plan }).persona?.name ?? null);
});

it.each(["self", "custom", "shadow"])("offers the effective %s source with only a numeric description signal", async (mode) => {
  const input = setup();
  input.taskText = "修復後端 API 測試";
  const name = mode === "self" ? input.agent.name : "services";
  const agentMd = path.join(env.home, "special", "role.md");
  input.project.agents[name] = { ...input.agent, name, agentMd };
  if (mode === "self") input.agent = input.project.agents[name]!;
  write(agentMd, "負責後端 API 測試與部署。PRIVATE_BODY");
  if (mode === "shadow") {
    write(path.join(input.project.paths.agentsDir, name, "AGENT.md"), "Old");
    write(path.join(input.project.paths.agentsDir, name, "persona.yaml"), "keywords: [PRIVATE_OLD]");
  }
  const { candidates, plan, prompt } = await classifyWith(input, name);
  expect(prompt).not.toMatch(/PRIVATE_BODY|PRIVATE_OLD/);
  expect(candidates.personas).toContainEqual({ name, descriptionScore: 0.75 });
  expect(plan.source).toBe("common-agent");
  expect(assembleWake({ ...input, plan }).persona?.agentMd).toBe(agentMd);
});

it.each([128, 129])("bounds discovery at %i entries while resolving explicit skills", async (count) => {
  const input = setup();
  input.taskSkills = ["required"];
  const root = input.project.paths.skillsDir;
  write(path.join(root, "required", "SKILL.md"), "Project\n\nPRIVATE_STEP");
  write(path.join(env.config, "skills", "required", "SKILL.md"), "Global");
  for (let n = 1; n < count; n++) write(path.join(root, "s" + n, "SKILL.md"), "Optional");
  const { candidates, plan, prompt } = await classifyWith(input, null, ["required"]);
  expect(candidates.skills).toHaveLength(count === 128 ? 128 : 1);
  expect(candidates.skills).toContainEqual({ name: "required", summary: "Project" });
  expect(prompt).not.toContain("PRIVATE_STEP");
  expect(plan.source).toBe("common-agent");
  expect(assembleWake({ ...input, plan }).skills.map((s) => s.name)).toEqual(["required"]);
});

it("keeps project discovery and explicit global skills when the global batch overflows", async () => {
  const input = setup();
  input.taskSkills = ["manual"];
  const global = path.join(env.config, "skills");
  write(path.join(input.project.paths.skillsDir, "local", "SKILL.md"), "Project");
  write(path.join(global, "local", "SKILL.md"), "Shadowed");
  write(path.join(global, "manual", "SKILL.md"), "Named");
  for (let n = 0; n < 126; n++) write(path.join(global, "extra" + n, "SKILL.md"), "Overflow");
  const { candidates, plan } = await classifyWith(input, null, ["manual"]);
  expect(candidates.skills).toEqual([{ name: "local", summary: "Project" }, { name: "manual", summary: "Named" }]);
  expect(plan.source).toBe("common-agent");
  expect(assembleWake({ ...input, plan }).skills.map((s) => s.name)).toEqual(["manual"]);
});

it("reports malformed metadata without echoing its contents", () => {
  const input = setup();
  const dir = path.join(input.project.paths.agentsDir, "broken");
  write(path.join(dir, "AGENT.md"), "retry");
  write(path.join(dir, "persona.yaml"), "PRIVATE_KEY: true");
  const warnings = assembleWake(input).manifest.warnings;
  expect(warnings).toEqual([expect.stringContaining("broken")]);
  expect(JSON.stringify(warnings)).not.toContain("PRIVATE_KEY");
});

it.each([undefined, 0, 45, 600, 1800])("classifier passes the project timeout %s", async value => {
  const invoke = vi.fn(reply(JSON.stringify(answer)));
  await classify(setup(value), vi.fn(), invoke);
  expect(invoke.mock.calls.map(([input]) => input.timeoutSec)).toEqual([value ?? 600]);
});

it.each([599_999, 600_000])("stops a stalled classifier at 600 seconds (elapsed %i ms)", async elapsed => {
  const plan = await classify(setup(), vi.fn(), async input => {
    // Advance only the runner's deadline and cleanup timers. Keep process I/O real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const controller = new AbortController();
    try {
      const pending = runInvocation({
        cmd: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)"], cwd: env.repo, stdin: "",
        parse: () => ({ ok: false, text: "" }),
      }, { timeoutSec: input.timeoutSec, logDir: null, signal: controller.signal, killGraceMs: 0, settleWaitMs: 0 });
      vi.advanceTimersByTime(elapsed);
      controller.abort(); // A longer or disabled deadline would yield cancellation.
      vi.advanceTimersByTime(10);
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  });
  expect(plan).toMatchObject({ source: "deterministic", fallback_reason: elapsed === 600_000 ? "timeout" : "call-failed", playbook: "unclassified" });
});
