// #290 P1: the model calls that are not wakes (classification, independent review, `call`) leave the same kind of record.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import { buildCodexInvocation } from "../src/adapters/codex.js";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/types.js";
import { type AssembleWakeInput, PIPELINE_MEMORY_DEFAULTS } from "../src/assemble-wake.js";
import { callAgent } from "../src/call.js";
import { classify } from "../src/classify.js";
import { resolveProject } from "../src/config.js";
import { evaluateSelection, parseCases } from "../src/context-accuracy.js";
import { appendContextCall, CONTEXT_CALLS_FILE, type ContextCall, contextCall, readContextCalls } from "../src/context-calls.js";
import { sha256Of } from "../src/context-manifest.js";
import { retrieveMemoryDefault, setRetrieveMemoryForTest } from "../src/memory-retrieval.js";
import { PLAYBOOKS } from "../src/playbook.js";
import { MEMORY_INDEX_LIMIT, PERSONA_LIMIT } from "../src/prompt.js";
import { startRecovery } from "../src/recovery.js";
import { reviewContext } from "../src/review-context.js";
import { submitReview } from "../src/review-submit.js";
import { makeEnv, plainMemorySnapshot, write, type TestEnv } from "./helpers.js";
import { makeReviewFixture, type FixtureOptions } from "./review-fixture.js";

let env: TestEnv;
beforeEach(() => setRetrieveMemoryForTest((q, a, st, _d, extra, scopes) => retrieveMemoryDefault(q, a, st, { snapshot: plainMemorySnapshot }, extra, scopes)));
afterEach(() => {
  setRetrieveMemoryForTest(undefined);
  env.cleanup();
});

const ok = (text = "ok"): WakeResult => ({ ok: true, text, exitCode: 0, timedOut: false });
/** The real adapter builds the final request and reports it. */
const adapter = (i: WakeInput) => (i.agent.runtime === "codex" ? buildCodexInvocation(i) : buildClaudeInvocation(i));
const one = (row: ContextCall, id: string) => row.sources.find((s) => s.id === id);

