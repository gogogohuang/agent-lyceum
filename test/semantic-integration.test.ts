import { recordSkillDelivery, skillDelivery } from "../src/semantic-session.js";
import { dailySkills } from "../src/skill-assessment.js";
import fs from "node:fs";
import { choicePath } from "../src/instance-choice.js";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { IntentSession } from "../src/intent-session.js";
import { runTeam } from "../src/dispatcher.js";
import { prepareTask } from "../src/task.js";
import { outboxDir } from "../src/policy.js";
import { readContextCalls } from "../src/context-calls.js";
import { buildContextAudit } from "../src/eval-context.js";
import type { EvalRun } from "../src/eval-metrics.js";
import { semanticRuntimeSkills } from "../src/runtime-skills.js";
import { makeEnv, initGitRepo, write, FULL_DONE, REPLY_BODY, type TestEnv } from "./helpers.js";
import type { Invoker } from "../src/adapters/types.js";
import type { SemanticRequest, SemanticSnapshot } from "../src/semantic-contract.js";

const transport = vi.hoisted(() => vi.fn());
vi.mock("../src/semantic-invoker.js", () => ({ createSemanticInvoker: () => transport }));
let env: TestEnv;
afterEach(() => {
  env?.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
function document(revision = 1, role = "fe-member", verify = false) {
  const request = "更新Makefile，不改測試，執行驗證";
  const limits = { revision, deny: ["write-test"], readOnly: false };
  const source = { id: "s", version: "1" };
  const intent = {
    request,
    clarifications: [],
    assumptions: [],
    sources: ["s"],
    allow: ["Makefile", "**/*.ts"],
    exclude: ["test/**"],
    criteria: [{ id: "a", expected: request }],
    contract: {
      ...limits,
      version: 1,
      sources: [{ ...source, quote: request }],
      paths: ["Makefile", "**/*.ts", "test/**"].map((value, i) => ({
        value,
        id: "p" + i,
        sourceId: "s",
        kind: ["literal", "glob", "glob"][i],
      })),
      units: [
        {
          id: "u",
          role,
          phase: verify ? "verify" : "edit",
          action: verify ? "verify" : "write-product",
          sourceId: "s",
          pathIds: verify ? [] : ["p0", "p1"],
          capabilities: [],
        },
      ],
    },
  };
  return [
    request,
    "## Intent",
    JSON.stringify(intent),
    "## Intent Authority",
    JSON.stringify({
      ...limits,
      at: revision,
      sources: [{ ...source, text: request }],
    }),
  ].join("\n");
}
function fixture(text = document()) {
  env = makeEnv();
  vi.stubEnv("HOME", env.root);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  initGitRepo(env.repo);
  const project = env.project(),
    runDir = path.join(project.paths.runs, "run-1");
  const task = prepareTask({ text, cwd: env.root, runDir });
  const prompts: string[] = [];
  const invoker: Invoker = async (i) => {
    prompts.push(i.userPrompt);
    i.observePrompt?.(i.systemPrompt, i.userPrompt);
    i.observeLookup?.({ type: "turn", state: "started" });
    i.observeLookup?.({ type: "completed", sourceless: true });
    i.observeLookup?.({ type: "turn", state: "completed" });
    i.observeLookup?.({ type: "end" });
    write(
      path.join(outboxDir(i.project, i.agent.name), "result.md"),
      "---\nto: " + i.agent.name + "\ntype: done\nsubject: result\noutcome: completed\n---\n" + FULL_DONE,
    );
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  return {
    options: { project, runDir, log: () => {}, invoker },
    task,
    prompts,
  };
}

function ground(r: SemanticRequest, required: boolean) {
  return required ? {
    need: {kind:"change",source:"s0",quote:r.sources[0]!.text},
    requirement: {id:"r1",relation:"new",prior:null},
  } : {need:null,requirement:null};
}

it("pauses before dispatch on missing selection evidence and redacts the cause", async () => {
  const { options, task, prompts } = fixture();
  transport.mockImplementation(async (_: SemanticRequest) => {
    throw Error("missing evidence");
  });
  const progress: string[] = [];
  const result = await runTeam({ ...options, log: line => progress.push(line), task, soloAgent: "fe-member" });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(prompts).toEqual([]);
  expect(result).toMatchObject({ endReason: "paused", outcome: "partial" });
  expect(result.outcomeNote).toContain("未載入 Skill（選取失敗，evaluate");
  expect(progress.join(" ")).toContain("未載入 Skill");
  expect(progress.join(" ")).not.toContain("missing evidence");
});

it("holds raw evidence fixed across wrong intent, wrong selection and omissions and never calls on readback", async () => {
  const inputs: SemanticRequest[][] = [];
  const expectations: unknown[] = [];
  for (const fault of ["normal", "intent", "swap", "omit"]) {
    const raw = document()
      .replaceAll("更新Makefile，不改測試，執行驗證", "更新 src/build.ts 的產品輸出")
      .replaceAll("Makefile", "src/build.ts")
      .replaceAll('["write-test"]', "[]")
      .replace('"write-product"', fault === "intent" ? '"write-test"' : '"write-product"');
    const { options, task, prompts } = fixture(raw);
    Object.assign(options.project.agents["fe-member"]!, { runtime: "codex", model: "gpt-6.3-astra" });
    const requests: SemanticRequest[] = [];
    transport.mockReset().mockImplementation(async (r: SemanticRequest) => {
      requests.push(r);
      const base = { basis: r.purpose === "evaluate" ? "hidden evaluation" : "private selection", cites: ["s0"] };
      const groups = r.candidates.map((c) => ({
        ...base,
        ...ground(r, c.description.startsWith("Implement")),
        mode: c.description.startsWith("Implement") ? "required" : "forbidden",
        ids: [c.id],
      }));
      const selected = r.candidates
        .filter(
          (c) => fault !== "omit" && c.description.startsWith(fault === "swap" ? "Write regression" : "Implement"),
        )
        .map((c) => c.id);
      const answer =
        r.purpose === "evaluate"
          ? { ...base, purpose: r.purpose, outcome: groups.length ? "classified" : "no_match", groups }
          : {
              ...base,
              purpose: r.purpose,
              outcome: !groups.length ? "insufficient" : selected.length ? "selected" : "no_match",
              selected,
              deferred: [],
            };
      return { callId: "receipt-" + requests.length, model: "gpt-6.3-astra", usage: { inputTokens: 7 }, answer };
    });
    const result = await runTeam({ ...options, task, soloAgent: "fe-member" });
    // #615: the omitted method is loaded before the work, so the same gap cannot reject it afterwards.
    if (["swap", "omit"].includes(fault)) {
      expect(result.outcome).toBe("completed");
      expect(prompts[0]).toContain('<skill name="implementation"');
    }
    expect(requests.map((r) => r.purpose)).toEqual(["evaluate", "select", "evaluate", "select"]);
    for (const request of requests) {
      expect(request.sources).toEqual([{ kind: "request", id: "s0", text: "更新 src/build.ts 的產品輸出" }]);
      expect(JSON.stringify(request)).not.toMatch(
        /write-product|write-test|hidden evaluation|private selection|task_intent|capabilities/,
      );
    }
    inputs.push(requests);
    expect(prompts[0]).not.toContain("hidden evaluation");
    const record = { id: "run-1", ...readContextCalls(options.runDir) };
    const last = record.rows[0]!.skill_tasks!.at(-1)!;
    expectations.push(last.plan.groups);
    expect(last.plan.intent).toBeUndefined();
    expect(last.closed).toBe(true);
    expect(last.assessment.find((g) => g.mode === "required")?.result).toBe(
      ["omit", "swap"].includes(fault) ? "missed" : "satisfied",
    );
    expect(last.assessment.some((g) => g.result === "wrong_load")).toBe(fault === "swap");
    const file = path.join(options.runDir, "context-calls.jsonl");
    const before = fs.readFileSync(file, "utf8");
    expect(before).not.toMatch(/hidden evaluation|private selection|receipt-1/);
    const report = dailySkills([record, record]);
    expect(report.missed.errors).toBe(["swap", "omit"].includes(fault) ? 1 : 0);
    expect(report.wrong_load.errors).toBe(fault === "swap" ? 1 : 0);
    expect(report.semanticUsage).toHaveLength(4);
    expect(report.semanticUsage.every((c) => c.usage?.inputTokens === 7)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(transport).toHaveBeenCalledTimes(4);
    env.cleanup();
  }
  for (const group of [inputs, expectations]) for (const value of group) expect(value).toEqual(group[0]);
}, 20000);

it.each([
  { unrelated: false, omit: false },
  { unrelated: true, omit: false },
  { unrelated: true, omit: true },
])("accounts for builtin implementation after local no_match ($unrelated, $omit)", async ({ unrelated, omit }) => {
  const { options, task } = fixture();
  Object.assign(options.project.agents["fe-member"]!, { runtime: "claude-code", model: "claude-opus-5-6" });
  if (unrelated) write(path.join(env.root, ".claude/skills/music/SKILL.md"), "---\ndescription: Music\n---\nPRIVATE");
  const requests: SemanticRequest[] = [];
  transport.mockReset().mockImplementation(async (r: SemanticRequest) => {
    requests.push(r);
    const base = { purpose: r.purpose, basis: "original request", cites: ["s0"] };
    const ids = r.candidates.filter((c) => c.description.startsWith("Implement")).map((c) => c.id);
    const answer = r.purpose === "evaluate"
      ? { ...base, outcome: ids.length ? "classified" : "no_match",
          groups: ids.length ? r.candidates.map((c) => ({
            basis: base.basis, cites: base.cites, mode: ids.includes(c.id) ? "required" : "forbidden", ids: [c.id], ...ground(r, c.description.startsWith("Implement")),
          })) : [] }
      : { ...base, outcome: ids.length && !omit ? "selected" : "no_match", selected: omit ? [] : ids, deferred: [] };
    return { callId: "s2-" + requests.length, model: "claude-opus-5-6", usage: null, answer };
  });
  await runTeam({ ...options, task, soloAgent: "fe-member" });
  const record = { id: "run-1", ...readContextCalls(options.runDir) };
  const report = dailySkills([record]);
  expect(requests[0]?.candidates.map((c) => c.description)).toEqual(unrelated ? ["Music"] : []);
  expect(record.rows[0]?.runtime).toBe("claude-code");
  if (!omit) expect(record.rows[0]?.sources).toContainEqual(expect.objectContaining({ id: "skill:implementation", sent: "full" }));
  expect(report.missed).toMatchObject({ denominator: 1, errors: omit ? 1 : 0 });
  expect(requests.map((r) => r.purpose)).toEqual(["evaluate", "select", "evaluate", "select"]);
  expect(record.rows[0]?.skill_tasks?.at(-1)?.assessment.find((g) => g.mode === "required")?.result).toBe(omit ? "missed" : "satisfied");
});

// Every polluted channel carries this marker, so one pattern finds any leak.
const LEAK = /LEAK-[a-z-]+/;
const skill = (root: string, name: string, description: string, policy = "") =>
  write(
    path.join(env.root, root, "skills", name, "SKILL.md"),
    `---\ndescription: ${description}\n${policy}---\nLEAK-body-${name}\n`,
  );
/** Valid reply whose free text and call ID are marked with the unit, purpose and stage. */
function polluted(r: SemanticRequest, tag: string) {
  const base = { basis: `LEAK-${r.purpose}-${tag}`, cites: ["s0"] };
  const ids = r.candidates.filter((c) => c.description.startsWith("Implement")).map((c) => c.id);
  const answer =
    r.purpose === "evaluate"
      ? {
          ...base,
          purpose: r.purpose,
          outcome: "classified",
          groups: r.candidates.map((c) => ({
            ...base,
            ...ground(r, c.description.startsWith("Implement")),
            mode: ids.includes(c.id) ? "required" : "forbidden",
            ids: [c.id],
          })),
        }
      : { ...base, purpose: r.purpose, outcome: ids.length ? "selected" : "no_match", selected: ids, deferred: [] };
  return {
    callId: `LEAK-call-${tag}-${r.purpose}-${r.candidates.length}`,
    model: "gpt-6.3-astra" as const,
    usage: { inputTokens: 7 },
    answer,
  };
}

it("isolates overlapping Team members end to end and reads back without a model", async () => {
  const { options, task } = fixture();
  const { project, runDir } = options;
  const member = project.agents["fe-member"]!;
  Object.assign(member, { runtime: "codex", model: "gpt-6.3-astra" });
  fs.writeFileSync(choicePath(project), JSON.stringify({ runtime: "codex", model: "gpt-6.3-astra", effort: "medium" }));
  fs.appendFileSync(member.agentMd, "\nLEAK-persona\n");
  skill(".agents", "music", "Music");
  skill(".agents", "denied", "LEAK-denied", "lyceum: {projects: [other]}\n");
  skill(".claude", "private", "LEAK-foreign");
  const goals = { p0: "GOAL-A update Makefile", p1: "GOAL-B update src/result.ts" };
  const tagOf = (r: SemanticRequest) =>
    Object.entries(goals)
      .filter(([, goal]) => r.sources.some((s) => s.text.includes(goal)))
      .map(([id]) => id)
      .join("+");

  const seen: { tag: string; request: SemanticRequest }[] = [];
  transport.mockReset().mockImplementation(async (r: SemanticRequest) => {
    const tag = tagOf(r);
    seen.push({ tag, request: r });
    // Hold each member's first call until its peer is in flight as well.
    await vi.waitFor(() => expect(new Set(seen.map((s) => s.tag))).toEqual(new Set(["p0", "p1"])), 10000);
    return polluted(r, tag);
  });
  const workerPrompts: string[] = [];
  let sent = false;
  const invoker: Invoker = async (i) => {
    const name = i.agent.name;
    if (name === "lead" && sent) return options.invoker(i);
    i.observePrompt?.(i.systemPrompt, i.userPrompt);
    if (name === "lead") {
      sent = true;
      for (const [id, goal] of Object.entries(goals))
        write(
          path.join(outboxDir(i.project, name), id + ".md"),
          [
            "---",
            "to: fe-member",
            "type: task",
            "subject: " + id,
            "parallel: true",
            "task_intent: {revision: 1, unitId: u, pathIds: [" + id + "]}",
            "---",
            "## Goal",
            goal,
            "## Acceptance criteria",
            "- `npm test`",
            "## Scope",
            "None",
            "## Upstream",
            "LEAK-lead-conclusion",
          ].join("\n"),
        );
    } else {
      workerPrompts.push(i.systemPrompt + i.userPrompt);
      // Report full lookup coverage; otherwise readback rightly stays unknown.
      i.observeLookup?.({ type: "turn", state: "started" });
      i.observeLookup?.({ type: "completed", sourceless: true });
      i.observeLookup?.({ type: "turn", state: "completed" });
      i.observeLookup?.({ type: "end" });
      const target = i.userPrompt.includes("subject: p0") ? "Makefile" : "src/result.ts";
      write(path.join(i.workspace!.dir, target), "ok");
      write(
        path.join(outboxDir(i.project, name), "reply.md"),
        "---\nto: lead\ntype: reply\nsubject: " + name + "\n---\n" + REPLY_BODY + "\nLEAK-delivery",
      );
    }
    return { ok: true, text: "LEAK-output", exitCode: 0, timedOut: false };
  };
  await runTeam({ ...options, task, invoker });

  // The markers were live: both workers received them, only the semantic calls must not.
  expect(workerPrompts).toHaveLength(2);
  for (const prompt of workerPrompts) {
    expect(prompt).toContain("LEAK-persona");
    expect(prompt).toContain("LEAK-lead-conclusion");
  }
  expect(seen).toHaveLength(8);
  for (const [id, goal] of Object.entries(goals)) {
    const requests = seen.filter((s) => s.tag === id).map((s) => s.request);
    expect(requests.map((r) => r.purpose)).toEqual(["evaluate", "select", "evaluate", "select"]);
    for (const r of requests) {
      expect(Object.keys(r).sort()).toEqual(["candidates", "phase", "purpose", "role", "sources"]);
      expect(r.sources).toEqual([
        { id: "s0", kind: "request", text: "更新Makefile，不改測試，執行驗證" },
        {
          id: "s1",
          kind: "dispatch",
          text: expect.stringMatching(new RegExp(`^${id}\\nGoal\\n${goal}\\n`)),
        },
      ]);
      expect(r.candidates[0]).toEqual({ id: "c0", description: "Music" });
      expect(JSON.stringify(r)).not.toMatch(LEAK);
    }
    expect(requests.map((r) => r.candidates.length === 1)).toEqual([true, true, false, false]);
    expect(requests[2]!.candidates.some((c) => c.description.startsWith("Implement"))).toBe(true);
    // Both purposes judge one snapshot; the evaluation never reaches the selection.
    for (const i of [0, 2]) expect({ ...requests[i + 1], purpose: "evaluate" }).toEqual(requests[i]);
  }

  const run: EvalRun = {
    id: path.basename(runDir),
    clean: true,
    rounds: 1,
    outputTokens: 0,
    wakes: 1,
    failedWakes: 0,
    playbook: "unknown",
    runDir,
    wakeRounds: [{ round: 1, interrupted: false }],
  };
  const snapshot = () =>
    fs
      .readdirSync(runDir, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => {
        const file = path.join(runDir, name);
        const stat = fs.lstatSync(file);
        return [name, stat.mtimeMs, stat.isFile() ? fs.readFileSync(file, "base64") : null];
      });
  const before = snapshot();
  const report = buildContextAudit(project, [run]);
  expect(buildContextAudit(project, [run])).toEqual(report);
  expect(report.automaticSkills?.missed).toMatchObject({ denominator: 2, errors: 0 });
  expect(report.automaticSkills?.semanticUsage).toHaveLength(8);
  expect(snapshot()).toEqual(before);
  expect(transport).toHaveBeenCalledTimes(8);
}, 30000);

it("keeps batched units, stages and late evidence apart from every other input", async () => {
  fixture();
  skill(".agents", "music", "Music");
  skill(".claude", "shared", "Shared notes", "lyceum: {portable: true}\n");
  const unit = (id: string): Omit<SemanticSnapshot, "candidates"> => ({
    version: 1,
    revision: 1,
    cutoff: 7,
    runId: "LEAK-run",
    instanceId: "LEAK-instance",
    taskId: "LEAK-task-" + id,
    unitId: "LEAK-unit-" + id,
    role: "developer",
    phase: "edit",
    runtime: "codex",
    sources: [{ kind: "request", id: "LEAK-source", version: "LEAK-version", at: 6, text: "ORIGINAL-" + id }],
  });
  const units = [unit("a"), unit("b")];
  const requests: SemanticRequest[] = [];
  const out = await semanticRuntimeSkills(
    {
      runtime: "codex",
      project: "p",
      home: path.join(env.root, "data"),
      role: "developer",
      task: "LEAK-executor-intent",
      assignment: "LEAK-assignment",
      injectedTexts: ["LEAK-injected"],
      preloaded: ["LEAK-preloaded"],
      loaded: new Set(["LEAK-loaded"]),
      roots: [],
      budget: 16384,
    },
    units,
    async (r) => {
      requests.push(r);
      // Evidence and a Skill that appear only after the first decision began.
      if (requests.length === 1) {
        for (const u of units)
          u.sources.push({ kind: "evidence", id: "late", version: "1", at: 7, text: "LEAK-future" });
        skill(".agents", "late", "LEAK-late-skill");
      }
      return polluted(r, r.sources[0]!.text);
    },
  );
  const stages = [["Music"], ["Music", "Shared notes"]];
  const expected = ["a", "b"].flatMap((id) =>
    [0, 1, 2].flatMap((stage) =>
      (["evaluate", "select"] as const).map((purpose) => ({
        purpose,
        role: "developer",
        phase: "edit",
        sources: [{ id: "s0", kind: "request", text: "ORIGINAL-" + id }],
        candidates: stages[stage]
          ? stages[stage].map((description, i) => ({ id: "c" + i, description }))
          : expect.arrayContaining([
              { id: "c0", description: "Music" },
              { id: "c1", description: "Shared notes" },
              { id: expect.any(String), description: expect.stringMatching(/^Implement/) },
            ]),
      })),
    ),
  );
  expect(requests).toEqual(expected);
  expect(JSON.stringify(requests)).not.toMatch(LEAK);
  expect(out.results.map((r) => r.gap)).toEqual(Array(6).fill(null));
  expect(out.sources.map((s) => s.id)).toEqual(["skill:implementation"]);
});

function mockNoMatch() {
  let count = 0;
  transport.mockReset().mockImplementation(async (r: SemanticRequest) => ({
    callId: "empty-" + ++count, model: "gpt-6.3-astra", usage: null,
    answer: { purpose: r.purpose, outcome: "no_match", basis: "none", cites: ["s0"],
      ...(r.purpose === "evaluate" ? { groups: [] } : { selected: [], deferred: [] }) },
  }));
}

it("continues after valid no_match at every stage", async () => {
  const { options, task, prompts } = fixture();
  const messages: string[] = [];
  mockNoMatch();
  const result = await runTeam({ ...options, task, log: line => messages.push(line), soloAgent: "fe-member" });
  expect(result.outcome).toBe("completed");
  expect(prompts).toHaveLength(1);
  expect(messages.join(" ")).toContain("沒有適合的 Skill");
});

it("delivers rejection mail to a Team member without selecting a second time", async () => {
  const { options, task } = fixture();
  mockNoMatch();
  const wakes: string[] = [];
  let assigned = false;
  let calls = 0;
  const invoker: Invoker = async (i) => {
    const name = i.agent.name;
    if (name === "lead" && assigned) return options.invoker(i);
    i.observePrompt?.(i.systemPrompt, i.userPrompt);
    const out = path.join(outboxDir(i.project, name), "mail.md");
    if (name === "lead") {
      assigned = true;
      write(out, [
        "---", "to: fe-member", "type: task", "subject: update",
        "task_intent: {revision: 1, unitId: u, pathIds: [p0]}", "---",
        "## Goal", "update Makefile", "## Acceptance criteria", "- `npm test`", "## Scope", "None", "## Upstream", "None",
      ].join("\n"));
    } else {
      wakes.push(i.userPrompt);
      if (wakes.length === 1) calls = transport.mock.calls.length;
      write(out, "---\nto: lead\ntype: reply\nsubject: update\n---\n" + (wakes.length === 1 ? "malformed" : REPLY_BODY));
    }
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  const result = await runTeam({ ...options, task, invoker });
  expect(result.outcome, result.outcomeNote).toBe("completed");
  expect(wakes).toHaveLength(2);
  expect(wakes[1]).toContain("type: failure");
  expect(calls).toBeGreaterThan(0);
  expect(transport).toHaveBeenCalledTimes(calls);
});

it("pauses an assigned wake when snapshot construction fails", async () => {
  const { options, task, prompts } = fixture();
  const snapshots = vi.spyOn(IntentSession.prototype, "semanticUnits").mockReturnValue([]);
  const result = await runTeam({ ...options, task, soloAgent: "fe-member" });
  expect(snapshots.mock.calls[0]?.[0]).toHaveLength(1);
  expect(result).toMatchObject({ endReason: "paused", outcome: "partial" });
  expect(result.outcomeNote).toContain("invalid snapshot");
  expect(prompts).toEqual([]);
});

it("checks the final equivalent Skill per task and unit without dropping other requirements", () => {
  type Args = Parameters<typeof skillDelivery>;
  const row = { sources: [{ kind: "skill", sent: "full", id: "skill:implementation" }] } as Args[0];
  const plan = (id: string, taskId = "task", unitId = "unit") => ({
    semantic: { binding: { taskId, unitId } },
    groups: [{ mode: "required", ids: ["skill:" + id] }],
  });
  const check = (...plans: ReturnType<typeof plan>[]) => skillDelivery(row, plans as Args[1]).issue;
  expect(check(plan("house"), plan("implementation"))).toBeUndefined();
  expect(check(plan("house"), plan("implementation", "other"))).toBeTruthy();
  expect(check(plan("house"), plan("implementation", "task", "other"))).toBeTruthy();
  expect(check(plan("implementation"), plan("house"))).toBeTruthy();
});

it("only clears a missed delivery when the same member loads Skills for that assignment", () => {
  const state: Parameters<typeof recordSkillDelivery>[0] = {};
  recordSkillDelivery(state, "a", ["1"], [], "missing A");
  recordSkillDelivery(state, "b", ["1"], [], "missing B");
  recordSkillDelivery(state, "a", ["2"], ["skill:x"]);
  recordSkillDelivery(state, "a", ["1"], []);
  expect(state.skill_issue).toBe("missing A");
  recordSkillDelivery(state, "a", ["1"], ["skill:x"]);
  expect(state.skill_issue).toBe("missing B");
  recordSkillDelivery(state, "b", ["1"], ["skill:x"]);
  expect(state).toEqual({});
});
