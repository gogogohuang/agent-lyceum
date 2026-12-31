import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IntentSession } from "../src/intent-session.js";
import type { SemanticInvoker } from "../src/semantic-contract.js";
import { buildUnits, data, expected, writeSkills } from "./fixtures/selection-598/cases.mjs";
import { judge, receipt, type Style } from "./fixtures/selection-598/judge.js";
import { judgeRun, runCase, summarize } from "../scripts/real-runtime/selection-598.mjs";
import { runTeam } from "../src/dispatcher.js";
import { sha256Of } from "../src/context-manifest.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import type { Invoker } from "../src/adapters/types.js";
import { FULL_DONE, initGitRepo, makeEnv, write } from "./helpers.js";

const transport = vi.hoisted(() => ({ invoke: undefined as unknown }));
vi.mock("../src/semantic-invoker.js", () => ({
  createSemanticInvoker: () => (r: never) => (transport.invoke as SemanticInvoker)(r),
}));
import { semanticSkills } from "../src/semantic-session.js";

type Case = { id: string; layout: string; skills?: string[]; extra?: string; supplement?: string };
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
async function select(item: Case, invoke: SemanticInvoker, solo: { previous?: string; explicit?: string[]; loaded?: string[]; budget?: number; deny?: string[]; team?: boolean } = {}) {
  const skills = path.join(home, "project/skills");
  fs.rmSync(skills, { recursive: true, force: true });
  fs.mkdirSync(skills, { recursive: true });
  writeSkills(skills, item.skills);
  let calls = 0;
  transport.invoke = (r: never) => { calls++; return invoke(r); };
  const session = { assertCurrent() {}, priorEvaluations: () => [],
    root: { intent: { contract: { deny: solo.deny ?? [] } } } } as unknown as IntentSession;
  const out = await semanticSkills(session, {
    runtime: "codex", project: "p", home: path.join(home, "data"), role: "developer", loaded: new Set(solo.loaded), budget: solo.budget ?? 16384,
    roots: [{ scope: "project", origin: "project", anchor: home, dir: skills, project: "p" }],
    explicit: solo.explicit ?? [],
  }, buildUnits(item, "codex"), { home, runtime: "codex", model: undefined, timeoutSec: 1 },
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

it("#598 offers a directive Skill from a later inventory before settling on a local one", async () => {
  // The project Skill satisfies the local stage before the bundled one is seen.
  const found = await select(find("same-unit/with-skill"), answer(/^(Migrate project|Write regression)/), { explicit: ["regression-test"] });
  expect(found.failure).toBeUndefined();
  expect(found.sources.map((s) => s.id).sort()).toEqual(["skill:config-migration-docs", "skill:regression-test"]);
});

it.each([
  ["selected", answer(/^Implement features/)], ["no_match", answer(/^$/)], ["deferred", answer(/^$/, "deferred")],
] as const)("#598 blocks an offered directive Skill that a %s answer leaves out", async (_name, invoke) => {
  const item = find("same-unit/without-skill");
  const explicit = ["regression-test"];
  const out = await select(item, invoke, { explicit });
  expect(out.failure).toContain("任務指定的 Skill 未載入");
  // The same inputs reuse the block. New evidence is judged again.
  const again = await select(item, invoke, { explicit, previous: out.block });
  expect([again.calls, again.block]).toEqual([0, out.block]);
  expect((await select({ ...item, supplement: "補充說明" }, invoke, { explicit, previous: out.block })).calls).toBeGreaterThan(0);
  // Already in the prompt, or prohibited by the contract itself. Another denied action proves nothing.
  expect((await select(item, invoke, { explicit, loaded: explicit })).failure).toBeUndefined();
  expect((await select(item, invoke, { explicit, deny: ["write-test"] })).failure).toBeUndefined();
  expect((await select(item, invoke, { explicit, deny: ["write-product"] })).failure).toBeTruthy();
  // The bundled method is what the contract action describes, not any Skill of that name.
  const custom = path.join(home, ".agents/skills/regression-test");
  fs.mkdirSync(custom, { recursive: true });
  fs.writeFileSync(path.join(custom, "SKILL.md"), "---\nname: regression-test\ndescription: house rules\n---\nbody\n");
  expect((await select(item, invoke, { explicit, deny: ["write-test"] })).failure).toBeTruthy();
  // Team roles share directives, so their existing handling stays.
  expect((await select(item, invoke, { explicit, team: true })).failure).toBeUndefined();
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
  // Team keeps its check after the call.
  expect((await select(item, judge("strict"), { budget: 1, team: true })).failure).toBeUndefined();
});

it("#598 accepts an equivalent method and blocks a required one that a released reply leaves out", async () => {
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
  expect(omitted.failure).toContain("implement / delivery / 必要 Skill 未載入（實作，未被選取，來源 s6）");
  // One blocked unit is enough, and the delivered one is not blamed.
  expect(omitted.failure).not.toContain("tests / delivery");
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

it.each(["ordinary", "mandatory", "directive"])("#598 hands the whole task to the native agent unless a Skill is mandatory (%s)", async (mode) => {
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
    const text = (mode === "directive" ? "---\nskills: [change-review]\n---\n" : "") + document(mode === "mandatory");
    const result = await runTeam({ ...options, task: prepareTask({ text, cwd: env.root, runDir }) });
    const state = () => loadRunState(runDir);
    if (mode !== "ordinary") {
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
    // Verification still rejects the incomplete delivery, and no review is assumed.
    expect(prompts).toHaveLength(2);
    expect(state().verify?.map((v) => v.passed)).toEqual([false, true]);
    expect(state().review).not.toBe("pass");
  } finally {
    env.cleanup();
  }
}, 30000);

it("#598 keeps the real-model replay on the same verdict as the product and lists cases without a flag", async () => {
  const code = path.resolve(".");
  const modules = { contract: await import("../src/semantic-contract.js"), runtime: await import("../src/intent-runtime.js") };
  for (const item of cases) for (const style of styles) {
    const product = await select(item, judge(style));
    const replay = await runCase(item, "codex", judge(style), code, modules);
    expect([item.id, style, replay.blocked, replay.unknown]).toEqual([item.id, style, !!product.failure, false]);
  }
  const failed = judgeRun([{ gap: "select", binding: { unitId: "u" }, selection: null }], modules.contract);
  expect(summarize(find("required/named-skill"), [failed])).toMatchObject({ samples: 1, blocked: 0, falseRelease: 0, unknown: 1, interventions: 1 });
  const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/real-runtime/selection-598.mjs", ...args],
    // No runtime is reachable, so a launch attempt could not pass unnoticed.
    { encoding: "utf8", env: { HOME: home, PATH: "/nonexistent" }, timeout: 15000 });
  const listed = run("--runs", "2");
  expect(listed.status, listed.stderr).toBe(0);
  expect(listed.stdout.trim().split("\n").map((l) => JSON.parse(l).case)).toEqual(cases.map((c) => c.id));
  expect(run("--runs", "0").status).toBe(1);
  expect(run("--case", "missing").status).toBe(1);
}, 30000);
