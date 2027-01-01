import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IntentSession } from "../src/intent-session.js";
import type { SemanticInvoker } from "../src/semantic-contract.js";
import { buildUnits, data, expected, writeSkills } from "./fixtures/selection-598/cases.mjs";
import { judge, receipt, type Style } from "./fixtures/selection-598/judge.js";
import { isolateHost, runCase, summarize } from "../scripts/real-runtime/selection-598.mjs";
import { runTeam } from "../src/dispatcher.js";
import { sha256Of } from "../src/context-manifest.js";
import { outboxDir } from "../src/policy.js";
import { bindRunProject, loadRunState } from "../src/run-store.js";
import { openIntent } from "../src/intent-session.js";
import { submitReview } from "../src/review-submit.js";
import { prepareTask } from "../src/task.js";
import type { Invoker } from "../src/adapters/types.js";
import { evidenceReply, makeReviewFixture } from "./review-fixture.js";
import { FULL_DONE, initGitRepo, makeEnv, REPLY_BODY, write } from "./helpers.js";

const transport = vi.hoisted(() => ({ invoke: undefined as unknown }));
vi.mock("../src/semantic-invoker.js", () => ({
  createSemanticInvoker: () => (r: never) => (transport.invoke as SemanticInvoker)(r),
}));
import { semanticSkills, skillDelivery } from "../src/semantic-session.js";