describe("call", () => {
  const run = async (over: Partial<Parameters<typeof callAgent>[0]> = {}, answer: (i: WakeInput, n: number) => WakeResult = () => ok()) => {
    const said: string[] = [];
    let n = 0;
    const invoker: Invoker = async (i) => {
      adapter(i);
      return answer(i, ++n);
    };
    const r = await callAgent({ home: env.home, agent: "fe-member", task: "quartz question", dir: env.repo, invoker, say: (s) => said.push(s), sleep: async () => {}, ...over });
    return { r, said, rows: readContextCalls(r.callDir).rows };
  };
  const memory = () => path.join(env.home, "memory", "fe-member");

  it.each([false, true])("records what it was given, in its own folder (readOnly %s)", async (readOnly) => {
    env = makeEnv();
    write(path.join(memory(), "MEMORY.md"), "- [Lint](lint.md)\n");
    const { r, rows } = await run({ readOnly });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ purpose: "call", phase: "start", round: 0, attempt: 1, agent: "fe-member", runtime: "claude-code", verdict: "pass", model_received: "unknown" });
    expect(rows[0]!.call).toBe(`call:${r.callId}/1`);
    expect(one(rows[0]!, "task:original")).toMatchObject({ required: true, sent: "full", version: sha256Of("quartz question") });
    expect(one(rows[0]!, `memory:${memory()}`)).toMatchObject({ required: true, sent: "full", version: sha256Of("- [Lint](lint.md)") });
    expect(rows[0]!.sources.map((s) => s.id)).toEqual(expect.arrayContaining(["protocol:system", "persona:fe-member"]));
    expect(Boolean(one(rows[0]!, "protocol:read-only"))).toBe(readOnly);
    expect(fs.readFileSync(path.join(r.callDir, CONTEXT_CALLS_FILE), "utf8")).not.toContain("quartz question");
  });

  it("negative: a must-read cut at its limit fails, names the source and the reason, and does not stop the call", async () => {
    env = makeEnv();
    const index = `- rule ${"x".repeat(MEMORY_INDEX_LIMIT)} LAST RULE`;
    write(path.join(memory(), "MEMORY.md"), index);
    const { r, rows, said } = await run();
    expect(r.ok).toBe(true);
    expect(rows[0]).toMatchObject({ verdict: "fail", failed: [{ id: `memory:${memory()}`, stage: "limit", reason: `cut at ${MEMORY_INDEX_LIMIT} bytes` }] });
    expect(one(rows[0]!, `memory:${memory()}`)).toMatchObject({ sent: "partial", version: sha256Of(index) });
    expect(said.join("\n")).toContain("context-required-lost");
  });

  it.each(["(no MEMORY.md rules may be skipped) ", " ".repeat(MEMORY_INDEX_LIMIT)])("negative: a cut index is still a source, whatever is left of it (%#)", async (start) => {
    env = makeEnv();
    write(path.join(memory(), "MEMORY.md"), `${start}${"x".repeat(MEMORY_INDEX_LIMIT)}`);
    expect((await run()).rows[0]).toMatchObject({ verdict: "fail", failed: [{ id: `memory:${memory()}`, stage: "limit" }] });
  });

  it("lists no index when there is none", async () => {
    env = makeEnv();
    for (const readOnly of [false, true]) expect(one((await run({ readOnly })).rows[0]!, `memory:${memory()}`)).toBeUndefined();
  });

  it("keeps the notes over the budget and below the top K apart", async () => {
    env = makeEnv();
    for (const n of [1, 2, 3]) write(path.join(memory(), `note-${n}.md`), "quartz question\n");
    fs.writeFileSync(path.join(env.config, "projects", "demo", "project.yaml"),
      `dir: ${env.repo}\nteam: { lead: lead }\nagents: { lead: {} }\ndispatcher:\n  memory_retrieval: { enabled: true, top_k: 2 }\n  max_optional_bytes: 1\n`);
    let prompt = "";
    const { rows } = await run({ project: "demo" }, (i) => { prompt = i.userPrompt; return ok(); });
    const notes = rows[0]!.sources.filter((s) => s.id.startsWith("memret:"));
    expect(notes.map((s) => [s.selected, s.sent, s.stage]).sort()).toEqual([[false, "none", "retrieval"], [true, "none", "budget"], [true, "none", "budget"]]);
    expect(prompt).not.toContain("<memory_entry");
  });

  it("writes one row per attempt of a fallback chain, and unknown when the process did not start", async () => {
    env = makeEnv();
    const team = path.join(env.config, "preferences.yaml");
    fs.writeFileSync(team, fs.readFileSync(team, "utf8").replace("  fe-member:\n    runtime: claude-code\n", "  fe-member:\n    runtime: claude-code\n    fallback: [{ runtime: codex }]\n"));
    const { rows } = await run({}, (_i, n) => (n === 1 ? { ok: false, text: "", exitCode: null, timedOut: false, error: "limit", kind: "rate_limit" } : ok()));
    expect(rows.map((x) => [x.attempt, x.runtime, x.verdict])).toEqual([[1, "claude-code", "unknown"], [2, "codex", "pass"]]);
    expect(new Set(rows.map((x) => x.call)).size).toBe(2);
  });

  it("is unknown when the runtime may load the repo's own instructions", async () => {
    env = makeEnv();
    write(path.join(env.repo, "AGENTS.md"), "repo rules\n");
    expect((await run()).rows[0]).toMatchObject({ verdict: "unknown", unknown: [`instructions:${path.join(env.repo, "AGENTS.md")}`] });
    // It starts in an empty folder instead.
    expect((await run({ readOnly: true })).rows[0]).toMatchObject({ verdict: "pass" });
  });

  it("answers although the record cannot be written", async () => {
    env = makeEnv();
    const { r, said } = await run({}, (i) => { fs.mkdirSync(path.join(i.workDir, CONTEXT_CALLS_FILE)); return ok("answer"); });
    expect(r).toMatchObject({ ok: true, text: "answer" });
    expect(said.join("\n")).toContain("context-call-unrecorded");
  });
});

