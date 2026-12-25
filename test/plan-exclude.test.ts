// #290 AC-b (a plan's exclusions take effect and leave a reason) and AC-c (a read-only task has no diff to review).
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Invoker, WakeInput } from "../src/adapters/types.js";
import { assembleWake, PIPELINE_MEMORY_DEFAULTS, type AssembleWakeInput } from "../src/assemble-wake.js";
import { classify } from "../src/classify.js";
import { resolveProject } from "../src/config.js";
import { runTeam } from "../src/dispatcher.js";
import { knowledgeFor } from "../src/knowledge.js";
import { retrieveMemoryDefault, setRetrieveMemoryForTest } from "../src/memory-retrieval.js";
import { PLAYBOOKS } from "../src/playbook.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { hasNoDiff, isReadOnlyTask, prepareTask } from "../src/task.js";
import { FULL_DONE, makeEnv, plainMemorySnapshot, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
beforeEach(() => {
  env = makeEnv();
  setRetrieveMemoryForTest((q, a, st, _d, extra, scopes) => retrieveMemoryDefault(q, a, st, { snapshot: plainMemorySnapshot }, extra, scopes));
});
afterEach(() => {
  setRetrieveMemoryForTest(undefined);
  env.cleanup();
});

const answer = {
  playbook: "investigate",
  persona: null,
  skills: [] as string[],
  memory: { hint: "", scopes: [] },
  tier: null,
  confidence: 0.98,
  reasons: { playbook: "x", persona: "x", skills: "x", memory: "x", tier: "x" },
};
const NOTE = "memret:project:lint-new-files.md";

function setup(taskText = "quartz lint estimate"): AssembleWakeInput {
  // Domain notes are only read below a home without links (macOS temp folders have one).
  const project = resolveProject(fs.realpathSync(env.home), "demo");
  project.pipeline = { enabled: true, maxReviewRounds: 2, commonAgent: { runtime: "codex", model: "gpt-5" } };
  for (const name of PLAYBOOKS) write(path.join(env.home, "playbooks", name, "PLAYBOOK.md"), name);
  const agent = project.agents["fe-member"]!;
  agent.memory.project = path.join(project.paths.root, "memory", "fe-member");
  write(path.join(agent.memory.project, "lint-new-files.md"), "quartz lint for new files\n");
  write(path.join(agent.memory.project, "estimate.md"), "quartz estimate format\n");
  for (const name of ["format", "audit"]) write(path.join(project.paths.skillsDir, name, "SKILL.md"), `${name} body`);
  const runDir = path.join(project.paths.runs, "r");
  fs.mkdirSync(runDir, { recursive: true });
  return { project, agent, runDir, round: 1, repoDir: env.repo, query: taskText, taskText, settings: PIPELINE_MEMORY_DEFAULTS };
}
const reply = (over: object) => vi.fn(async (_: WakeInput) => ({ ok: true, text: JSON.stringify({ ...answer, ...over }), exitCode: 0, timedOut: false }));

describe("AC-b: plan exclusions", () => {
  it("does not load an excluded memory and keeps it in the manifest with the plan's reason", async () => {
    const input = setup();
    const plan = await classify(input, vi.fn(), reply({ exclude: [{ id: NOTE, reason: "only for tasks that add files" }] }));
    expect(plan.source).toBe("common-agent");
    const wake = assembleWake({ ...input, plan });
    expect(wake.retrieved.entries.map((e) => e.rel)).toEqual(["estimate.md"]);
    expect(wake.manifest.items.find((i) => i.id === NOTE)).toMatchObject({ shown: false, exclusion: { stage: "plan", reason: "only for tasks that add files" } });
    expect(wake.manifest.items.find((i) => i.id.endsWith("estimate.md"))).toMatchObject({ shown: true });
  });

  it("ties an exclusion to the file, not to an id another folder's note can take over", async () => {
    const input = setup();
    const persona = path.join(input.project.paths.agentsDir, "custom");
    write(path.join(persona, "AGENT.md"), "custom");
    write(path.join(input.project.paths.root,"memory","custom","lint-new-files.md"), "quartz lint quartz lint custom rule\n");
    const plan = await classify(input, vi.fn(), reply({ persona: "custom", exclude: [{ id: NOTE, reason: "unrelated" }] }));
    // An explicit persona adds its own memory next to the agent's: two notes named lint-new-files.md.
    const wake = assembleWake({ ...input, override: "custom", plan });
    const notes = wake.manifest.items.filter((i) => i.source.endsWith("lint-new-files.md"));
    expect(notes.map((i) => [i.source.includes(`${path.sep}custom${path.sep}`), i.shown]).sort()).toEqual([[false, false], [true, true]]);
    expect(new Set(notes.map((i) => i.id)).size).toBe(2);
    // The prompt items carry the same ids as the manifest.
    expect(wake.memoryItems.map((i) => i.id).sort()).toEqual(wake.manifest.items.filter((i) => i.kind === "memory" && i.shown).map((i) => i.id).sort());
  });

  it.each([
    ["an unlisted id", { exclude: [{ id: "memret:project:ghost.md", reason: "x" }] }],
    ["no reason", { exclude: [{ id: NOTE, reason: " " }] }],
    ["a skill both chosen and excluded", { skills: ["audit"], exclude: [{ id: "skill:audit", reason: "x" }] }],
  ])("rejects a plan with %s", async (_name, over) => {
    const plan = await classify(setup(), vi.fn(), reply(over));
    expect(plan).toMatchObject({ source: "deterministic", fallback_reason: "invalid-output" });
    expect(plan.choice.exclude).toBeUndefined();
  });

  it("never lets a plan exclude a skill the task asked for", async () => {
    const input = { ...setup(), taskSkills: ["audit"] };
    const plan = await classify(input, vi.fn(), reply({ exclude: [{ id: "skill:audit", reason: "not needed" }] }));
    expect(plan.source).toBe("common-agent");
    expect(plan.choice.exclude).toBeUndefined();
    expect(assembleWake({ ...input, plan }).skills.map((s) => s.name)).toEqual(["audit"]);
  });

  it("a skill directive added after planning wins over the exclusion", async () => {
    const input = setup();
    const plan = await classify(input, vi.fn(), reply({ exclude: [{ id: "skill:audit", reason: "no diff" }] }));
    expect(plan.choice.exclude).toHaveLength(1);
    expect(assembleWake({ ...input, plan, taskSkills: ["audit"] }).skills.map((s) => s.name)).toEqual(["audit"]);
  });

  it("excludes a domain note and a keyword skill, and offers both to the classifier", async () => {
    const input = setup();
    input.project.domains = [{ name: "deposit", reviewers: [] }];
    write(path.join(env.home, "domains", "deposit", "refund.md"), "---\ntitle: quartz lint refund\n---\nquartz lint refund flow\n");
    write(path.join(input.project.paths.skillsDir, "keyed", "SKILL.md"), "---\nlyceum: {keywords: [quartz]}\n---\nkeyed body");
    const open = knowledgeFor(input.project, input.taskText);
    const domain = open.items.find((i) => i.id.startsWith("domain:"))!.id;
    expect(open.items.map((i) => i.id)).toContain("skill:keyed");
    const invoke = reply({ exclude: [{ id: domain, reason: "deposit is unrelated" }, { id: "skill:keyed", reason: "unrelated" }] });
    const plan = await classify(input, vi.fn(), invoke);
    expect(plan.source).toBe("common-agent");
    expect(invoke.mock.calls[0]![0].userPrompt).toContain(domain);
    const gated = knowledgeFor(input.project, input.taskText, [], undefined, false, undefined, { exclude: plan.choice.exclude });
    expect(gated.items).toEqual([]);
    expect(gated.excluded.map((e) => [e.id, e.exclusion.reason])).toEqual([[domain, "deposit is unrelated"], ["skill:keyed", "unrelated"]]);
  });
});

describe("AC-b: an exclusion outlives the retrieval that found it", () => {
  const excluded = async (input: AssembleWakeInput, exclude: { id: string; reason: string }[]) => {
    const plan = await classify(input, vi.fn(), reply({ exclude }));
    expect(plan.choice.exclude).toHaveLength(exclude.length);
    return plan;
  };
  it.each([
    ["no longer matches", (i: AssembleWakeInput) => ({ ...i, query: "estimate" })],
    ["falls below the top K", (i: AssembleWakeInput) => {
      for (const n of [1, 2]) write(path.join(i.agent.memory.project!, `better-${n}.md`), "quartz estimate quartz estimate quartz\n");
      return { ...i, query: "quartz estimate", settings: { ...i.settings, topK: 1 } };
    }],
  ])("a memory that %s is still in the manifest with the plan's reason", async (_name, later) => {
    const input = setup();
    const plan = await excluded(input, [{ id: NOTE, reason: "unrelated" }]);
    const wake = assembleWake({ ...later(input), plan });
    const notes = wake.manifest.items.filter((i) => i.source.endsWith("lint-new-files.md"));
    expect(notes).toEqual([expect.objectContaining({ kind: "memory", scope: "project", shown: false, exclusion: { stage: "plan", reason: "unrelated" } })]);
    expect(wake.memoryItems.some((i) => i.content.includes("lint for new files"))).toBe(false);
    expect(wake.below.some((b) => b.id === notes[0]!.id)).toBe(false); // excluded by the plan, not merely ranked low
  });
  it("a skill that nothing asks for this time is still in the manifest", async () => {
    const input = setup();
    const plan = await excluded(input, [{ id: "skill:audit", reason: "no audit here" }]);
    const wake = assembleWake({ ...input, plan });
    expect(wake.skills).toEqual([]);
    expect(wake.manifest.items.filter((i) => i.id === "skill:audit")).toEqual([expect.objectContaining({ shown: false, exclusion: { stage: "plan", reason: "no audit here" } })]);
    expect(wake.manifest.missing_skills).toEqual([]);
  });
  it("a domain note that no longer matches is still reported as excluded, once", async () => {
    const input = setup();
    input.project.domains = [{ name: "deposit", reviewers: [] }];
    write(path.join(env.home, "domains", "deposit", "refund.md"), "quartz lint refund flow\n");
    const plan = await excluded(input, [{ id: "domain:deposit:refund", reason: "deposit is unrelated" }]);
    for (const query of ["something else entirely", input.taskText]) {
      const r = knowledgeFor(input.project, query, [], undefined, false, undefined, { exclude: plan.choice.exclude });
      expect(r.items).toEqual([]);
      expect(r.excluded.map((e) => [e.id, e.exclusion.reason])).toEqual([["domain:deposit:refund", "deposit is unrelated"]]);
    }
  });
});

describe("AC-c: a task that says there is no diff", () => {
  it.each([
    "唯讀任務，無 diff，不產出檔案", "唯讀任務：沒有 PR 或 commit 可看", "只讀分析，無任何 diff、PR 或分支", "唯讀評估，不涉及 PR", "唯讀任務，diff：無",
    "唯讀任務。不要 commit，也不要開 PR。", "唯讀任務，勿建立分支",
    "Read-only review. There is no diff.", "Read-only analysis without a PR, commit or branch.", "Read-only audit; no commits, no open pull requests.",
    "This is a read-only task. Do not commit and do not open a PR.", "Read-only estimate. Diff: none", "Read-only task. We don't have a diff yet.",
  ])("%j has none", (text) => expect(hasNoDiff(text)).toBe(true));
  it.each([
    "唯讀任務：審查 PR 12 的 diff", "唯讀任務：不要 commit，審查 PR 12", "唯讀審查分支 feat/x，沒有 PR", "唯讀任務：找出 diff 中沒有測試的地方", "唯讀任務：審查沒有合併的 PR 12",
    "唯讀任務：不要只看 diff，也要看測試",
    "Read-only review of PR 12. Do not commit.", "Read-only review: no PR yet, look at the branch feat/x", "Read-only review of the diff; no commits please.", "Read-only audit of commit abc1234",
    "Implement login. No diff.", "唯讀任務，如果沒有 diff 就回報", "唯讀任務：確認有無 diff", "Read-only task. If there is no diff, say so.", "Read-only task: no PR, branch feat/x is ready",
  ])("%j has one, or is not read-only", (text) => expect(hasNoDiff(text)).toBe(false));
});

describe("AC-c: a follow-up in a run that may already have changes", () => {
  it.each(["只讀估算、勿改檔、沒有 diff", "唯讀任務：估算另一個功能，勿改動檔案。", "Read-only estimate. No changes, no diff."])("%j has no diff", (text) => expect(hasNoDiff(text, true)).toBe(true));
  it.each(["唯讀任務：檢查剛才的改動", "唯讀審查：說明這些變更", "Read-only review of your changes", "Read-only task: explain what you did"])("%j has one", (text) => expect(hasNoDiff(text, true)).toBe(false));
});

describe("AC-c: read-only tasks", () => {
  it.each([
    "---\nread_only: true\n---\nEstimate", "---\nplaybook: investigate\n---\nEstimate", "估算人日，勿改檔。", "只讀任務：估算人日",
    "唯讀\n估算人日", "This is a read-only estimate.", "Estimate only. Do not modify files.",
  ])("recognizes %j", (text) => expect(isReadOnlyTask(text)).toBe(true));
  it.each(["修正唯讀欄位的樣式", "Fix the read-only field", "不要修改檔案 foo.ts，改 bar.ts", "Implement login"])(
    "leaves %j alone", (text) => expect(isReadOnlyTask(text)).toBe(false));

  const skills = (input: AssembleWakeInput) => {
    write(path.join(input.project.paths.skillsDir, "test-review", "SKILL.md"), "---\nlyceum: {needs: [diff]}\n---\nReview the tests in a change.");
    write(path.join(input.project.paths.skillsDir, "pr-look", "SKILL.md"), "---\ndescription: Review code changes for defects\n---\npr body");
  };
  it("drops a skill that declares it needs a diff, and notes the missing diff on one that only looks like it", async () => {
    const input = setup();
    skills(input);
    const plan = await classify(input, vi.fn(), reply({ skills: ["test-review", "pr-look"] }));
    const wake = assembleWake({ ...input, plan, noDiff: true });
    expect(wake.skills.map((s) => [s.name, s.noDiff])).toEqual([["pr-look", true]]);
    expect(wake.manifest.items.find((i) => i.id === "skill:test-review")).toMatchObject({ shown: false, exclusion: { stage: "task" } });
    expect(assembleWake({ ...input, plan }).skills.map((s) => [s.name, s.noDiff])).toEqual([["test-review", undefined], ["pr-look", undefined]]);
  });
  it("keeps a review skill the task names, with the note", () => {
    const input = setup();
    skills(input);
    expect(assembleWake({ ...input, taskSkills: ["test-review"], noDiff: true }).skills.map((s) => [s.name, s.noDiff])).toEqual([["test-review", true]]);
  });
});

describe("through a run", () => {
  const OK = { ok: true, text: "ok", exitCode: 0, timedOut: false };
  async function run(text: string, over: object, prep?: (i: AssembleWakeInput) => void) {
    const input = setup();
    prep?.(input);
    const { project } = input;
    const runDir = path.join(project.paths.runs, "run-290");
    const prompts: string[] = [];
    const invoker: Invoker = async (i) => {
      if (i.classifyOnly) return { ...OK, text: JSON.stringify({ ...answer, ...over }) };
      prompts.push(i.userPrompt);
      write(path.join(outboxDir(i.project, "fe-member"), `d${prompts.length}.md`), `---\ntype: done\nsubject: d\noutcome: completed\n---\n\n${FULL_DONE}`);
      return OK;
    };
    const opts = { project, runDir, soloAgent: "fe-member", invoker, log: () => {} };
    await runTeam({ ...opts, task: prepareTask({ text, cwd: env.root, runDir }) });
    const manifest = (n: number) => JSON.parse(fs.readFileSync(path.join(runDir, "stages", `assemble-r${n}`, "context-manifest.json"), "utf8"));
    return { prompts, manifest, followup: (t: string, reviewFix = false) => runTeam({ ...opts, resume: loadRunState(runDir), followup: { text: t }, ...(reviewFix ? { reviewFix } : {}) }) };
  }

  it("keeps an excluded memory out of the prompt, and stops excluding once the user follows up with other work", async () => {
    const r = await run("quartz lint estimate", { exclude: [{ id: NOTE, reason: "unrelated" }] });
    expect(r.prompts[0]).toContain("quartz estimate format");
    expect(r.prompts[0]).not.toContain("quartz lint for new files");
    expect(r.manifest(1).items).toContainEqual(expect.objectContaining({ id: NOTE, shown: false, exclusion: { stage: "plan", reason: "unrelated" } }));
    await r.followup("now add quartz lint files");
    expect(r.prompts[1]).toContain("quartz lint for new files");
  });

  const looksLikeReview = (i: AssembleWakeInput) =>
    write(path.join(i.project.paths.skillsDir, "pr-look", "SKILL.md"), "---\ndescription: Review code changes for defects\n---\npr body");
  it("tells the agent there is no diff when a read-only task loads a review skill", async () => {
    const r = await run("quartz 估算，勿改檔。", { skills: ["pr-look"] }, looksLikeReview);
    expect(r.prompts[0]).toContain("pr body");
    expect(r.prompts[0]).toContain("[no diff:");
  });
  it("does not load a skill that needs a diff when the task says there is none, and says why in the manifest", async () => {
    const r = await run("唯讀任務，無 diff，不產出檔案", { skills: ["test-review"] }, (i) =>
      write(path.join(i.project.paths.skillsDir, "test-review", "SKILL.md"), "---\nlyceum: {needs: [diff]}\n---\nReview the tests in a change."));
    expect(r.prompts[0]).not.toContain("Review the tests in a change.");
    expect(r.manifest(1).items).toContainEqual(expect.objectContaining({ id: "skill:test-review", shown: false, exclusion: { stage: "task", reason: expect.stringContaining("no diff") } }));
  });
  describe("a follow-up is judged by its own words", () => {
    const BODY = "Review the tests in a change.";
    const needsDiff = (i: AssembleWakeInput) => write(path.join(i.project.paths.skillsDir, "test-review", "SKILL.md"), `---\nlyceum: {needs: [diff]}\n---\n${BODY}`);
    it("work, then a read-only task without a diff: the skill is left out, with the reason", async () => {
      const r = await run("Implement quartz", { skills: ["test-review"] }, needsDiff);
      expect(r.prompts[0]).toContain(BODY);
      await r.followup("只讀估算、勿改檔、沒有 diff");
      expect(r.prompts[1]).not.toContain(BODY);
      expect(r.manifest(2).items).toContainEqual(expect.objectContaining({ id: "skill:test-review", shown: false, exclusion: { stage: "task", reason: expect.stringContaining("no diff") } }));
    });
    it.each(["Implement it now", "唯讀任務：檢查剛才的改動"])("a read-only task without a diff, then %j: the skill is loaded", async (text) => {
      const r = await run("唯讀任務，無 diff", { skills: ["test-review"] }, needsDiff);
      expect(r.prompts[0]).not.toContain(BODY);
      await r.followup(text);
      expect(r.prompts[1]).toContain(BODY);
    });
    it("a skill that only looks like a review is loaded with the note", async () => {
      const r = await run("Implement quartz", { skills: ["pr-look"] }, looksLikeReview);
      expect(r.prompts[0]).not.toContain("[no diff:");
      await r.followup("只讀估算、勿改檔、沒有 diff");
      expect(r.prompts[1]).toContain("[no diff:");
    });
    it("a review fix has a change to look at, whatever its text says", async () => {
      const r = await run("唯讀任務，無 diff", { skills: ["test-review"] }, needsDiff);
      await r.followup("唯讀任務，無 diff", true);
      expect(r.prompts[1]).toContain(BODY);
    });
  });
  it.each(["唯讀任務：審查 PR 12 的 diff", "Implement quartz"])("does not claim there is no diff for %j", async (text) => {
    const r = await run(text, { skills: ["pr-look"] }, looksLikeReview);
    expect(r.prompts[0]).toContain("pr body");
    expect(r.prompts[0]).not.toContain("[no diff:");
  });
});