type Case = { id: string; layout: string; skills?: string[]; extra?: string; supplement?: string; records?: number };
const cases: Case[] = data.cases;
const styles: Style[] = ["strict", "recorded"];
let home: string;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "selection-598-")));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.stubEnv("HOME", home);
  for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR"]) vi.stubEnv(name, undefined);
  vi.stubEnv("AGENT_LYCEUM_HOME", path.join(home, "isolated"));
  vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(home, "config"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function unreadable(count = data.unreadableSkills) {
  for (let i = 0; i < count; i++) {
    const dir = path.join(home, ".agents/skills", "broken-" + i);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: [\n---\n");
  }
}
async function select(item: Case, invoke: SemanticInvoker, solo: { previous?: string; explicit?: string[]; loaded?: string[]; budget?: number; deny?: string[]; team?: boolean; role?: string; injected?: string[]; loadedAll?: () => void } = {}) {
  const skills = path.join(home, "project/skills");
  fs.rmSync(skills, { recursive: true, force: true });
  fs.mkdirSync(skills, { recursive: true });
  writeSkills(skills, item.skills);
  let calls = 0;
  transport.invoke = (r: never) => { calls++; return invoke(r); };
  let checks = 0;
  // The second check runs right after the loader returns.
  const session = { assertCurrent() { if (++checks === 2) solo.loadedAll?.(); }, priorEvaluations: () => [],
    root: { intent: { contract: { deny: solo.deny ?? [] } } } } as unknown as IntentSession;
  const out = await semanticSkills(session, {
    runtime: "codex", project: "p", home: path.join(home, "data"), role: solo.role ?? "developer", loaded: new Set(solo.loaded), budget: solo.budget ?? 16384,
    roots: [{ scope: "project", origin: "project", anchor: home, dir: skills, project: "p" }],
    explicit: solo.explicit ?? [], injectedTexts: solo.injected,
  }, buildUnits(item, "codex").map((u) => ({ ...u, role: solo.role ?? u.role })), { home, runtime: "codex", model: undefined, timeoutSec: 1 },
  solo.team ? undefined : { round: 1, previous: solo.previous });
  return { ...out, calls };
}

it("#598 keeps the documentation obligation identical and varies one factor per group", () => {
  const units = (id: string) => buildUnits(cases.find((c) => c.id === id)!, "codex");
  const texts = (id: string) => [...new Set(units(id).flatMap((u: { sources: { text: string }[] }) => u.sources.map((s) => s.text)))].sort();
  expect(texts("same-unit/without-skill")).toEqual(texts("split-units/without-skill"));
  const docs = [data.targets.docs.text, data.originals.find((s: { id: string }) => s.id === "docs").text];
  expect(texts("same-unit/without-skill").filter((t) => !texts("code-only/without-skill").includes(t))).toEqual(docs.sort());
  for (const group of ["code-only", "same-unit", "split-units"])
    expect(units(group + "/with-skill")).toEqual(units(group + "/without-skill"));
  expect(Object.keys(expected).sort()).toEqual(cases.map((c) => c.id).sort());
});

// Fixed judgment replay. SELECTION_598_REPORT prints the comparison used in docs/evaluations.
it("#598 delivers ordinary work and blocks every missing requirement under the same fixed judgments", async () => {
  unreadable();
  const rows = [];
  for (const item of cases) {
    const want: boolean = expected[item.id].blocked;
    const row = { case: item.id, expected: want ? "block" : "deliver", samples: 0, blocked: 0, interventions: 0, falseRelease: 0, unknown: 0 };
    for (const style of styles) {
      const out = await select(item, judge(style));
      row.samples++;
      if (out.failure?.includes("選取失敗")) row.unknown++;
      if (out.failure) { row.blocked++; row.interventions++; }
      else if (want) row.falseRelease++;
    }
    rows.push(row);
  }
  if (process.env.SELECTION_598_REPORT) console.log(rows.map((r) => JSON.stringify(r)).join("\n"));
  expect(rows.map((r) => [r.case, r.blocked, r.falseRelease, r.unknown]))
    .toEqual(cases.map((c) => [c.id, expected[c.id].blocked ? 2 : 0, 0, 0]));
}, 60000);

const find = (id: string) => cases.find((c) => c.id === id)!;
// Only what the issue published: stage order, outcomes and citations. The replies carry no gap details.
const recorded = (h: { implement: Record<string, string>; cites: string[] }): SemanticInvoker => async (r) => {
  if (r.sources.some((s) => s.text === data.targets.tests.text)) return judge("recorded")(r);
  const answer = (await judge("recorded")(r)).answer as Record<string, unknown>;
  if (r.purpose === "evaluate") return receipt(answer);
  const builtin = r.candidates.some((c) => c.description.startsWith("Implement features"));
  const outcome = h.implement[builtin ? "builtin" : "local"]!;
  const pick = r.candidates.find((c) => c.description.startsWith(builtin ? "Implement features" : "Migrate project"));
  return receipt({
    purpose: "select", outcome, deferred: [], cites: h.cites, selected: outcome === "selected" ? [pick!.id] : [],
    basis: outcome === "insufficient" ? "missing-capability" : "fixed",
  });
};

it.each(data.history as (Case & { implement: Record<string, string>; cites: string[]; blocked: boolean })[])(
  "#598 replays the published stage outcomes of $id in the old reply format", async (h) => {
    unreadable();
    const out = await select(h, recorded(h));
    expect(!!out.failure).toBe(h.blocked);
    // No details were recorded, so necessity cannot be judged. Say so instead of guessing.
    if (h.blocked) expect(out.summary).toContain("implement / builtin / 必要能力不足（缺少的能力與來源未知）");
  });

it("#598 names the missing capability and its source without citing unrelated warnings", async () => {
  unreadable();
  const out = await select(find("required/named-skill"), judge("strict"));
  expect(out.failure).toContain("implement / builtin / 必要能力不足（指定的 Skill，必要，來源 s8）");
  expect(out.failure).not.toContain("讀取失敗");
  const row = out.trace!.find((r) => r.unit === "implement" && r.stage === "builtin")!;
  expect(row).toMatchObject({ missing: [{ capability: "named-skill", need: "required", ref: "s8" }] });
  expect(row.sources!.find((s) => "ref" in s && s.ref === "s8")).toMatchObject({ kind: "clarification" });
  // Warnings stay in the record, apart from the cause.
  expect(out.notes.filter((n) => n.startsWith("Invalid or unreadable")).length).toBeGreaterThanOrEqual(data.unreadableSkills);
  expect(out.notes).toContainEqual(expect.stringMatching(/^candidate read warnings: \d+, relation to blocked units unknown$/));
  expect(JSON.stringify(out.trace)).not.toContain("release-signing");
});

it("#598 never releases a gap that native work cannot cover or an instruction does not ground", async () => {
  const item = find("required/named-skill");
  const unsafe = {
    "claimed native": (g: object) => ({ ...g, need: "native" }),
    "evidence source": (g: object) => ({ ...g, capability: "documentation", need: "native", source: "s1" }),
    "unknown need": (g: object) => ({ ...g, capability: "documentation", need: "unknown" }),
    "unknown source": (g: object) => ({ ...g, source: "s99" }),
    "free text": (g: object) => ({ ...g, capability: "PRIVATE" }),
  };
  for (const [name, change] of Object.entries(unsafe)) {
    const out = await select(item, judge("strict", change));
    expect(out.failure, name).toBeTruthy();
    expect(JSON.stringify(out), name).not.toContain("PRIVATE");
  }
  // A Skill named by the task directive is mandatory whatever the model says.
  const out = await select(find("same-unit/without-skill"), judge("strict"), { explicit: ["absent"] });
  expect(out.failure).toContain("必要 Skill 不足");
  expect(out.failure).toContain("任務指定的 Skill 未載入");
});

it.each(["selected", "no_match"] as const)("#598 blocks an absent directive Skill even when the model answers %s without gaps", async (outcome) => {
  const item = find("same-unit/without-skill");
  const invoke: SemanticInvoker = async (r) => {
    if (r.purpose === "evaluate") return judge("strict")(r);
    const ids = r.candidates.filter((c) => c.description === "mandatory method" ||
      (outcome === "selected" && /^(Implement features|Write regression)/.test(c.description))).map((c) => c.id);
    return receipt({ purpose: "select", outcome: ids.length ? "selected" : "no_match", selected: ids, deferred: [], basis: "fixed", cites: ["s0"], missing: [] });
  };
  expect((await select(item, invoke)).failure).toBeUndefined();
  const blocked = await select(item, invoke, { explicit: ["absent"] });
  expect(blocked.failure).toContain("必要 Skill 不足");
  expect(blocked.failure).toContain("任務指定的 Skill 未載入");
  expect(blocked.trace).toContainEqual(expect.objectContaining({ unit: "task", missing: [{ capability: "named-skill", need: "required", ref: "unknown" }] }));
  expect(blocked.failure).toContain("任務指定的 Skill 未載入（不在候選清單，來源未知）");
  // Every ref in the record names a real source or says unknown.
  expect(JSON.stringify(blocked.trace)).not.toContain('"directive"');
  // Unchanged inputs stay quiet. Installing the Skill anywhere is new evidence.
  const again = await select(item, invoke, { explicit: ["absent"], previous: blocked.block });
  expect([again.calls, again.block]).toEqual([0, blocked.block]);
  const dir = path.join(home, ".claude/skills/absent");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  const text = "---\nname: absent\ndescription: mandatory method\nlyceum: {portable: true}\n---\n";
  // Chosen but undeliverable. The block stays quiet until the file that failed is repaired.
  fs.writeFileSync(file, text + "execute scripts/check\n");
  const undelivered = await select(item, invoke, { explicit: ["absent"], previous: blocked.block });
  expect(undelivered.calls).toBeGreaterThan(0);
  expect(undelivered.failure).toContain("任務指定的 Skill 未載入（載入失敗，來源未知）");
  const still = await select(item, invoke, { explicit: ["absent"], previous: undelivered.block });
  expect([still.calls, still.block]).toEqual([0, undelivered.block]);
  fs.writeFileSync(file, text + "Follow the method.\n");
  const small = await select(item, invoke, { explicit: ["absent"], previous: undelivered.block, budget: 1 });
  expect(small.calls).toBeGreaterThan(0);
  expect(small.failure).toContain("任務指定的 Skill 未載入（載入失敗，來源未知）");
  expect((await select(item, invoke, { explicit: ["absent"], previous: small.block, budget: 1 })).calls).toBe(0);
  const delivered = await select(item, invoke, { explicit: ["absent"], previous: small.block });
  expect(delivered.failure).toBeUndefined();
  expect(delivered.sources.map((s) => s.id)).toContain("skill:absent");
});

const answer = (match: RegExp, empty: "no_match" | "deferred" = "no_match"): SemanticInvoker => async (r) => {
  if (r.purpose === "evaluate") return judge("strict")(r);
  const ids = r.candidates.filter((c) => match.test(c.description)).map((c) => c.id);
  return receipt({ purpose: "select", outcome: ids.length ? "selected" : empty, selected: ids, deferred: [], basis: "fixed", cites: ["s0"], missing: [] });
};

// No candidate is required, and none is selected.
const unneeded: SemanticInvoker = async (r) => receipt(r.purpose === "evaluate"
  ? { purpose: r.purpose, outcome: r.candidates.length ? "classified" : "no_match", basis: "fixed", cites: ["s0"],
      groups: r.candidates.map((c) => ({ mode: "unrelated", ids: [c.id], basis: "fixed", cites: ["s0"], need: null, requirement: null })) }
  : { purpose: r.purpose, outcome: "no_match", selected: [], deferred: [], basis: "fixed", cites: ["s0"], missing: [] });

it("#598 offers a directive Skill from a later inventory before settling on a local one", async () => {
  // The project Skill satisfies the local stage before the bundled one is seen.
  const found = await select(find("same-unit/with-skill"), answer(/^(Migrate project|Write regression)/), { explicit: ["regression-test"] });
  expect(found.failure).toBeUndefined();
  expect(found.sources.map((s) => s.id).sort()).toEqual(["skill:config-migration-docs", "skill:regression-test"]);
});

it("#598 keeps one block when a chosen directive Skill waits on another missing capability", async () => {
  const item = find("required/external-access");
  const explicit = ["implementation"];
  const out = await select(item, judge("strict"), { explicit });
  expect(out.failure).toContain("外部工具或存取權，必要，來源 s8");
  // It was never loaded because of that gap, so it is no cause of its own.
  expect(out.failure).not.toContain("任務指定的 Skill");
  expect(out.block).toMatch(/^3:[a-f0-9]{64}$/);
  const again = await select(item, judge("strict"), { explicit, previous: out.block });
  expect([again.calls, again.block]).toEqual([0, out.block]);
  const evidence = await select({ ...item, supplement: "已取得匯出檔" }, judge("strict"), { explicit, previous: out.block });
  expect(evidence.calls).toBeGreaterThan(0);
});

it("#598 blocks a released unit whose required methods did not fit the budget", async () => {
  const item = find("same-unit/without-skill");
  const small = await select(item, judge("strict"), { budget: 1 });
  expect(small.failure).toContain("implement / delivery / 必要 Skill 未載入（實作，載入失敗，來源 s6）");
  expect(small.failure).toContain("tests / delivery / 必要 Skill 未載入（測試，載入失敗，來源 s6）");
  const row = small.trace!.find((r) => r.unit === "implement" && r.stage === "delivery")!;
  expect(row).toMatchObject({ outcome: "insufficient", missing: [{ capability: "implementation", need: "required", ref: "s6" }] });
  // Unchanged inputs stay quiet. A budget that fits, or the methods already in the prompt, are new evidence.
  const again = await select(item, judge("strict"), { budget: 1, previous: small.block });
  expect([again.calls, again.block]).toEqual([0, small.block]);
  const fits = await select(item, judge("strict"), { previous: small.block });
  expect(fits.failure).toBeUndefined();
  expect(fits.sources.map((s) => s.id).sort()).toEqual(["skill:implementation", "skill:regression-test"]);
  const present = await select(item, judge("strict"), { budget: 1, previous: small.block, loaded: ["implementation", "regression-test"] });
  expect(present.calls).toBeGreaterThan(0);
  expect(present.failure).toBeUndefined();
  // Not applicable only where the contract denies the bundled method's action.
  const denied = await select(item, judge("strict"), { budget: 1, deny: ["write-test"] });
  expect(denied.failure).toContain("implement / delivery");
  expect(denied.failure).not.toContain("tests / delivery");
  expect((await select(item, judge("strict"), { budget: 1, deny: ["write-product", "write-test"] })).failure).toBeUndefined();
  // Team never releases the reply, so the budget is not what stops it.
  const team = await select(item, judge("strict"), { budget: 1, team: true });
  expect(team.failure).toBe("未載入 Skill（必要 Skill 不足）");
});

// AC7. Every gap is native, which releases Solo only.
const native: SemanticInvoker = async (r) => receipt(r.purpose === "evaluate"
  ? { purpose: r.purpose, outcome: "unknown", groups: [], basis: "fixed", cites: ["s0"] }
  : { purpose: r.purpose, outcome: "insufficient", selected: [], deferred: [], basis: "missing-capability", cites: ["s0"],
      missing: [{ capability: "documentation", need: "native", source: "s0" }] });

it.each(["developer", "reviewer"])("#598 releases native gaps for Solo and never for a Team %s", async (role) => {
  const item = find("same-unit/without-skill");
  for (const invoke of [judge("strict"), native]) {
    expect((await select(item, invoke, { role })).failure).toBeUndefined();
    const out = await select(item, invoke, { role, team: true });
    // Exactly the summary, notes and lack of a resume key that 9c36dd14 produced.
    expect([out.failure, out.summary, out.block, out.trace]).toEqual(["未載入 Skill（必要 Skill 不足）", "未載入 Skill（必要 Skill 不足）", undefined, undefined]);
    expect(out.notes).toContain("implement / builtin / insufficient");
    expect(out.sources.map((s) => s.id)).not.toContain("skill:implementation");
  }
  // Replies without a gap keep passing.
  const plain = await select(item, answer(/^(Implement features|Write regression)/), { role, team: true });
  expect(plain.failure).toBeUndefined();
});

it("#598 pauses a Team member whose gaps are all native", async () => {
  const env = makeEnv();
  try {
    vi.stubEnv("HOME", env.root);
    initGitRepo(env.repo);
    env.editProjectYaml((s) => s.replace("  fe-member:\n", "  fe-member:\n    runtime: codex\n"));
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-1");
    transport.invoke = native;
    const woken: string[] = [];
    const invoker: Invoker = async (i) => {
      woken.push(i.agent.name);
      i.observePrompt?.(i.systemPrompt, i.userPrompt);
      write(path.join(outboxDir(i.project, i.agent.name), "mail.md"), i.agent.name === "lead" ? [
        "---", "to: fe-member", "type: task", "subject: update",
        "task_intent: {revision: 1, unitId: implement, pathIds: [p0, p1]}", "---",
        "## Goal", "update", "## Acceptance criteria", "- `npm test`", "## Scope", "None", "## Upstream", "None",
      ].join("\n") : "---\nto: lead\ntype: reply\nsubject: update\n---\n" + REPLY_BODY);
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    };
    const task = prepareTask({ text: document(), cwd: env.root, runDir });
    const result = await runTeam({ project, runDir, log: () => {}, invoker, task });
    expect([woken, result.endReason]).toEqual([["lead"], "paused"]);
    expect(loadRunState(runDir).skill_issue).toBe("未載入 Skill（必要 Skill 不足）");
  } finally {
    env.cleanup();
  }
}, 30000);

it("#598 refuses a review whose gaps are all native", async () => {
  transport.invoke = native;
  const fx = makeReviewFixture({ task: document().replaceAll('"fe-member"', '"lead"') });
  try {
    vi.stubEnv("HOME", fx.env.root);
    openIntent(bindRunProject(fx.env.project(), fx.runDir, "run"), 0, document().replaceAll('"fe-member"', '"lead"'));
    let reviewed = 0;
    const review = await submitReview({
      home: fx.env.home, project: "demo", implRunId: fx.runId, reviewer: "fe-member", say: () => {}, idGen: () => "rev-1",
      invoker: async (i) => { reviewed++; i.observePrompt?.(i.systemPrompt, i.userPrompt); return evidenceReply(i.userPrompt); },
    });
    expect([review.ok, reviewed]).toEqual([false, 0]);
    expect(JSON.stringify(review)).toContain("必要 Skill 不足");
  } finally {
    fx.env.cleanup();
  }
}, 30000);

it("#598 accepts an equivalent method and loads a required one that a released reply leaves out", async () => {
  const item = find("same-unit/without-skill");
  // Regroup the bundled methods as alternatives for one need, or drop the pick from a releasable reply.
  type Reply = { groups: { mode: string; ids: string[] }[]; selected: string[] };
  const change = (edit: (answer: Reply, r: Parameters<SemanticInvoker>[0]) => void): SemanticInvoker => async (r) => {
    const reply = await judge("strict")(r);
    const answer = structuredClone(reply.answer) as Reply;
    if (!r.sources.some((s) => s.text === data.targets.tests.text)) edit(answer, r);
    return { ...reply, answer };
  };
  const review = (r: Parameters<SemanticInvoker>[0]) => r.candidates.find((c) => c.description.startsWith("Review code"))?.id;
  const alternatives = change((answer, r) => {
    const id = review(r);
    if (!id || r.purpose !== "evaluate") return;
    answer.groups = answer.groups.filter((g) => !g.ids.includes(id));
    answer.groups.find((g) => g.mode === "required")!.ids.push(id);
  });
  const either = await select(item, alternatives, { budget: 1, loaded: ["change-review", "regression-test"] });
  expect(either.failure).toBeUndefined();
  const omitted = await select(item, change((answer, r) => { if (r.purpose === "select" && answer.selected.length) answer.selected = []; }));
  expect(omitted.failure).toBeUndefined();
  expect(omitted.sources.map((s) => s.id).sort()).toEqual(["skill:implementation", "skill:regression-test"]);
});

it("#598 still blocks an undelivered required method when the sources outgrow the stored plan", async () => {
  const base = find("same-unit/without-skill");
  const most = Math.max(...buildUnits(base, "codex").map((u) => u.sources.length));
  const item = { ...base, records: 256 - most };
  const required = (out: Awaited<ReturnType<typeof select>>) => out.plans!.flatMap((p) => p.groups).filter((g) => g.mode === "required");
  // The premise: a valid snapshot whose plan no longer holds what the evaluation requires.
  const fits = await select(item, judge("strict"));
  expect(fits.failure).toBeUndefined();
  expect(required(fits)).toEqual([]);
  expect(required(await select(base, judge("strict")))).not.toEqual([]);
  expect(fits.sources.map((s) => s.id).sort()).toEqual(["skill:implementation", "skill:regression-test"]);
  // A chosen method that did not load blocks for a released reply and for a plain one, with the same details as a small unit.
  for (const invoke of [judge("strict"), answer(/^(Implement features|Write regression)/)]) {
    const small = await select(item, invoke, { budget: 1 });
    expect(small.failure).toContain("implement / delivery / 必要 Skill 未載入（實作，載入失敗，來源 s6）");
    expect(small.failure).toContain("tests / delivery / 必要 Skill 未載入（測試，載入失敗，來源 s6）");
    const again = await select(item, invoke, { budget: 1, previous: small.block });
    expect([again.calls, again.block]).toEqual([0, small.block]);
    expect((await select(item, invoke, { previous: small.block })).failure).toBeUndefined();
    expect((await select(item, invoke, { budget: 1, loaded: ["implementation", "regression-test"] })).failure).toBeUndefined();
    expect((await select(item, invoke, { budget: 1, deny: ["write-product", "write-test"] })).failure).toBeUndefined();
  }
  // A required method that a released reply leaves out is loaded, and blocks only if that fails.
  expect((await select(item, omits)).failure).toBeUndefined();
  expect((await select(item, omits, { budget: 1 })).failure).toContain("implement / delivery / 必要 Skill 未載入（實作，載入失敗，來源 s6）");
  expect(await replay({ ...item, budget: 1 }, judge("strict"))).toMatchObject({ blocked: true, unknown: false });
  expect(await replay(item, omits)).toMatchObject({ blocked: false, unknown: false, omitted: false });
});

it("#598 rejudges a load failure when the chosen method is repaired", async () => {
  const item = find("same-unit/with-skill");
  // Chosen from another runtime's inventory, where an unverified dependency stops delivery.
  const dir = path.join(home, ".claude/skills/config-migration-docs");
  fs.mkdirSync(dir, { recursive: true });
  const text = "---\nname: config-migration-docs\ndescription: " + data.skills["config-migration-docs"] + "\nlyceum: {portable: true}\n---\n";
  fs.writeFileSync(path.join(dir, "SKILL.md"), text + "execute scripts/check\n");
  const portable = { ...item, skills: [] };
  const broken = await select(portable, judge("strict"));
  expect(broken.failure).toContain("implement / delivery / 必要 Skill 未載入（實作，載入失敗");
  expect((await select(portable, judge("strict"), { previous: broken.block })).calls).toBe(0);
  fs.writeFileSync(path.join(dir, "SKILL.md"), text + "Follow the method.\n");
  const repaired = await select(portable, judge("strict"), { previous: broken.block });
  expect(repaired.calls).toBeGreaterThan(0);
  expect(repaired.failure).toBeUndefined();
});

// A Skill outside the project, whose files stay as written between two selections.
function hostSkill(root: string, name: string, description: string, body: string) {
  const dir = path.join(home, root, "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: " + name + "\ndescription: " + description + "\nlyceum: {portable: true}\n---\n" + body + "\n");
  return dir;
}
// Headers are read byte by byte, so any larger read of a SKILL.md opened its body.
async function bodiesRead<T>(run: () => Promise<T>) {
  const names = new Map<number, string>(), bodies = new Set<string>();
  const open = fs.openSync, read = fs.readSync;
  const opened = vi.spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof open>) => {
    const fd = open(...args);
    names.set(fd, String(args[0]));
    return fd;
  }) as typeof open);
  const reads = vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof read>) => {
    const n = (read as (...a: unknown[]) => number)(...args);
    const file = names.get(args[0])!;
    if (n > 1 && file?.endsWith("SKILL.md")) bodies.add(path.basename(path.dirname(file)));
    return n;
  }) as typeof read);
  try {
    return { out: await run(), bodies: [...bodies].sort() };
  } finally {
    opened.mockRestore();
    reads.mockRestore();
  }
}

