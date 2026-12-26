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
it.each([true, false])("withholds prefix evidence when the persona repeats the boundary heading, solo=%s", (solo) => {
  const env = makeEnv();
  try {
    const p = env.project();
    if (solo) p.solo = "run";
    const agent = p.agents.lead!;
    const prompt = (tail: string) => {
      write(agent.agentMd, `Guidelines\n\n${EXECUTION_BOUNDARY}\n\n${tail}`);
      return buildSystemPrompt(p, agent);
    };
    const a = prompt("first tail"),
      b = prompt("second tail");
    expect(a).not.toBe(b);
    // Cutting at the first match would hash both prompts to the same prefix.
    expect(prefixEvidence(a, EXECUTION_BOUNDARY)).toBeNull();
    expect(prefixEvidence(b, EXECUTION_BOUNDARY)).toBeNull();
  } finally {
    env.cleanup();
  }
});
it("weights hits by inclusive input and separates unknown and reset samples", () => {
  const sample = { runtime: "codex", model: "gpt-6.3-astra", phase: "resume", accounting: "attempt", calls: 1 };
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
  expect(groups[3]).toMatchObject({ attempts: 2, known: 1, input: 10, read: 5, write: 4, writeKnown: 1, rate: 0.5 });
});

it("keeps duplicate prefix evidence but excludes distinct retry calls from single-call attribution", () => {
  const sample = { runtime: "codex", model: "m", phase: "resume", accounting: "attempt", calls: 1 };
  const [group] = cacheEval([
    { ...sample, prefixes: [{ call: "a/1" }, { call: "a/1" }], usage: { inputTokens: 3, cacheReadTokens: 1 } },
    { ...sample, prefixes: [{ call: "b/1" }, { call: "b/2" }], usage: { inputTokens: 0, cacheReadTokens: 6 } },
  ]);
  expect(group).toMatchObject({
    attempts: 2, known: 1, coverage: 0.5, input: 4, read: 1, rate: 0.25,
    unknown: { "ambiguous call boundary": 1 },
  });
});

it("counts measured writes, occupancy and reload independently of the hit-rate denominator", () => {
  const sample = { runtime: "codex", model: "m", phase: "rotation", accounting: "attempt", calls: 1, window: 100 };
  const usage = { inputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 7 };
  const [first, later] = cacheEval([
    { ...sample, usage, after: 30, checkpointReloadTokens: 2 },
    { ...sample, usage: { cacheWriteTokens: 5 }, after: 24, checkpointReloadTokens: 3 },
    { ...sample, usage: {}, after: 101 },
    { ...sample, calls: 2, usage, after: 90, checkpointReloadTokens: 50 },
    { ...sample, phase: "post_rotation", usage: { cacheWriteTokens: 0 }, after: 0, checkpointReloadTokens: 0 },
  ]);
  expect(first).toMatchObject({
    known: 1, input: 4, read: 1, rate: 0.25, coverage: 0.25,
    write: 12, writeKnown: 2, writeUnit: "tokens",
    windowPeak: 30, windowKnown: 2, windowPeakUnit: "tokens",
    checkpointReload: { value: 5, unit: "tokens", known: 2, status: "measured" },
  });
  expect(later).toMatchObject({
    rate: null, write: 0, writeKnown: 1, windowPeak: 0, windowKnown: 1,
    checkpointReload: { value: 0, known: 1, status: "measured" },
  });
});

it("does not infer reload from storage bytes or replace missing measurements with zero", () => {
  const row = {
    runtime: "codex", model: "m", phase: "rotation", accounting: "attempt", calls: 1,
    usage: { inputTokens: 1, cacheReadTokens: 1 }, checkpointBytes: 4096,
  };
  const [group] = cacheEval([
    row,
    { ...row, after: 0, window: 0, usage: { cacheWriteTokens: -1 }, checkpointReloadTokens: 0.5 },
  ]);
  expect(group).toMatchObject({
    rate: 0.5, write: null, writeKnown: 0, windowPeak: null, windowKnown: 0,
    checkpointReload: {
      value: null, unit: "tokens", known: 0, status: "unknown", reason: "no measured checkpoint reload tokens",
    },
  });
});

it("withholds unsafe write and reload sums without discarding valid hits", () => {
  const row = { runtime: "codex", model: "m", phase: "resume", accounting: "attempt", calls: 1 };
  const [group] = cacheEval([Number.MAX_SAFE_INTEGER, 1].map((n) => ({
    ...row, usage: { inputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: n }, checkpointReloadTokens: n,
  })));
  expect(group).toMatchObject({
    rate: 0.5, write: null, writeKnown: 0,
    checkpointReload: { value: null, known: 0, status: "unknown", reason: "unsafe reload total" },
  });
});

it("withholds unsafe group totals while keeping exact totals at the safe limit", () => {
  const sample = { runtime: "codex", model: "gpt-6.3-astra", phase: "resume", accounting: "attempt", calls: 1 };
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
    { runtime, model, phase: "resume", accounting: "attempt", calls: 1, usage: { inputTokens: 1, cacheReadTokens: 1 } },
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
