import { dailySkills } from "../src/skill-assessment.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { prepareTask } from "../src/task.js";
import { outboxDir } from "../src/policy.js";
import { groupIntentTasks, readContextCalls } from "../src/context-calls.js";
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
function document() {
  const request = "更新Makefile，不改測試，執行驗證";
  const limits = { revision: 1, deny: ["write-test"], readOnly: false };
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
          role: "fe-member",
          phase: "edit",
          action: "write-product",
          sourceId: "s",
          pathIds: ["p0", "p1"],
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
      at: 1,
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
  const invoker: Invoker = async (i) => {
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
  };
}

it.each(["missed", "wrong_load"] as const)("counts one %s across expanding inventories", async fault => {
  const { options, task } = fixture();
  Object.assign(options.project.agents["fe-member"]!, { runtime: "codex", model: "gpt-6.3-astra" });
  write(path.join(env.root, ".agents/skills/x/SKILL.md"), "---\ndescription: local guide\n---\nLOCAL GUIDE\n");
  let calls = 0;
  transport.mockReset().mockImplementation(async (r: SemanticRequest) => {
    const reason = { basis: "original request", cites: ["s0"] };
    const first = r.candidates.length === 1;
    const groups = r.candidates.map(c => ({
      ...reason,
      ...(c.description.startsWith("Implement") ? { need:change, requirement:fresh("r2") }
        : c.description === "local guide" && fault === "missed"
          ? {need:verify, requirement:first ? fresh("r1") : continued}
          : {need:null,requirement:null}),
      ids: [c.id],
      mode: c.description.startsWith("Implement") || (c.description === "local guide" && fault === "missed")
        ? "required" : "forbidden",
    }));
    const selected = r.candidates
      .filter(c => c.description.startsWith("Implement") || (fault === "wrong_load" && c.description === "local guide"))
      .map(c => c.id);
    const answer = r.purpose === "evaluate"
      ? { ...reason, purpose: r.purpose, outcome: "classified", groups }
      : { ...reason, purpose: r.purpose, outcome: first ? "insufficient" : "selected",
          selected: first ? [] : selected, deferred: [] };
    return { callId: "receipt-" + ++calls, model: "gpt-6.3-astra", usage: { inputTokens: 7 }, answer };
  });
  await runTeam({ ...options, task, soloAgent: "fe-member" });
  const record = { id: "run-1", ...readContextCalls(options.runDir) };
  const file = path.join(options.runDir, "context-calls.jsonl");
  const before = fs.readFileSync(file, "utf8");
  const report = dailySkills([record, record], groupIntentTasks);
  expect(dailySkills([record])).toEqual(report);
  expect(report.semanticUsage).toHaveLength(4);
  expect(report.cases.map(c => c.expected?.length)).toEqual([1, 4]);
  expect(report.cases.flatMap(c => c.findings)).toHaveLength(4);
  expect(transport).toHaveBeenCalledTimes(4);
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  expect(report).toMatchObject({
    missed: fault === "missed" ? { errors: 1, denominator: 2 } : { errors: 0, denominator: 1 },
    wrong_load: fault === "wrong_load" ? { errors: 1, denominator: 3 } : { errors: 0, denominator: 2 },
    coverage: 1, unknown: 0, unknownReasons: {},
  });
});