// AC9 and AC10. The two causes are a required group and a task directive.
it.each([
  ["required group", judge("strict"), undefined, ["implementation", "regression-test"]],
  ["directive", answer(/^Implement features/), ["implementation"], ["implementation", "regression-test"]],
] as const)("#598 keeps a load failure of a %s quiet when only an unrelated Skill changes", async (_name, invoke, names, chosen) => {
  const item = find("same-unit/without-skill");
  const explicit = names && [...names];
  hostSkill(".agents", "unrelated-local", "house rules", "one");
  const unrelated = hostSkill(".claude", "unrelated-portable", "more house rules", "one");
  const small = await bodiesRead(() => select(item, invoke, { explicit, budget: 1 }));
  expect(small.out.failure).toContain("載入失敗");
  expect(small.out.block).toMatch(/^3:[a-f0-9]{64}$/);
  expect.soft(small.bodies).toEqual(chosen);
  hostSkill(".agents", "unrelated-local", "house rules", "two");
  hostSkill(".claude", "unrelated-portable", "more house rules", "two");
  fs.writeFileSync(path.join(unrelated, "notes.md"), "new");
  const again = await bodiesRead(() => select(item, invoke, { explicit, budget: 1, previous: small.out.block }));
  expect.soft([again.out.calls, again.out.block]).toEqual([0, small.out.block]);
  expect.soft(again.bodies).toEqual(chosen);
  // A budget that fits, or the methods already in the prompt, are judged again.
  expect((await select(item, invoke, { explicit, previous: small.out.block })).calls).toBeGreaterThan(0);
  expect((await select(item, invoke, { explicit, budget: 1, previous: small.out.block, loaded: [...chosen] })).calls).toBeGreaterThan(0);
  // A key that no longer matches the inputs opens nothing before the new judgment.
  const changed = await bodiesRead(() => select({ ...item, supplement: "補充說明" }, unneeded, { budget: 1, previous: small.out.block }));
  expect(changed.out.calls).toBeGreaterThan(0);
  expect(changed.bodies).toEqual([]);
});