describe("classify", () => {
  const answer = JSON.stringify({ playbook: "fix", persona: null, skills: [], memory: { hint: "", scopes: [] }, tier: null, confidence: 0.8,
    reasons: { playbook: "x", persona: "x", skills: "x", memory: "x", tier: "x" } });
  function setup(): AssembleWakeInput {
    env = makeEnv();
    const project = env.project();
    project.pipeline = { enabled: true, maxReviewRounds: 2, commonAgent: { runtime: "codex", model: "gpt-5", effort: "low" } };
    for (const name of PLAYBOOKS) write(path.join(env.home, "playbooks", name, "PLAYBOOK.md"), `guide of ${name}\n`);
    const runDir = path.join(project.paths.runs, "r");
    fs.mkdirSync(runDir, { recursive: true });
    return { project, runDir, round: 1, agent: project.agents["fe-member"]!, repoDir: env.repo, query: "quartz", taskText: 'quartz "task"\n', settings: PIPELINE_MEMORY_DEFAULTS };
  }

  it("records the rules, the task and each candidate in the run, with the ids a wake uses", async () => {
    const input = setup();
    write(path.join(input.project.paths.skillsDir, "wire", "SKILL.md"), "---\ndescription: quartz wiring\n---\nbody\n");
    write(path.join(input.agent.memory.global!, "lint.md"), "quartz lint rule\n");
    const log: string[] = [];
    const plan = await classify(input, (event) => log.push(event), async (i) => { adapter(i); return ok(answer); });
    expect(plan.source).toBe("common-agent");
    const { rows, unreadable } = readContextCalls(input.runDir);
    expect([rows.length, unreadable]).toEqual([1, 0]);
    const row = rows[0]!;
    expect(row).toMatchObject({ purpose: "classify", phase: "start", agent: "classifier", runtime: "codex", model: "gpt-5", verdict: "pass" });
    expect(one(row, "task:original")).toMatchObject({ required: true, sent: "full", version: sha256Of('quartz "task"') });
    for (const name of PLAYBOOKS) expect(one(row, `playbook:${name}`)).toMatchObject({ required: true, sent: "full", version: sha256Of(`guide of ${name}\n`) });
    expect(one(row, "memret:global:lint.md")).toMatchObject({ sent: "full", scope: "global", version: sha256Of("quartz lint rule\n") });
    // Offered by its summary only: that is not the skill.
    expect(one(row, "skill:wire")).toMatchObject({ required: false, sent: "partial", stage: "limit", scope: "project" });
    expect(row.sources.filter((s) => s.id === "task:original")).toHaveLength(1);
    expect(log).toEqual(["stage-start", "stage-end"]);
    // A saved plan is reused without a call.
    await classify(input, () => {}, async () => { throw new Error("not called"); });
    expect(readContextCalls(input.runDir).rows).toHaveLength(1);
  });

  it("keeps the version of the original task and says that its playbook line was withheld", async () => {
    const input = setup();
    input.taskText = "---\nplaybook: fix\n---\nquartz task\n";
    await classify(input, () => {}, async (i) => { adapter(i); return ok(answer); });
    const row = readContextCalls(input.runDir).rows[0]!;
    expect(one(row, "task:original")).toMatchObject({ sent: "partial", stage: "task", version: sha256Of(input.taskText.trim()) });
    expect(one(row, "task:original")!.reason).toContain("playbook");
  });

  it("keeps a candidate that has the classifier's own name apart from its role", async () => {
    const input = setup();
    write(path.join(env.config, "agents", "classifier", "AGENT.md"), "---\ndescription: quartz sorting\n---\nrole\n");
    await classify(input, () => {}, async (i) => { adapter(i); return ok(answer); });
    const row = readContextCalls(input.runDir).rows[0]!;
    expect(one(row, "persona:classifier")).toMatchObject({ required: true, sent: "full" });
    expect(one(row, "persona:classifier#2")).toMatchObject({ required: false, sent: "partial", stage: "limit" });
  });

  it("is never a pass when not every skill could be listed", async () => {
    const input = setup();
    for (let n = 0; n < 129; n++) fs.mkdirSync(path.join(input.project.paths.skillsDir, `s${n}`), { recursive: true });
    await classify(input, () => {}, async (i) => { adapter(i); return ok(answer); });
    expect(readContextCalls(input.runDir).rows[0]).toMatchObject({ verdict: "unknown", incomplete: expect.stringContaining("Skill discovery exceeded 128 entries") });
  });

  it("is never a pass when the request was not seen", async () => {
    const input = setup();
    await classify(input, () => {}, async () => ok(answer));
    expect(readContextCalls(input.runDir).rows[0]).toMatchObject({ purpose: "classify", verdict: "unknown", request_sha256: null });
  });
});

