import { it, expect } from "vitest";
import { cacheEval, prefixEvidence } from "../src/cache-eval.js";
import { buildSystemPrompt, EXECUTION_BOUNDARY } from "../src/prompt.js";
import { makeEnv, write } from "./helpers.js";
import path from "node:path";

it.each([true, false])("uses the same actual protocol prefix across dynamic workspace changes, solo=%s", (solo) => {
  const env = makeEnv();
  try {
    const p = env.project();
    if (solo) p.solo = "run";
    const agent = p.agents.lead!;
    const prompt = (sub: string) => buildSystemPrompt({ ...p, dir: path.join(env.repo, sub) }, agent);
    const a = prompt("one"),
      b = prompt("two");
    expect(a).not.toBe(b);
    const prefix = prefixEvidence(a, EXECUTION_BOUNDARY);
    expect(prefix).not.toBeNull();
    expect(prefix).toEqual(prefixEvidence(b, EXECUTION_BOUNDARY));
    expect(a.slice(0, a.indexOf(EXECUTION_BOUNDARY))).toContain("Never start a server");
    write(agent.agentMd, "Updated guidelines");
    expect(prefixEvidence(prompt("two"), EXECUTION_BOUNDARY)).not.toEqual(prefix);
  } finally {
    env.cleanup();
  }
});
it("weights hits by inclusive input and separates unknown and reset samples", () => {
  const sample = { runtime: "codex", model: "gpt-6.3-astra", phase: "resume", calls: 1 };
  const groups = cacheEval([
    { ...sample, usage: { inputTokens: 5, cacheReadTokens: 5 } },
    { ...sample, usage: { inputTokens: 90, cacheReadTokens: 0 } },
    { ...sample, usage: {} },
    { ...sample, phase: "fresh", usage: { inputTokens: 0, cacheReadTokens: 0 } },
    { ...sample, phase: "rotation", calls: 2, usage: { inputTokens: 1, cacheReadTokens: 5 } },
    {
      ...sample,
      runtime: "claude-code",
      model: "claude-opus-5-6",
      usage: { inputTokens: 1, cacheReadTokens: 5, cacheWriteTokens: 4 },
    },
    { ...sample, runtime: "claude-code", model: "claude-opus-5-6", usage: { inputTokens: 1, cacheReadTokens: 5 } },
  ]);
  expect(groups[0]).toMatchObject({
    attempts: 3,
    known: 2,
    read: 5,
    input: 100,
    rate: 0.05,
    coverage: 2 / 3,
    savings: null,
  });
  expect(groups[1]).toMatchObject({ rate: null, input: null, read: null, coverage: 0 });
  expect(groups[2]?.rate).toBeNull();
  expect(groups[3]).toMatchObject({ attempts: 2, known: 1, input: 10, read: 5, rate: 0.5 });
});

it("withholds unsafe group totals while keeping exact totals at the safe limit", () => {
  const sample = { runtime: "codex", model: "gpt-6.3-astra", phase: "resume", calls: 1 };
  const max = Number.MAX_SAFE_INTEGER;
  const large = { ...sample, usage: { inputTokens: max - 2, cacheReadTokens: 1 } };
  const hit = { ...sample, usage: { inputTokens: 0, cacheReadTokens: 1 } };
  const groups = cacheEval([
    large,
    hit,
    hit,
    { ...sample, usage: {} },
    { ...large, phase: "fresh" },
    { ...hit, phase: "fresh" },
  ]);
  expect(groups[0]).toMatchObject({
    attempts: 4,
    known: 0,
    coverage: 0,
    input: null,
    read: null,
    rate: null,
    unknown: { "unsafe group totals": 3, "missing input or cache read": 1 },
  });
  expect(groups[1]).toMatchObject({ known: 2, coverage: 1, input: max, read: 2, rate: 2 / max });
});

it.each([
  ["unknown", "gpt-6.3-astra"],
  ["codex", ""],
  ["codex", "   "],
  ["codex", " Unknown "],
])("withholds the rate for unresolved runtime %j or model %j", (runtime, model) => {
  const [group] = cacheEval([
    { runtime, model, phase: "resume", calls: 1, usage: { inputTokens: 1, cacheReadTokens: 1 } },
  ]);
  expect(group).toMatchObject({
    attempts: 1,
    known: 0,
    coverage: 0,
    input: null,
    read: null,
    rate: null,
    unknown: { "unknown runtime or model": 1 },
  });
});