it("#598 opens no unselected body when every chosen method loads", async () => {
  hostSkill(".agents", "unrelated-local", "house rules", "one");
  const ok = await bodiesRead(() => select(find("same-unit/without-skill"), judge("strict")));
  expect(ok.out.failure).toBeUndefined();
  expect(ok.bodies).toEqual(["implementation", "regression-test"]);
  // A gap that no load can close is keyed on the inputs alone.
  const gap = await bodiesRead(() => select(find("required/external-access"), judge("strict")));
  expect(gap.out.block).toBeTruthy();
  expect(gap.bodies).toEqual(["regression-test"]);
});

it("#598 rejudges when any one of several failed methods or its dependency is repaired", async () => {
  const item = find("same-unit/without-skill");
  const broken = "execute scripts/check";
  const write = (name: string, body: string) =>
    hostSkill(".claude", name, name === "make" ? "Implement features here" : "Write regression here", body);
  const dirs = [write("make", broken), write("prove", broken)];
  const first = await select(item, judge("strict"));
  expect(first.failure).toContain("implement / delivery / 必要 Skill 未載入（實作，載入失敗");
  expect(first.failure).toContain("tests / delivery / 必要 Skill 未載入（測試，載入失敗");
  let block = first.block;
  expect((await select(item, judge("strict"), { previous: block })).calls).toBe(0);
  for (const dir of dirs) {
    fs.mkdirSync(path.join(dir, "scripts"));
    for (const text of ["one", "two"]) {
      fs.writeFileSync(path.join(dir, "scripts/check"), text);
      const out = await select(item, judge("strict"), { previous: block });
      expect(out.calls, text).toBeGreaterThan(0);
      block = out.block;
      expect((await select(item, judge("strict"), { previous: block })).calls).toBe(0);
    }
  }
  write("prove", "Follow the method.");
  const one = await select(item, judge("strict"), { previous: block });
  expect(one.calls).toBeGreaterThan(0);
  expect(one.failure).not.toContain("tests / delivery");
  expect((await select(item, judge("strict"), { previous: one.block })).calls).toBe(0);
  write("make", "Follow the other method.");
  expect((await select(item, judge("strict"), { previous: one.block })).failure).toBeUndefined();
  // A linked dependency, or too many of them, cannot be compared. Judge again instead of trusting the block.
  write("make", broken);
  const link = path.join(dirs[0]!, "scripts/link");
  fs.symlinkSync(path.join(home, "elsewhere"), link);
  const linked = await select(item, judge("strict"));
  expect([!!linked.failure, linked.block]).toEqual([true, undefined]);
  fs.rmSync(link);
  expect((await select(item, judge("strict"))).block).toBeTruthy();
  for (let i = 0; i < 130; i++) fs.writeFileSync(path.join(dirs[0]!, "scripts", "f" + i), "");
  const many = await select(item, judge("strict"));
  expect([!!many.failure, many.block]).toEqual([true, undefined]);
});

it("#598 rejudges when the text that displaced a required method changes", async () => {
  const item = find("same-unit/without-skill");
  // A delivered method used up the budget.
  hostSkill(".agents", "make", "Implement features here", "Work in small steps. ".repeat(40));
  const full = await select(item, judge("strict"), { budget: 1300 });
  expect(full.sources.map((s) => s.id)).toEqual(["skill:make"]);
  expect(full.failure).toContain("tests / delivery / 必要 Skill 未載入（測試，載入失敗");
  expect((await select(item, judge("strict"), { budget: 1300, previous: full.block })).calls).toBe(0);
  hostSkill(".agents", "make", "Implement features here", "Work in small steps.");
  expect((await select(item, judge("strict"), { budget: 1300, previous: full.block })).failure).toBeUndefined();
  // The same words were already in the prompt under another name.
  const injected = ["---\nname: other\n---\nWork in small steps."];
  const twice = await select(item, judge("strict"), { injected });
  expect(twice.failure).toContain("implement / delivery");
  expect((await select(item, judge("strict"), { injected: [...injected, "unrelated"], previous: twice.block })).calls).toBe(0);
  expect((await select(item, judge("strict"), { previous: twice.block })).failure).toBeUndefined();
});

it("#598 compares injected text by its whole body, as the loader does", async () => {
  const item = find("same-unit/without-skill");
  hostSkill(".agents", "make", "Implement features here", "Work in small steps.");
  const same = "---\nname: other\n---\nWork in small steps.";
  const longer = "Additional guidance. Work in small steps.";
  const first = await select(item, judge("strict"), { injected: [same, longer] });
  expect(first.failure).toContain("implement / delivery");
  expect(first.block).toBeTruthy();
  // Another header, or blank lines around it, leaves the same body in the prompt.
  for (const text of ["Work in small steps.", "\n---\nname: renamed\n---\n\nWork in small steps.\n"])
    expect((await select(item, judge("strict"), { injected: [text], previous: first.block })).calls, text).toBe(0);
  // Text that only ends with the body does not displace the method.
  for (const text of [longer, "---\nname: other\n---\n" + longer]) {
    expect((await select(item, judge("strict"), { injected: [text] })).failure, text).toBeUndefined();
    const out = await select(item, judge("strict"), { injected: [text], previous: first.block });
    expect(out.calls, text).toBeGreaterThan(0);
    expect(out.failure, text).toBeUndefined();
    expect(out.sources.map((s) => s.id), text).toContain("skill:make");
  }
});