describe("review", () => {
  const PASS = "Fine.\nREVIEW_VERDICT: pass";
  async function review(o: FixtureOptions = {}, prep: (fx: ReturnType<typeof makeReviewFixture>) => void = () => {}) {
    const fx = makeReviewFixture({ teamRun: true, ...o });
    env = fx.env;
    prep(fx);
    const said: string[] = [];
    const invoker: Invoker = async (i) => { adapter(i); return ok(PASS); };
    const r = await submitReview({ home: env.home, project: "demo", implRunId: fx.runId, reviewer: "fe-member", invoker, say: (s) => said.push(s), idGen: () => "rev-1" });
    return { fx, r, said, rows: readContextCalls(fx.runDir).rows };
  }

  it("records the requirements, the rules and the diff in the run it reviews", async () => {
    const { fx, r, rows } = await review({ task: "Add the feature.\n" });
    expect(r.ok).toBe(true);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ purpose: "review", phase: "during", call: "review:rev-1/1", agent: "fe-member", runtime: "codex", verdict: "pass" });
    expect(one(row, "task:original")).toMatchObject({ required: true, sent: "full", version: sha256Of(fs.readFileSync(path.join(fx.runDir, "task.md"), "utf8").trim()) });
    for (const id of ["protocol:system", "persona:fe-member", "review:instructions", "review:checkout"]) expect(one(row, id)).toMatchObject({ required: true, sent: "full" });
    expect(one(row, "review:diff")).toMatchObject({ required: false, sent: "full" });
    expect(row.sources.filter((s) => s.id === "task:original")).toHaveLength(1);
  });

  it("gives the repo's own instructions the id a wake in the project folder uses", async () => {
    const { fx, rows } = await review({}, (f) => { f.fix("AGENTS.md", "repo rules\n"); });
    expect(one(rows[0]!, `instructions:${path.join(fx.env.repo, "AGENTS.md")}`)).toMatchObject({ required: true, sent: "full", version: sha256Of("repo rules") });
  });

  it("gives them the id of the worktree the run's own wakes were in", async () => {
    const id = "instructions:/runs/x/worktrees/lead/AGENTS.md";
    const { fx, rows } = await review({}, (f) => {
      f.fix("AGENTS.md", "repo rules\n");
      appendContextCall(f.runDir, contextCall({
        call: "w/1", round: 1, attempt: 1, agent: "lead", runtime: "codex", model: null, phase: "start", request: undefined, started: true, lookups: { coverage: "opaque", gaps: [], events: [] },
        sources: [{ id, kind: "instructions", required: true, selected: true, version: sha256Of("older rules") }],
      }));
    });
    const row = rows.find((x) => x.purpose === "review")!;
    expect(one(row, id)).toMatchObject({ required: true, sent: "full", version: sha256Of("repo rules") });
    expect(one(row, `instructions:${path.join(fx.env.repo, "AGENTS.md")}`)).toBeUndefined();
  });

  it("sees the final request of a review with recovery evidence too", async () => {
    const { r, rows } = await review({ teamRun: false }, (f) => f.setState((s) => { s.recovery = startRecovery(f.runDir, "a".repeat(64)); }));
    expect(r).toMatchObject({ ok: false, reason: "invalid-evidence" }); // the plain reply has no evidence; the call was made
    expect(rows[0]).toMatchObject({ purpose: "review", verdict: "pass" });
    expect(rows[0]!.request_sha256).not.toBeNull();
  });

  it("negative: a reviewer role text cut at its limit fails with the source and the reason, and the evaluation blocks on it", async () => {
    const role = `# role ${"x".repeat(PERSONA_LIMIT)} LAST RULE`;
    const { fx, r, said, rows } = await review({}, (f) => write(path.join(f.env.config, "agents", "fe-member", "AGENT.md"), role));
    expect(r.ok).toBe(true);
    expect(rows[0]).toMatchObject({ verdict: "fail", failed: [{ id: "persona:fe-member", stage: "limit", reason: `cut at ${PERSONA_LIMIT} bytes` }] });
    expect(said.join("\n")).toContain("context-required-lost");
    const report = evaluateSelection(parseCases({ schema_version: 1, cases: [{
      id: "cut", set: "holdout", workdir: "w", task_type: "review", phase: "during", evidence: "test", run: path.basename(fx.runDir), call: rows[0]!.call,
      expect: [{ id: "persona:fe-member", version: sha256Of(role), must: true }], forbid: [] }] }), path.dirname(fx.runDir));
    expect(report.status).toBe("blocked");
    expect(report.blocking).toEqual(["cut: missed persona:fe-member"]);
  });

  it("gives the reviewer's own persona, skills and notes the ids, versions and losses a wake would", () => {
    env = makeEnv();
    const dir = path.join(env.config, "agents", "qa-member", "personas");
    const shared = "---\nlyceum: {reviewers: [qa-member]}\n---\n";
    const big = `${shared}big ${"y".repeat(20_000)}`;
    write(path.join(dir, "api", "persona.yaml"), "keywords: [quartz]\nskills: [lint, ghost, big]\n");
    write(path.join(dir, "api", "AGENT.md"), "api role\n");
    write(path.join(dir, "ui", "persona.yaml"), "keywords: [button]\n");
    write(path.join(dir, "ui", "AGENT.md"), "ui role\n");
    write(path.join(env.config, "skills", "lint", "SKILL.md"), `${shared}lint body\n`);
    write(path.join(env.config, "skills", "big", "SKILL.md"), big);
    const { sources, text } = reviewContext(resolveProject(fs.realpathSync(env.home), "demo"), "qa-member", [{ label: "task", bytes: Buffer.from("quartz task") }], []);
    const by = new Map(sources.map((s) => [s.id, s]));
    expect(by.get("persona:api")).toMatchObject({ selected: true, scope: "global", version: sha256Of("api role") });
    expect(by.get("skill:lint")).toMatchObject({ selected: true, scope: "global", version: sha256Of(`${shared}lint body`) });
    for (const s of sources) if (s.text !== undefined) expect(text).toContain(s.text);
    expect(by.get("persona:ui")).toMatchObject({ selected: false, loss: { stage: "selection" } });
    expect(by.get("skill:ghost")).toMatchObject({ selected: false, version: null, loss: { stage: "resolve" } });
    expect(by.get("skill:big")).toMatchObject({ selected: true, version: sha256Of(big), loss: { stage: "limit" } });
  });

  it("negative: no source a reviewer could have had vanishes without a reason", () => {
    env = makeEnv();
    const home = fs.realpathSync(env.home);
    const skill = (name: string, keywords: string, body: string) =>
      write(path.join(env.config, "skills", name, "SKILL.md"), `---\nlyceum: {reviewers: [qa-member], keywords: [${keywords}]}\n---\n${body}`);
    skill("big", "quartz", "y".repeat(20_000));
    skill("idle", "button", "idle");
    const dir = path.join(env.config, "agents", "qa-member", "personas", "api");
    write(path.join(dir, "persona.yaml"), "keywords: [quartz]\n");
    write(path.join(dir, "AGENT.md"), "api role\n");
    for (const n of [1, 2]) write(path.join(home,"memory/.personas/qa-member/api/memory", `n${n}.md`), "quartz note\n");
    const project = resolveProject(home, "demo");
    project.dispatcher.memory_retrieval = { enabled: true, top_k: 1 } as never;
    const task = [{ label: "task", bytes: Buffer.from("quartz task") }];
    const { sources, manifest } = reviewContext(project, "qa-member", task, []);
    const by = new Map(sources.map((s) => [s.id, s]));
    expect(by.get("skill:big")).toMatchObject({ selected: true, loss: { stage: "limit" } });
    expect(by.get("skill:idle")).toMatchObject({ selected: false, loss: { stage: "selection" } });
    const notes = sources.filter((s) => s.id.startsWith("memret:"));
    expect(notes.map((s) => [s.selected, s.loss?.stage])).toEqual([[true, undefined], [false, "retrieval"]]);
    expect(manifest.included.filter((x) => x.source.includes(":memory:"))).toHaveLength(1); // still the top 1
    write(path.join(dir, "AGENT.md"), "\n");
    expect(reviewContext(project, "qa-member", task, []).sources.find((s) => s.id === "persona:api")).toMatchObject({ selected: true, loss: { stage: "resolve" } });
  });
});