const fresh = (id:string) => ({id,relation:"new",prior:null});
const continued = {id:"r1",relation:"continue",prior:"r1"};
const change = { kind: "change", source: "s0", quote: "更新Makefile" };
const verify = { kind: "verify", source: "s0", quote: "執行驗證" };
it.each(["implement the requested change", "carry out the requested change", "完成這次要求的修改"].flatMap(basis => [
  { delivery: "b", errors: 0, basis },
  { delivery: "a", errors: 0, basis },
  { delivery: "none", errors: 1, basis },
]))("counts one expanded required group when delivering $delivery ($basis)", async ({ delivery, errors, basis }) => {
  const { options, task } = fixture();
  Object.assign(options.project.agents["fe-member"]!, { runtime: "codex", model: "gpt-6.3-astra" });
  write(path.join(env.root, ".agents/skills/a/SKILL.md"), "---\ndescription: local implementation\n---\nLOCAL GUIDE\n");
  const inventories: string[][] = [];
  let calls = 0;
  transport.mockReset().mockImplementation(async (r: SemanticRequest) => {
    const reason = { basis: "implement the requested change", cites: ["s0"] };
    const equivalents = r.candidates.flatMap(({ id, description }) => {
      if (description === "local implementation") return [{ id, label: "a" }];
      if (description.startsWith("Implement")) return [{ id, label: "implementation" }];
      return [];
    });
    const ids = equivalents.map(c => c.id);
    const receipt = { callId: "receipt-" + ++calls, model: "gpt-6.3-astra", usage: { inputTokens: 7 } };
    if (r.purpose === "evaluate") {
      inventories.push(equivalents.map(c => c.label));
      const groups = [
        { ...reason, basis: r.candidates.length === 1 ? basis : reason.basis, mode: "required", ids, need: change, requirement:r.history ? continued : fresh("r1") },
        ...r.candidates.filter(c => !ids.includes(c.id)).map(c => ({ ...reason, need: null, requirement:null, mode: "forbidden", ids: [c.id] })),
      ];
      return { ...receipt, answer: { ...reason, purpose: r.purpose, outcome: "classified", groups } };
    }
    const first = r.candidates.length === 1;
    const target = delivery === "b" ? "implementation" : delivery;
    const selected = first ? [] : equivalents.filter(c => c.label === target).map(c => c.id);
    const outcome = first ? "insufficient" : selected.length ? "selected" : "no_match";
    return { ...receipt, answer: { ...reason, purpose: r.purpose, outcome, selected, deferred: [] } };
  });
  await runTeam({ ...options, task, soloAgent: "fe-member" });
  const report = dailySkills([{ id: "run-1", ...readContextCalls(options.runDir) }], groupIntentTasks);
  expect.soft(inventories).toEqual([["a"], ["a", "implementation"]]);
  expect.soft(report.semanticUsage).toHaveLength(4);
  // #615: a required method that the model leaves out is still loaded, and still counts as missed.
  expect.soft(report.cases.flatMap(c => c.findings).some(f => f.actual === "full")).toBe(true);
  const sent = readContextCalls(options.runDir).rows[0]!.sources.filter(s => s.kind === "skill" && s.sent === "full");
  expect.soft(sent.map(s => !!s.reconciled)).toEqual([delivery === "none"]);
  expect.soft(report).toMatchObject({
    missed: { errors, denominator: 1 },
    wrong_load: { errors: 0, denominator: 2 },
    coverage: 1, unknown: 0, unknownReasons: {},
  });
});

it.each(["intersection", "different need"])("keeps independent requirements for %s", async variant => {
  const { options, task } = fixture();
  Object.assign(options.project.agents["fe-member"]!, { runtime: "codex", model: "gpt-6.3-astra" });
  for (const name of ["a", "x"]) {
    write(path.join(env.root, ".agents/skills", name, "SKILL.md"), `---\ndescription: local ${name}\n---\nGUIDE ${name}\n`);
  }
  let calls = 0;
  transport.mockReset().mockImplementation(async (r: SemanticRequest) => {
    const first = r.candidates.length === 2;
    const reason = { basis: "implement change", cites: ["s0"] };
    const required = r.candidates.filter(c => c.description === "local a" ||
      (first && variant === "intersection" && c.description === "local x") || c.description.startsWith("Implement"));
    const groups = [
      // Same source and explanation. The evaluator distinguishes the requirements.
      { ...reason, mode: "required", ids: required.map(c => c.id), need: first ? verify : change, requirement:fresh(first ? "r1" : "r2") },
      ...(!first && variant === "different need"
        ? [{ ...reason, mode: "required", ids: required.slice(0, 1).map(c => c.id), need: verify, requirement:continued }] : []),
      ...r.candidates.filter(c => !required.includes(c)).map(c => ({ ...reason, need: null, requirement:null, mode: "forbidden", ids: [c.id] })),
    ];
    const selected = r.candidates.filter(c => c.description.startsWith("Implement") || c.description === "local x");
    const answer = r.purpose === "evaluate"
      ? { ...reason, purpose: r.purpose, outcome: "classified", groups }
      : { ...reason, purpose: r.purpose, outcome: first ? "insufficient" : "selected",
          selected: first ? [] : selected.map(c => c.id), deferred: [] };
    return { callId: "receipt-" + ++calls, model: "gpt-6.3-astra", usage: { inputTokens: 7 }, answer };
  });
  await runTeam({ ...options, task, soloAgent: "fe-member" });
  const report = dailySkills([{ id: "run-1", ...readContextCalls(options.runDir) }], groupIntentTasks);
  expect(report.semanticUsage).toHaveLength(4);
  expect(report).toMatchObject({
    missed: { errors: variant === "intersection" ? 0 : 1, denominator: 2 },
    wrong_load: { errors: 1, denominator: 3 },
    coverage: 1, unknown: 0,
  });
});