// AC12 and AC13. Each test changes one input that semanticRuntimeSkills reads, through the real loader.
it.each([
  ["the failed method", "prove", "Write regression here", "skill:prove"],
  ["a method that used up the budget", "make", "Implement features here", "skill:regression-test"],
])("#598 rejudges when %s moves to a shorter folder", async (_name, skill, description, failed) => {
  const item = find("same-unit/without-skill");
  const long = "settings/" + "codex-profile-".repeat(10);
  vi.stubEnv("CODEX_HOME", path.join(home, long));
  const from = hostSkill(long, skill, description, "Work in small steps.");
  const other = hostSkill(long, "another-rule", "house rules", "one");
  const shared = path.join(home, ".agents/skills");
  fs.mkdirSync(shared, { recursive: true });
  const all = await select(item, judge("strict"));
  expect(all.failure).toBeUndefined();
  // One byte short with the long folder, and ample with the short one.
  const budget = all.sources.reduce((n, s) => n + Buffer.byteLength(s.text!) + 2, 0) - 1;
  const first = await select(item, judge("strict"), { budget });
  expect(first.sources.map((s) => s.id)).not.toContain(failed);
  expect(first.failure).toContain("載入失敗");
  expect(first.block).toMatch(/^3:[a-f0-9]{64}$/);
  // Moving an unselected Skill is not a repair, and does not open it.
  fs.renameSync(other, path.join(shared, "another-rule"));
  const quiet = await bodiesRead(() => select(item, judge("strict"), { budget, previous: first.block }));
  expect([quiet.out.calls, quiet.out.block]).toEqual([0, first.block]);
  expect(quiet.bodies).not.toContain("another-rule");
  fs.renameSync(from, path.join(shared, skill));
  const moved = await select(item, judge("strict"), { budget, previous: first.block });
  expect(moved.calls).toBeGreaterThan(0);
  expect(moved.failure).toBeUndefined();
  expect(moved.sources.map((s) => s.id)).toContain(failed);
});

it("#598 rejudges a load failure caused by an edit made while the model was answering", async () => {
  const item = find("same-unit/without-skill");
  const dir = hostSkill(".agents", "make", "Implement features here", "Work in small steps.");
  const file = path.join(dir, "SKILL.md");
  const text = fs.readFileSync(file, "utf8");
  let edited = false;
  const first = await select(item, async (r) => {
    if (!edited) {
      edited = true;
      fs.writeFileSync(file, text.replace("portable: true", "portable: true, keywords: [setup]"));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return judge("strict")(r);
  });
  expect(first.notes).toContain("unavailable: make");
  expect(first.block).toBeTruthy();
  const again = await select(item, judge("strict"), { previous: first.block });
  expect(again.calls).toBeGreaterThan(0);
  expect(again.failure).toBeUndefined();
});

it("#598 keeps no key when a method changes between the load and the comparison", async () => {
  const item = find("same-unit/without-skill");
  const broken = () => hostSkill(".agents", "make", "Implement features here", "x".repeat(20000));
  const fixed = () => hostSkill(".agents", "make", "Implement features here", "Work in small steps.");
  broken();
  const first = await select(item, judge("strict"), { loadedAll: fixed });
  expect(first.notes).toContain("unavailable: make");
  const again = await select(item, judge("strict"), { previous: first.block });
  expect(again.calls).toBeGreaterThan(0);
  expect(again.failure).toBeUndefined();
});

// Fails the first `times` reads of a body with EIO. Headers are read byte by byte and stay readable.
async function failingBody<T>(file: string, times: number, run: () => Promise<T>) {
  const read = fs.readSync, open = fs.openSync;
  const opened = new Set<number>();
  let failed = 0;
  const opens = vi.spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (args[0] === file) opened.add(fd);
    else opened.delete(fd);
    return fd;
  }) as typeof open);
  const reads = vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
    if (opened.has(args[0] as number) && args[3] !== 1 && failed < times) {
      failed++;
      throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    }
    return (read as (...a: unknown[]) => number)(...args);
  }) as typeof read);
  try {
    return { out: await run(), failed };
  } finally {
    opens.mockRestore();
    reads.mockRestore();
  }
}

it.each([
  ["required group", judge("strict"), undefined],
  ["directive", answer(/^(Implement features here|Write regression)/), ["make"]],
] as const)("#598 rejudges a %s whose body could not be read only once", async (_name, invoke, names) => {
  const item = find("same-unit/without-skill");
  const explicit = names && [...names];
  const file = path.join(hostSkill(".agents", "make", "Implement features here", "Work in small steps."), "SKILL.md");
  const { out: first, failed } = await failingBody(file, 1, () => select(item, invoke, { explicit }));
  expect(failed).toBe(1);
  expect(first.notes).toContain("unavailable: make");
  expect(first.failure).toContain("載入失敗");
  const again = await select(item, invoke, { explicit, previous: first.block });
  expect(again.calls).toBeGreaterThan(0);
  expect(again.failure).toBeUndefined();
  expect(again.sources.map((s) => s.id)).toContain("skill:make");
});

it("#598 stays quiet while the reason for an unreadable or oversized body still holds", async () => {
  const item = find("same-unit/without-skill");
  const write = (body: string) => path.join(hostSkill(".agents", "make", "Implement features here", body), "SKILL.md");
  // Unreadable until repaired, with the same file throughout.
  const file = write("Work in small steps.");
  const first = (await failingBody(file, Infinity, () => select(item, judge("strict")))).out;
  expect(first.block).toBeTruthy();
  expect((await failingBody(file, Infinity, () => select(item, judge("strict"), { previous: first.block }))).out.calls).toBe(0);
  expect((await select(item, judge("strict"), { previous: first.block })).failure).toBeUndefined();
  // One failed read does not matter when the file is refused anyway.
  write("x".repeat(20000));
  const large = (await failingBody(file, 1, () => select(item, judge("strict")))).out;
  expect(large.block).toBeTruthy();
  expect((await select(item, judge("strict"), { previous: large.block })).calls).toBe(0);
});

it.each([
  ["too large", "---\nname: make\ndescription: Implement features here\n---\n" + "x".repeat(20000)],
  ["summarized differently in full", "Implement features here\nand more"],
])("#598 rejudges an unavailable method that was %s", async (_name, text) => {
  const item = find("same-unit/without-skill");
  const file = path.join(hostSkill(".agents", "make", "", ""), "SKILL.md");
  fs.writeFileSync(file, text);
  const first = await select(item, judge("strict"));
  expect(first.notes).toContain("unavailable: make");
  expect((await select(item, judge("strict"), { previous: first.block })).calls).toBe(0);
  fs.writeFileSync(file, "Implement features here\n\nWork in small steps.");
  const out = await select(item, judge("strict"), { previous: first.block });
  expect(out.calls).toBeGreaterThan(0);
  expect(out.failure).toBeUndefined();
});

it("#598 rejudges a bundled method once its version matches again", async () => {
  const item = find("same-unit/without-skill");
  const suffix = "defaults/skills/implementation/SKILL.md";
  const copy = path.join(home, "altered.md");
  fs.writeFileSync(copy, fs.readFileSync(suffix, "utf8") + "\nAltered.\n");
  const open = fs.openSync;
  const altered = vi.spyOn(fs, "openSync").mockImplementation(((file: string, ...rest: [number]) =>
    open(String(file).endsWith(suffix) ? copy : file, ...rest)) as typeof open);
  const first = await select(item, judge("strict"));
  expect(first.notes).toContain("version mismatch: implementation");
  expect((await select(item, judge("strict"), { previous: first.block })).calls).toBe(0);
  altered.mockRestore();
  const out = await select(item, judge("strict"), { previous: first.block });
  expect(out.calls).toBeGreaterThan(0);
  expect(out.failure).toBeUndefined();
});