it("negative: a reviewer's unusable persona and an unlisted skill folder are recorded", () => {
  env = makeEnv();
  const home = fs.realpathSync(env.home);
  write(path.join(env.config, "agents", "qa-member", "personas", "bad", "persona.yaml"), "keywords: 1\n");
  const context = () => reviewContext(resolveProject(home, "demo"), "qa-member", [{ label: "task", bytes: Buffer.from("quartz") }], []);
  expect(context().gaps).toEqual([]);
  expect(context().sources).toContainEqual(expect.objectContaining({ id: "persona:bad", selected: false, loss: { stage: "resolve", reason: "invalid-metadata" } }));
  // The same name in both scopes: neither may hide the other.
  write(path.join(env.config, "projects", "demo", "agents", "qa-member", "personas", "bad", "persona.yaml"), "keywords: 1\n");
  const bad = context().sources.filter((s) => s.id.startsWith("persona:bad"));
  expect(new Set(bad.map((s) => s.id)).size).toBe(2);
  expect(bad.map((s) => s.scope).sort()).toEqual(["global", "project"]);
  for (let n = 0; n < 129; n++) fs.mkdirSync(path.join(env.config, "skills", `s${n}`), { recursive: true });
  expect(context().gaps.join()).toContain("Skill discovery exceeded 128 entries");
});

it("reads a record written before `purpose` as a wake", () => {
  env = makeEnv();
  const row = { schema_version: 1, call: "a/1", at: "x", round: 1, attempt: 1, agent: "x", runtime: null, model: null, phase: "start", request_sha256: null, model_received: "unknown",
    runtime_lookups: { coverage: "opaque", gaps: [], events: [] }, sources: [], verdict: "unknown", failed: [], unknown: [] };
  write(path.join(env.root, CONTEXT_CALLS_FILE), `${JSON.stringify(row)}\n`);
  expect(readContextCalls(env.root)).toMatchObject({ unreadable: 0, rows: [{ purpose: "wake" }] });
});
