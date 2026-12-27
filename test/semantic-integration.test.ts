import { dailySkills } from "../src/skill-assessment.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { prepareTask } from "../src/task.js";
import { outboxDir } from "../src/policy.js";
import { readContextCalls } from "../src/context-calls.js";
import { makeEnv, initGitRepo, write, FULL_DONE, type TestEnv } from "./helpers.js";
import type { Invoker } from "../src/adapters/types.js";
import type { SemanticRequest } from "../src/semantic-contract.js";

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

it("sends only original evidence to independent calls", async () => {
  const { options, task } = fixture();
  transport.mockImplementation(async (_: SemanticRequest) => {
    throw Error("missing evidence");
  });
  await runTeam({ ...options, task, soloAgent: "fe-member" });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(readContextCalls(options.runDir).rows[0]?.skill_expectation?.semantic?.outcome).toBe("unknown");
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
    await runTeam({ ...options, task, soloAgent: "fe-member" });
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
  Object.assign(options.project.agents["fe-member"]!, { runtime: "codex", model: "gpt-6.3-astra" });
  if (unrelated) write(path.join(env.root, ".agents/skills/music/SKILL.md"), "---\ndescription: Music\n---\nPRIVATE");
  const requests: SemanticRequest[] = [];
  transport.mockReset().mockImplementation(async (r: SemanticRequest) => {
    requests.push(r);
    const base = { purpose: r.purpose, basis: "original request", cites: ["s0"] };
    const ids = r.candidates.filter((c) => c.description.startsWith("Implement")).map((c) => c.id);
    const answer = r.purpose === "evaluate"
      ? { ...base, outcome: ids.length ? "classified" : "no_match",
          groups: ids.length ? r.candidates.map((c) => ({
            basis: base.basis, cites: base.cites, mode: ids.includes(c.id) ? "required" : "forbidden", ids: [c.id],
          })) : [] }
      : { ...base, outcome: ids.length && !omit ? "selected" : "no_match", selected: omit ? [] : ids, deferred: [] };
    return { callId: "s2-" + requests.length, model: "gpt-6.3-astra", usage: null, answer };
  });
  await runTeam({ ...options, task, soloAgent: "fe-member" });
  const record = { id: "run-1", ...readContextCalls(options.runDir) };
  const report = dailySkills([record]);
  expect(requests[0]?.candidates.map((c) => c.description)).toEqual(unrelated ? ["Music"] : []);
  expect(report.missed).toMatchObject({ denominator: 1, errors: omit ? 1 : 0 });
  expect(requests.map((r) => r.purpose)).toEqual(["evaluate", "select", "evaluate", "select"]);
  expect(record.rows[0]?.skill_tasks?.at(-1)?.assessment.find((g) => g.mode === "required")?.result).toBe(omit ? "missed" : "satisfied");
});