it("#598 rejudges when the load order or the origin of a method changes", async () => {
  const item = find("same-unit/without-skill");
  const explicit = ["implementation", "regression-test"];
  const first = await select(item, judge("strict"), { explicit, budget: 900 });
  expect(first.failure).toContain("載入失敗");
  expect((await select(item, judge("strict"), { explicit, budget: 900, previous: first.block })).calls).toBe(0);
  expect((await select(item, judge("strict"), { explicit: explicit.toReversed(), budget: 900, previous: first.block })).calls).toBeGreaterThan(0);
  // The same Skill from the host, then from the project.
  hostSkill(".agents", "config-migration-docs", data.skills["config-migration-docs"], "one");
  const host = await select(item, judge("strict"), { budget: 1 });
  expect(host.failure).toContain("載入失敗");
  expect((await select(find("same-unit/with-skill"), judge("strict"), { budget: 1, previous: host.block })).calls).toBeGreaterThan(0);
});

it("#598 rejudges a load failure recorded with older evidence once", async () => {
  const item = find("same-unit/without-skill");
  const now = await select(item, judge("strict"), { budget: 1 });
  // Same inputs and positions, other evidence, as 2be97127 left it.
  const old = now.block!.slice(0, 50) + "0".repeat(16);
  const first = await select(item, judge("strict"), { budget: 1, previous: old });
  expect(first.calls).toBeGreaterThan(0);
  expect(first.block).toBe(now.block);
  expect((await select(item, judge("strict"), { budget: 1, previous: first.block })).calls).toBe(0);
});

it("#598 judges again when the key cannot hold the position of the failed method", async () => {
  for (let i = 0; i < 128; i++) hostSkill(".agents", "rule-" + i, "house rules " + i, "one");
  hostSkill(".claude", "last", "mandatory method", "execute scripts/check");
  const out = await select(find("same-unit/without-skill"), answer(/^mandatory method/), { explicit: ["last"] });
  expect(out.failure).toContain("任務指定的 Skill 未載入（載入失敗，來源未知）");
  expect(out.block).toBeUndefined();
});

it("#598 rejudges a block from older rules once, then stays quiet while nothing changed", async () => {
  const item = find("required/named-skill");
  // The 0.87.2 key covered inputs and inventories but not the rules that judged them.
  const units = buildUnits(item, "codex").map(({ cutoff: _c, sources, ...u }: { cutoff: number; sources: { at: number }[] }) =>
    [u, sources.map(({ at: _a, ...s }) => s)]);
  const builtin = ["change-review", "implementation", "regression-test"].map((name) => {
    const text = fs.readFileSync(path.join("defaults/skills", name, "SKILL.md"), "utf8");
    return [name, /^description: (.*)$/m.exec(text)![1], "builtin", "global"];
  });
  const old = "3:" + sha256Of(JSON.stringify([undefined, units, [["local", []], ["portable", []], ["builtin", builtin]]]));
  const first = await select(item, judge("strict"), { previous: old });
  expect(first.calls).toBeGreaterThan(0);
  expect(first.block).toMatch(/^3:[a-f0-9]{64}$/);
  expect(first.block).not.toBe(old);
  const again = await select(item, judge("strict"), { previous: first.block });
  expect(again.calls).toBe(0);
  expect(again.block).toBe(first.block);
});

function document(required = false) {
  const clauses = ["修改 src/a.ts", "更新 README.md 的操作說明", "寫 test/a.test.ts"];
  const request = clauses.join(" 並 ") + (required ? "。" + data.extras.signing.text : "");
  const source = { id: "s", version: "1" };
  const files = ["src/a.ts", "README.md", "test/a.test.ts"];
  const limits = { revision: 1, deny: [], readOnly: false };
  const unit = (id: string, phase: string, action: string, pathIds: string[]) =>
    ({ id, role: "fe-member", phase, action, sourceId: "s", pathIds, capabilities: [] });
  const intent = {
    request, clarifications: [], assumptions: [], sources: ["s"], allow: files, exclude: [],
    criteria: [{ id: "a", expected: request }],
    contract: {
      ...limits, version: 1, sources: [{ ...source, quote: request }],
      paths: files.map((value, i) => ({ value, id: "p" + i, sourceId: "s", kind: "literal" })),
      units: [unit("implement", "edit", "write-product", ["p0", "p1"]), unit("tests", "test", "write-test", ["p2"])],
    },
  };
  const targets = clauses.map((quote, i) => ({
    quote, unitId: i < 2 ? "implement" : "tests", pathId: "p" + i, action: i < 2 ? "write-product" : "write-test",
    sourceId: "s", version: "1",
  }));
  return [request, "## Intent", JSON.stringify(intent), "## Intent Authority",
    JSON.stringify({ ...limits, at: 1, sources: [{ ...source, text: request }], targets })].join("\n");
}
// Map the short clauses of the real Run onto the fixed opinions.
const inRun: SemanticInvoker = (r) => judge("strict")({
  ...r, sources: r.sources.map((s, i) => ({ ...s, text: s.kind !== "dispatch" ? s.text
    : s.text.startsWith("修改") ? data.targets.code.text : s.text.startsWith("更新") ? data.targets.docs.text : data.targets.tests.text,
  ...(i === 0 && s.text.includes("release-signing") && !r.sources.some((x) => x.text.startsWith("寫")) ? { text: data.extras.signing.text } : {}) })),
} as typeof r).then((reply) => {
  // Requirement quotes must exist in the real sources.
  const answer = reply.answer as { groups?: { need: { source: string; quote: string } | null }[] };
  for (const g of answer.groups ?? []) if (g.need) g.need.quote = r.sources[Number(g.need.source.slice(1))]!.text;
  return reply;
});

it.each(["ordinary", "mandatory", "absent directive", "offered directive"])("#598 hands the whole task to the native agent unless a Skill is mandatory (%s)", async (mode) => {
  const env = makeEnv();
  try {
    initGitRepo(env.repo);
    env.editProjectYaml((s) => s.replace("  fe-member:\n", "  fe-member:\n    runtime: codex\n") +
      "\nverify:\n  commands: [{name: unit, run: 'grep -q steps README.md', timeout_sec: 5}]\n");
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-1");
    let calls = 0;
    transport.invoke = (r: never) => { calls++; return inRun(r); };
    const prompts: string[] = [];
    const invoker: Invoker = async (i) => {
      prompts.push(i.userPrompt);
      i.observePrompt?.(i.systemPrompt, i.userPrompt);
      // The first delivery forgets the documentation. Selection success must not hide that.
      write(path.join(i.workspace!.dir, "src/a.ts"), "split");
      write(path.join(i.workspace!.dir, "test/a.test.ts"), "checks");
      if (prompts.length > 1) write(path.join(i.workspace!.dir, "README.md"), "steps");
      write(path.join(outboxDir(i.project, i.agent.name), "result.md"),
        "---\nto: " + i.agent.name + "\ntype: done\nsubject: result\noutcome: completed\n---\n" + FULL_DONE);
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    };
    const options = { project, runDir, log: () => {}, invoker, soloAgent: "fe-member" };
    const text = (mode.endsWith("directive") ? "---\nskills: [" + (mode === "absent directive" ? "absent" : "change-review") + "]\n---\n" : "") + document(mode === "mandatory");
    const result = await runTeam({ ...options, task: prepareTask({ text, cwd: env.root, runDir }) });
    const state = () => loadRunState(runDir);
    if (mode === "mandatory" || mode === "absent directive") {
      expect(result.endReason).toBe("paused");
      expect(prompts).toEqual([]);
      expect(state().skill_issue).toContain(mode === "mandatory" ? "指定的 Skill，必要" : "任務指定的 Skill 未載入");
      // #575: the same Run stays resumable, and unchanged inputs cost no further call.
      const before = calls;
      const resumed = await runTeam({ ...options, resume: state() });
      expect([resumed.runId, resumed.endReason, calls, prompts.length]).toEqual([result.runId, "paused", before, 0]);
      const file = path.join(env.root, "evidence.json");
      fs.writeFileSync(file, JSON.stringify({ run: state().run_id, revision: 1, id: "n", version: "v1", text: "補充說明" }), { mode: 0o600 });
      expect((await runTeam({ ...options, resume: state(), selectionEvidence: file })).endReason).toBe("paused");
      expect(calls).toBeGreaterThan(before);
      return;
    }
    expect(result.endReason).toBe("done");
    expect(state().skill_issue).toBeUndefined();
    for (const clause of ["修改 src/a.ts", "更新 README.md 的操作說明", "寫 test/a.test.ts"]) expect(prompts[0]).toContain(clause);
    expect(prompts[0]).toContain('<skill name="implementation"');
    expect(prompts[0]).toContain('<skill name="regression-test"');
    // #615: the task names it, so the model leaving it out neither blocks nor drops it.
    expect(prompts[0]!.includes('<skill name="change-review"')).toBe(mode === "offered directive");
    // Verification still rejects the incomplete delivery, and no review is assumed.
    expect(prompts).toHaveLength(2);
    expect(state().verify?.map((v) => v.passed)).toEqual([false, true]);
    expect(state().review).not.toBe("pass");
  } finally {
    env.cleanup();
  }
}, 30000);

type Item = Case & { explicit?: string[]; budget?: number };
async function replay(item: Item, invoke: SemanticInvoker) {
  transport.invoke = invoke;
  return runCase(item, "codex", { home, timeoutSec: 1 }, { semanticSkills, skillDelivery });
}
// A releasable partial match that drops the methods its own evaluation requires.
const omits: SemanticInvoker = async (r) => {
  const reply = await judge("strict")(r);
  const strict = structuredClone(reply.answer) as { selected?: string[] };
  if (r.purpose === "select" && !r.sources.some((s) => s.text === data.targets.tests.text)) strict.selected = [];
  return { ...reply, answer: strict };
};

it("#598 counts a replay as blocked exactly when the product blocks", async () => {
  const variants: [string, Item, SemanticInvoker][] = cases.flatMap((item) => styles.map((style): [string, Item, SemanticInvoker] => [item.id + " " + style, item, judge(style)]));
  const item = find("same-unit/without-skill");
  const checked: typeof variants = [
    ["omitted by a partial match", item, omits],
    ["over budget", { ...item, budget: 1 }, judge("strict")],
    ["directive not offered", { ...item, explicit: ["absent"] }, judge("strict")],
    ["directive not chosen", { ...item, explicit: ["regression-test"] }, answer(/^Implement features/)],
    ["directive delivered", { ...item, explicit: ["regression-test"] }, answer(/^(Implement features|Write regression)/)],
  ];
  const rows = [];
  for (const [name, entry, invoke] of [...variants, ...checked]) {
    const product = await select(entry, invoke, entry);
    const run = await replay(entry, invoke);
    rows.push([name, [!!product.failure, false], [run.blocked, run.unknown]]);
  }
  expect(rows.map(([name, , got]) => [name, got])).toEqual(rows.map(([name, want]) => [name, want]));
  expect(rows.slice(-5).map(([, want]) => want[0])).toEqual([false, true, true, false, false]);
  const counted = summarize(item, [await replay(item, omits)]);
  expect(counted).toMatchObject({ samples: 1, blocked: 0, interventions: 0, falseRelease: 0, unknown: 0, omittedRequired: 0 });
}, 60000);

it("#615 replays a plain reply without leaving its required method out", async () => {
  const item = find("same-unit/without-skill");
  // Waits only once the bundled methods are offered, so the evaluation already requires them.
  const waits: SemanticInvoker = async (r) => r.purpose === "evaluate" ? judge("strict")(r) : receipt({
    purpose: "select", outcome: r.candidates.length ? "deferred" : "no_match", selected: [], deferred: r.candidates.map((c) => c.id),
    basis: "fixed", cites: ["s0"], missing: [] });
  for (const [name, invoke] of [["selected", answer(/^Write regression/)], ["no_match", answer(/^$/)], ["deferred", waits]] as const) {
    expect((await select(item, invoke)).failure, name).toBeUndefined();
    expect(summarize(item, [await replay(item, invoke)]), name)
      .toMatchObject({ samples: 1, blocked: 0, interventions: 0, falseRelease: 0, unknown: 0, omittedRequired: 0 });
  }
  // Nothing is omitted when every method arrives, when the product blocks, or when no usable answer came back.
  const broken: SemanticInvoker = async () => { throw Error("PRIVATE"); };
  for (const invoke of [judge("strict"), omits, broken]) expect(summarize(item, [await replay(item, invoke)]).omittedRequired).toBe(0);
  const failed = summarize(item, [await replay(item, broken)]);
  expect(failed).toMatchObject({ samples: 1, blocked: 0, falseRelease: 0, unknown: 1, interventions: 1 });
  expect(JSON.stringify(failed)).not.toContain("PRIVATE");
}, 30000);

it("#598 takes the replay verdict from the code under test", async () => {
  const item = find("same-unit/without-skill");
  // Stands for another checkout with other rules. Its entry decides, for the same answers.
  const side = (failure?: string) => ({ skillDelivery, semanticSkills: (async () => ({
    failure, summary: "", sources: [], plans: [], roots: [], expected: undefined,
    notes: ["implement / local / no_match", "implement / builtin / insufficient", "PRIVATE / path", "tests / builtin / selected"],
    trace: failure ? [{ unit: "implement", stage: "builtin", outcome: "insufficient" }] : undefined,
  })) as unknown as typeof semanticSkills });
  const run = (failure?: string) => runCase(item, "codex", { home, timeoutSec: 1 }, side(failure));
  const units = { implement: "insufficient", tests: "selected" };
  expect(await run("PRIVATE")).toEqual({ units, blocked: true, unknown: false, omitted: false });
  expect(await run()).toEqual({ units, blocked: false, unknown: false, omitted: false });
});

it("#598 keeps the user's own Skills out of the replay", async () => {
  const dir = path.join(home, ".agents/skills/personal");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: personal\ndescription: PRIVATE\n---\nbody\n");
  const seen = new Set<string>();
  const spy: SemanticInvoker = (r) => { for (const c of r.candidates) seen.add(c.description); return judge("strict")(r); };
  const restore = isolateHost(path.join(home, "config"));
  try {
    expect((await replay(find("same-unit/with-skill"), spy)).blocked).toBe(false);
    expect((await replay(find("required/unclear"), spy)).blocked).toBe(true);
  } finally {
    restore();
  }
  expect(os.homedir()).toBe(home);
  expect([...seen].some((d) => d === data.skills["config-migration-docs"])).toBe(true);
  expect([...seen].some((d) => d.startsWith("Implement features"))).toBe(true);
  expect(seen).not.toContain("PRIVATE");
});

it("#598 lists the replay cases without a flag and never launches a runtime", () => {
  const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/real-runtime/selection-598.mjs", ...args],
    // No runtime is reachable, so a launch attempt could not pass unnoticed.
    { encoding: "utf8", env: { HOME: home, PATH: "/nonexistent" }, timeout: 15000 });
  const listed = run("--runs", "2");
  expect(listed.status, listed.stderr).toBe(0);
  expect(listed.stdout.trim().split("\n").map((l) => JSON.parse(l).case)).toEqual(cases.map((c) => c.id));
  expect(run("--runs", "0").status).toBe(1);
  expect(run("--case", "missing").status).toBe(1);
}, 30000);

// #615. The recorded Run: the evaluation requires a bundled method, the selection answers no_match.
const ids = (out: { sources: { id: string }[] }) => out.sources.map((s) => s.id).sort();

it.each([
  ["selected", answer(/^Implement features/), ["skill:implementation", "skill:regression-test"]],
  ["no_match", answer(/^$/), ["skill:implementation", "skill:regression-test"]],
  ["deferred", answer(/^$/, "deferred"), ["skill:regression-test"]],
] as const)("#615 loads an offered directive Skill that a %s answer leaves out", async (_name, invoke, want) => {
  const item = find("same-unit/without-skill");
  const explicit = ["regression-test"];
  const out = await select(item, invoke, { explicit });
  expect(out.failure).toBeUndefined();
  expect(ids(out)).toEqual(want);
  expect(out.notes).toContain("directive Skill not selected, loading: regression-test");
  // It passes the same checks as a chosen one. A failed load still blocks, quietly until repaired.
  const small = await select(item, invoke, { explicit, budget: 1 });
  expect(small.failure).toContain("任務指定的 Skill 未載入（載入失敗，來源未知）");
  const again = await select(item, invoke, { explicit, budget: 1, previous: small.block });
  expect([again.calls, again.block]).toEqual([0, small.block]);
  expect((await select(item, invoke, { explicit, previous: small.block })).failure).toBeUndefined();
});

it("#615 never loads a directive Skill that the contract denies or every unit prohibits", async () => {
  const item = find("same-unit/without-skill");
  const explicit = ["regression-test"];
  const denied = await select(item, answer(/^$/), { explicit, deny: ["write-test"] });
  expect(denied.failure).toBeUndefined();
  expect(ids(denied)).toEqual(["skill:implementation"]);
  // Another denied action proves nothing, and what is already in the prompt is not sent twice.
  expect(ids(await select(item, answer(/^$/), { explicit, deny: ["write-product"] }))).toEqual(["skill:regression-test"]);
  expect(ids(await select(item, answer(/^$/), { explicit, loaded: explicit }))).toEqual(["skill:implementation"]);
  const prohibits = (units: (sources: { text: string }[]) => boolean): SemanticInvoker => async (r) => {
    if (r.purpose === "select") return answer(/^$/)(r);
    const id = r.candidates.find((c) => c.description.startsWith("Write regression"))?.id;
    const reply = structuredClone((await judge("strict")(r)).answer) as { groups: { mode: string; ids: string[]; need: unknown; requirement: unknown }[] };
    for (const g of reply.groups) if (id && g.ids.includes(id) && units(r.sources)) Object.assign(g, { mode: "prohibited", need: null, requirement: null });
    return receipt(reply);
  };
  const all = await select(item, prohibits(() => true), { explicit });
  expect(all.failure).toContain("任務指定的 Skill 未載入（未被選取，來源未知）");
  expect(ids(all)).not.toContain("skill:regression-test");
  // Another unit's own limits do not withdraw the directive from the unit that may use it.
  const one = await select(item, prohibits((s) => !s.some((x) => x.text === data.targets.tests.text)), { explicit });
  expect(one.failure).toBeUndefined();
  expect(ids(one)).toContain("skill:regression-test");
  // Team roles share directives, so their existing handling stays.
  const team = await select(item, answer(/^$/), { explicit, team: true });
  expect(ids(team)).toEqual([]);
  // The contract action describes the bundled method, not any Skill of that name.
  hostSkill(".agents", "regression-test", "house rules", "body");
  const custom = await select(item, answer(/^$/), { explicit, deny: ["write-test"] });
  expect(custom.failure).toBeUndefined();
  expect(custom.sources.find((s) => s.id === "skill:regression-test")?.scope).toBe("host");
});

it.each([
  ["selected", answer(/^Write regression/)], ["no_match", answer(/^$/)], ["partial match", omits],
] as const)("#615 loads a method its own evaluation requires before the work starts when a %s leaves it out", async (_name, invoke) => {
  const item = find("same-unit/without-skill");
  const out = await select(item, invoke);
  expect(out.failure).toBeUndefined();
  expect(ids(out)).toEqual(["skill:implementation", "skill:regression-test"]);
  expect(out.notes).toContain("implement / builtin / required by s6 but not selected, loading: implementation");
  // The disagreement stays in the record. The model's answer is never rewritten.
  expect(out.notes).toContainEqual(expect.stringMatching(/^implement \/ builtin \/ (no_match|selected)$/));
  // What the check after the call would report is known before it, so no work is wasted.
  const sent = { sources: out.sources.map((s) => ({ kind: "skill", sent: "full", id: s.id })) } as unknown as Parameters<typeof skillDelivery>[0];
  expect(skillDelivery(sent, out.plans).issue).toBeUndefined();
  const small = await select(item, invoke, { budget: 1 });
  expect(small.failure).toContain("implement / delivery / 必要 Skill 未載入（實作，載入失敗，來源 s6）");
  const again = await select(item, invoke, { budget: 1, previous: small.block });
  expect([again.calls, again.block]).toEqual([0, small.block]);
});

it("#615 adds nothing for work without a required method and keeps every unmet demand blocked", async () => {
  const plain = await select(find("same-unit/without-skill"), unneeded);
  expect([plain.failure, ids(plain)]).toEqual([undefined, []]);
  const blocked = await select(find("required/external-access"), judge("strict"), { explicit: ["implementation"] });
  expect(blocked.failure).toContain("外部工具或存取權，必要，來源 s8");
  expect(blocked.failure).not.toContain("任務指定的 Skill");
  // An equivalent that is already in the prompt satisfies the requirement.
  const loaded = await select(find("same-unit/without-skill"), answer(/^$/), { loaded: ["implementation", "regression-test"] });
  expect([loaded.failure, ids(loaded)]).toEqual([undefined, []]);
});

it("#615 blocks a required method that another unit chose but that did not load", async () => {
  // The unit that requires it answers no_match. The other one picks it without requiring it.
  const item = find("same-unit/without-skill");
  const crossed: SemanticInvoker = async (r) => {
    const tests = r.sources.some((s) => s.text === data.targets.tests.text);
    const id = r.candidates.find((c) => c.description.startsWith("Implement features"))?.id;
    if (!tests) return r.purpose === "evaluate" ? judge("strict")(r) : answer(/^$/)(r);
    return r.purpose === "evaluate" ? unneeded(r) : receipt({ purpose: "select", outcome: id ? "selected" : "no_match",
      selected: id ? [id] : [], deferred: [], basis: "fixed", cites: ["s0"], missing: [] });
  };
  expect((await select(item, crossed)).failure).toBeUndefined();
  const small = await select(item, crossed, { budget: 1 });
  expect(small.failure).toContain("implement / delivery / 必要 Skill 未載入（實作，載入失敗，來源 s6）");
  const again = await select(item, crossed, { budget: 1, previous: small.block });
  expect([again.calls, again.block]).toEqual([0, small.block]);
  expect((await select(item, crossed, { previous: small.block })).failure).toBeUndefined();
});

it("#615 agrees before and after the work on a method that the contract denies", async () => {
  const item = find("same-unit/without-skill");
  const delivered = (out: Awaited<ReturnType<typeof select>>) =>
    ({ sources: out.sources.map((s) => ({ kind: "skill", sent: "full", id: s.id })) }) as unknown as Parameters<typeof skillDelivery>[0];
  // Named by the task and required by the evaluation, or only the latter.
  for (const explicit of [["regression-test"], []]) {
    const out = await select(item, answer(/^$/), { explicit, deny: ["write-test"] });
    expect([out.failure, ids(out)]).toEqual([undefined, ["skill:implementation"]]);
    expect(skillDelivery(delivered(out), out.plans, explicit, out.waived).issue).toBeUndefined();
    // Nothing else is waived: a permitted method that did not arrive is still reported.
    expect(skillDelivery({ sources: [] } as never, out.plans, explicit, out.waived).issue).toContain("必要 Skill 未載入");
  }
});

it.each(["implement", "tests"])("#615 loads the method that settles overlapping requirements when %s accepts either", async (wide) => {
  const item = find("same-unit/without-skill");
  const either: SemanticInvoker = async (r) => {
    const reply = await judge("strict")(r);
    if (r.purpose === "select") return answer(/^$/)(r);
    const unit = r.sources.some((s) => s.text === data.targets.tests.text) ? "tests" : "implement";
    const id = (text: string) => r.candidates.find((c) => c.description.startsWith(text))?.id;
    const both = [id("Implement features"), id("Write regression")];
    if (unit !== wide || both.includes(undefined)) return reply;
    const own = both[wide === "tests" ? 1 : 0]!, other = both[wide === "tests" ? 0 : 1]!;
    const answered = structuredClone(reply.answer) as { groups: { mode: string; ids: string[] }[] };
    for (const g of answered.groups) g.ids = g.ids.includes(own) ? [own, other] : g.ids.filter((x) => x !== other);
    answered.groups = answered.groups.filter((g) => g.ids.length);
    return receipt(answered);
  };
  // The loader counts two separator bytes.
  const sizes = (await select(item, answer(/^$/))).sources.map((s) => Buffer.byteLength(s.text!) + 2);
  const out = await select(item, either, { budget: Math.max(...sizes) });
  expect([out.failure, ids(out)]).toEqual([undefined, [wide === "tests" ? "skill:implementation" : "skill:regression-test"]]);
});
