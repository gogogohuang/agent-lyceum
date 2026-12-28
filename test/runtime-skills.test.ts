import { followupMessageBody } from "../src/task.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import type { WakeInput } from "../src/adapters/types.js";
import { readContextCalls } from "../src/context-calls.js";
import { sha256Of } from "../src/context-manifest.js";
import { recordCalls } from "../src/context-record.js";
import { rotationDelivery } from "../src/rotation-delivery.js";
import { assignmentFocus, runtimeSkills } from "../src/runtime-skills.js";
import { discoverSkills } from "../src/skills.js";
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-skills-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("AGENT_LYCEUM_HOME", undefined);
  vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(home, "config"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});
function install(host: string, name: string, text: string, portable = false) {
  const dir = path.join(home, host, "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    "---\nname: " +
      name +
      "\ndescription: Diagnose database query latency\nlyceum: {portable: " +
      portable +
      "}\n---\n" +
      text,
  );
  return dir;
}
function choose(runtime: string, task = "Diagnose database query latency", explicit?: string[], excluded?: string,
  dataHome = path.join(home, "data")) {
  return runtimeSkills({
    runtime,
    explicit,
    gate: excluded ? {exclude: [{source: excluded, reason:"restricted"}]} : {},
    task,
    home: dataHome,
    project: "demo",
    role: "developer",
    budget: 8000,
    roots: [],
    loaded: new Set(),
  });
}
it.each([
  ["legacy", "~/.agents"],
  ["legacy", "~/.agents/skills"],
  ["legacy", "~/.agents/skills/private"],
  ["data", ".agents/skills/private"],
  ["config", ".agents/skills/private"],
])("skips the overlapping host before discovery and still uses portable skills (%s %s)", (source, location) => {
  const blocked = path.dirname(install(".agents", "slow-query", "BLOCKED"));
  install(".claude", "slow-query", "SAFE", true);
  if (source === "legacy") vi.stubEnv("AGENT_LYCEUM_HOME", location);
  if (source === "config") vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(home, location));
  const dataHome = path.join(home, source === "data" ? location : "data");
  const reads = vi.spyOn(fs, "readdirSync");
  const result = choose("codex", undefined, undefined, undefined, dataHome);
  expect(reads.mock.calls.map(([dir]) => dir)).not.toContain(blocked);
  expect(result.roots.map((r) => r.dir)).not.toContain(blocked);
  expect(result.sources.map((s) => s.scope)).toEqual(["portable"]);
  expect(result.sources[0]?.text).toContain("SAFE");
});
it("selects again in both directions without probing the other side on a match", () => {
  install(".agents", "slow-query", "FIRST");
  install(".claude", "slow-query", "SECOND");
  for (const [runtime, body] of [
    ["codex", "FIRST"],
    ["claude-code", "SECOND"],
    ["codex", "FIRST"],
  ] as const) {
    const result = choose(runtime);
    expect(result.roots).toHaveLength(1);
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]!.text).toContain(body);
  }
});
it.each([true, false])("AC57 detects a previous automatic skill after rotation (inject previous: %s)", async (inject) => {
  install(".agents", "slow-query", 'Check "old" <plan> & timings');
  install(".claude", "slow-query", "Check current plan");
  const agent = "developer";
  async function wake(round: number, runtime: string, extra = "") {
    const { sources } = choose(runtime);
    const userPrompt = sources[0]!.text!;
    await recordCalls(async (input) => {
      input.observePrompt?.(input.systemPrompt, input.userPrompt + extra);
      return { ok: true, text: "ok", exitCode: 0, timedOut: false };
    }, {
      dir: home, call: () => `r${round}/1`, sources, gaps: [],
      meta: { agent, runtime, round, attempt: 1, purpose: "wake", phase: "start", model: null },
      classifier: () => { throw new Error("unexpected lookup"); }, log: () => {},
    })({ systemPrompt: "sys", userPrompt } as WakeInput);
    return userPrompt;
  }
  const previous = await wake(1, "codex");
  await wake(2, "claude-code", inject ? "\n" + previous : "");
  const records = readContextCalls(home);
  expect(records.unreadable).toBe(0);
  expect(records.rows).toHaveLength(2);
  const result = rotationDelivery({
    observedRotations: 1, incomplete: false,
    timeline: [{
      agent, runtime: "claude-code", round: 2, phase: "rotation", completed: true, attempt: "r2", calls: 1,
      prefixes: [{ call: "r2/1", bytes: 3, version: 1, sha256: sha256Of("sys") }],
    }],
  }, records);
  expect(result.freshness).toEqual(inject
    ? { known: 2, unknown: 0, conflicts: 1, confirmedStale: 1 }
    : { known: 1, unknown: 0, conflicts: 0, confirmedStale: 0 });
});
it("only shares portable guidance and keeps discovery free of body text", () => {
  const dir = install(".claude", "slow-query", "PORTABLE_BODY", true);
  expect(discoverSkills([{ dir: path.dirname(dir), scope: "global" }])[0]?.text).toBe("");
  const verified = choose("codex");
  expect(verified.sources[0]?.text).toContain("PORTABLE_BODY");
  expect(verified.expected.groups).toContainEqual({
    mode: "required", basis: "query evidence", ids: ["skill:slow-query"],
  });
  install(".claude", "slow-query", "Use scripts/tool", true);
  const rejected = choose("codex");
  expect(rejected.sources).toEqual([]);
  expect(rejected.notes).toContain("unverified dependency: slow-query");
  expect(rejected.expected.groups.filter(g => g.mode === "required").flatMap(g => g.ids))
    .not.toContain("skill:slow-query");
  install(".claude", "slow-query", "NOT_PORTABLE");
  expect(choose("codex").sources).toEqual([]);
});
it.each([
  ["codex", ".agents", ".claude"],
  ["claude-code", ".claude", ".agents"],
])("does not probe the other side when an explicit local skill covers the task: %s", (runtime, own, other) => {
  install(own, "slow-query", "LOCAL");
  install(other, "query-latency", "REMOTE", true);
  const result = choose(runtime, undefined, ["slow-query"]);
  expect(result.sources.map((s) => s.id)).toEqual(["skill:slow-query"]);
  expect(result.roots.map((r) => r.dir)).not.toContain(path.join(home, other, "skills"));
});
it.each([
  ["codex", ".claude"],
  ["claude-code", ".agents"],
])("does not supplement an ability already covered by a portable skill: %s", (runtime, other) => {
  install(other, "implement-test-query", "BOTH", true);
  install(other, "test-query", "REDUNDANT", true);
  const result = choose(runtime, "Implement and test database query latency");
  expect(result.sources.map((s) => s.id)).toEqual(["skill:implement-test-query"]);
  expect(result.roots.find((r) => r.dir === path.join(home, other, "skills"))?.portableNames)
    .toEqual(["implement-test-query"]);
});
it.each([
  ["codex", ".claude"],
  ["claude-code", ".agents"],
])("excludes non-portable, denied and entry skills from the other side with a reason: %s", (runtime, other) => {
  const shared = (result: ReturnType<typeof choose>) =>
    result.roots.find((r) => r.dir === path.join(home, other, "skills"))?.portableNames;
  install(other, "lyceum", "NEVER", true);
  install(other, "slow-query", "BODY");
  const local = choose(runtime);
  expect(local.sources).toEqual([]);
  expect(local.notes).toContain("not portable: slow-query");
  expect(shared(local)).toEqual([]);

  install(other, "slow-query", "BODY", true);
  const refused = choose(runtime, undefined, undefined, path.join(home, other, "skills", "slow-query", "SKILL.md"));
  expect(refused.sources).toEqual([]);
  expect(refused.notes).toContain("gate denied: slow-query");
  expect(shared(refused)).toEqual([]);
  expect(refused.expected.groups.flatMap(g => g.ids)).not.toContain("skill:slow-query");

  const allowed = choose(runtime);
  expect(allowed.sources.map((s) => s.id)).toEqual(["skill:slow-query"]);
  expect(shared(allowed)).toEqual(["slow-query"]);
});
it("defers ambiguous matches, excludes the entry and only adds guidance after evidence", () => {
  install(".agents", "lyceum", "NEVER");
  install(".agents", "slow-query", "QUERY");
  expect(choose("codex", "改善登入頁效能").sources).toEqual([]);
  expect(choose("codex").sources.map((s) => s.id)).toEqual(["skill:slow-query"]);
  install(".agents", "another", "TIE");
  expect(choose("codex").sources).toEqual([]);
});
it("can use the packaged skills in a blank home", () => {
  expect(choose("claude-code", "修復錯誤").sources.map((s) => s.id)).toEqual(["skill:implementation"]);
  expect(choose("codex", "Check the result with npm test").sources).toEqual([]);
  expect(choose("codex", "Write regression tests").sources.map((s) => s.id)).toEqual(["skill:regression-test"]);
});
function withLoaded(loaded: string[], explicit?: string[]) {
  return runtimeSkills({
    runtime: "codex", role: "developer", task: "Implement and test database query latency",
    home: path.join(home, "data"), project: "demo", roots: [], budget: 8000,
    loaded: new Set(loaded), explicit,
  });
}
it("fills only the missing capability locally before probing portable skills", () => {
  const dir = install(".agents", "query-guide", "ALREADY LOADED");
  fs.writeFileSync(path.join(dir, "SKILL.md"),
    "---\nname: query-guide\ndescription: Implement database query latency improvements\n---\nALREADY LOADED");
  install(".agents", "test-query", "LOCAL");
  install(".claude", "test-query", "REMOTE", true);
  const result = withLoaded(["query-guide"]);
  expect(result.sources.map(s => [s.id, s.scope])).toEqual([["skill:test-query", "host"]]);
  expect(result.roots).toHaveLength(1);
});
it("uses only portable guidance for a missing capability from the other runtime", () => {
  install(".claude", "test-query", "PRIVATE");
  install(".claude", "test-latency", "SHARED", true);
  const result = withLoaded(["implementation"]);
  expect(result.sources.map(s => [s.id, s.scope])).toEqual([["skill:test-latency", "portable"]]);
});
it("does not expand a preloaded explicit selection or reload covered capabilities", () => {
  install(".agents", "test-query", "EXTRA");
  expect(withLoaded(["implementation"], ["implementation"]).sources).toEqual([]);
  expect(withLoaded(["implementation", "regression-test"]).sources).toEqual([]);
});
it("waits for trace evidence before cross-language database guidance", () => {
  install(".agents", "slow-query", "QUERY");
  expect(choose("codex", "登入頁回應太慢").sources).toEqual([]);
  expect(choose("codex", "改善登入頁效能，沒有慢查詢").sources).toEqual([]);
  expect(choose("codex", "追蹤資料確認慢查詢").sources.map((s) => s.id)).toEqual(["skill:slow-query"]);
});

it.each([
  ["Add the named export convert. contract.test.mjs, package.json and everything else stay unchanged.", "Module exports named function convert.", "implementation"],
  ["新增 convert 函式。既有 contract.test.mjs 保持不變。", "具名匯出 convert 函式。", "implementation"],
  ["Create converter.test.mjs. contract.test.mjs stays unchanged.", "converter.test.mjs uses assert.", "regression-test"],
  ["Implement only the converter. Reviewer checks after integration.", "Module exports named function convert.", "implementation"],
  ["只實作一般數值轉換。最後由 inspector 獨立審查。", "具名匯出 convert 函式。", "implementation"],
  ["Add the combined temperature test. Inspector reviews next.", "temperature.test.mjs uses assert.", "regression-test"],
  ["現在新增驗證，之後由 inspector 獨立審查。", "temperature.test.mjs 為獨立測試。", "regression-test"],
])("selects the delegated deliverable without importing downstream review: %s", (goal, shape, expected) => {
  const dir = install(".agents", "pr-code-review", "REVIEW ONLY");
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: pr-code-review\ndescription: Review feature implementation and check temperature converter tests\n---\nREVIEW ONLY");
  const task = "## Goal\n" + goal + "\n## Shape\n" + shape + "\n## Acceptance criteria\nReview the feature and verify all tests after integration.";
  const selection = runtimeSkills({
    runtime: "codex", role: "developer", task, assignment: assignmentFocus("Temperature converter", task),
    home: path.join(home, "data"), project: "demo", roots: [], loaded: new Set(), budget: 8000,
  });
  expect(selection.sources.map(s => s.id)).toEqual(["skill:" + expected]);
  expect(selection.expected.groups).toContainEqual(expect.objectContaining({ mode: "required", ids: ["skill:" + expected] }));
  expect(selection.expected.groups).toContainEqual(expect.objectContaining({ mode: "forbidden", ids: ["skill:pr-code-review", "skill:change-review"] }));
});

it("keeps implementation and downstream testing instructions out of the Team inspector", () => {
  const selection = runtimeSkills({
    runtime: "claude-code", task: "Review the diff: implement feature, add tests, verify only.", reviewer: "inspector",
    role: "inspector", project: "demo", home: path.join(home,"data"), budget: 8000, roots: [], loaded: new Set(),
  });
  expect(selection.sources.map(s => s.id)).toEqual(["skill:change-review"]);
  expect(selection.expected.groups.filter(g => g.mode === "required").map(g => g.ids)).toEqual([["skill:change-review"]]);
});

it("does not let a plan-excluded candidate cause a tie or a false missed skill", () => {
  const denied = install(".agents", "sql-a", "DENIED");
  install(".agents", "sql-b", "ALLOWED");
  const result = choose("codex", undefined, undefined, path.join(denied, "SKILL.md"));
  expect(result.sources.map(s => s.id)).toEqual(["skill:sql-b"]);
  expect(result.expected.groups.find(g => g.basis === "query evidence")?.ids).toEqual(["skill:sql-b"]);
  expect(result.notes).toContain("gate denied: sql-a");
});

it("deduplicates already injected instructions across names but keeps distinct skill bodies", () => {
  install(".agents", "test-query", "Load schema samples\nRecord checkpoint: verify-schema");
  const select = (body: string) => runtimeSkills({
    runtime: "codex", role: "developer", task: "Test database query latency",
    home: path.join(home, "data"), project: "demo", roots: [], budget: 8000,
    loaded: new Set(["integration"]), injectedTexts: [body],
  });
  expect(select("Load schema samples\nRecord checkpoint: verify-schema").sources).toEqual([]);
  expect(select("Check interface declarations").sources.map(s => s.id)).toEqual(["skill:test-query"]);
});

it("preserves identical instructions that refer to different skill directories", () => {
  const instructions = "Read references/schema.md";
  install(".agents", "test-query", instructions);
  const result = runtimeSkills({
    runtime: "codex", role: "developer", task: "Test database query latency",
    home: path.join(home, "data"), project: "demo", roots: [], budget: 8000,
    loaded: new Set(["integration"]), injectedTexts: [instructions],
  });
  expect(result.sources.map(s => s.id)).toEqual(["skill:test-query"]);
});

it.each([
  ["codex", ".claude", "Requires phantom-library v99 to function."],
  ["claude-code", ".agents", "Depends on the external phantom-library package."],
  ["codex", ".claude", "需要安裝外部套件 phantom-library 才能使用。"],
])("rejects unverified dependencies before granting portable access on %s: %s", (runtime, origin, body) => {
  install(origin, "slow-query", body, true);
  const result = choose(runtime);
  expect(result.sources).toEqual([]);
  expect(result.roots.flatMap(r => r.portableNames ?? [])).toEqual([]);
  expect(result.notes).toContain("unverified dependency: slow-query");
});

it.each(["codex", "claude-code"])("does not infer test work from unrelated spec prefixes on %s", (runtime) => {
  for (const task of ["Organize quartz specimens", "Summarize the special offers"]) {
    expect(choose(runtime, task).sources).toEqual([]);
  }
  expect(choose(runtime, "Write regression specs").sources.map(s => s.id)).toContain("skill:regression-test");
});
it.each(["codex", "claude-code"])("respects an explicit choice among equivalent %s skills", runtime => {
  const host = runtime === "codex" ? ".agents" : ".claude";
  install(host, "alpha", "UNREQUESTED");
  install(host, "beta", "REQUESTED");
  const result = choose(runtime, undefined, ["beta"]);
  expect(result.sources.map(s => s.id)).toEqual(["skill:beta"]);
  expect(result.sources[0]?.required).toBe(true);
});

it.each([
  ["codex", "CODEX_HOME", ".claude"],
  ["claude-code", "CLAUDE_CONFIG_DIR", ".agents"],
])("AC34 uses a trusted configured %s installation before portable alternatives", (runtime, variable, other) => {
  const base = path.join(home, "user-runtime");
  install("user-runtime", "query-guide", "LOCAL-CUSTOM");
  install(other, "query-guide", "PORTABLE-CONTROL", true);
  vi.stubEnv(variable, base);
  expect(choose(runtime).sources[0]?.text).toContain("LOCAL-CUSTOM");
  vi.stubEnv(variable, path.join(home, "alias"));
  fs.symlinkSync(base, path.join(home, "alias"), "dir");
  expect(choose(runtime).sources[0]?.text).toContain("PORTABLE-CONTROL");
  vi.stubEnv(variable, base);
  fs.chmodSync(base, 0o777);
  expect(choose(runtime).sources[0]?.text).toContain("PORTABLE-CONTROL");
  fs.chmodSync(base, 0o700);
  install("config/foreign", "query-guide", "CONFIG-LEAK");
  vi.stubEnv(variable, path.join(home, "config", "foreign"));
  expect(choose(runtime).sources[0]?.text).toContain("PORTABLE-CONTROL");
});

it.each([
  "只讀驗證 double 並執行 npm test。若結果不符，回報實際值並停止，不要修復。",
  "Run regression tests. Report failures, do not fix the bug.",
  "只做回歸測試，禁止修正缺陷。",
])("AC43 excludes prohibited fixes from a verification wake: %s", task => {
  const choice = choose("codex", task);
  expect(choice.sources.map(s => s.id)).toEqual(["skill:regression-test"]);
  expect(choice.expected.groups.some(g => g.mode === "required" && g.basis === "implementation deliverable")).toBe(false);
});
it("AC43 preserves scoped positive implementation requests", () => {
  for (const task of ["修復匯出錯誤，不要修正其他缺陷", "不要修正登入但修復匯出", "Do not fix the login bug but fix the export bug."]) {
    expect(choose("claude-code", task).sources.map(s => s.id)).toEqual(["skill:implementation"]);
  }
});

it.each(["只抄錄標題「修復」，不要進行任何操作。", "Transcribe only the title “Fix” verbatim."])(
  "AC43 does not treat quoted copy as instructions: %s", task => {
    expect(choose("codex", task).sources).toEqual([]);
    expect(choose("claude-code", task + " Fix an export bug.").sources.map(s => s.id)).toEqual(["skill:implementation"]);
  },
);

it.each(["Run regression tests for the fixture. Do not fix the bug.",
  "只讀驗證，若失敗請停止，不要修復。授權執行 fixture 的 npm test。"])(
  "AC43 distinguishes test fixtures from requested fixes: %s", task => {
    expect(choose("codex", task).sources.map(s => s.id)).toEqual(["skill:regression-test"]);
    for (const action of ["Fix", "Fixing", "Fixes"]) {
      expect(choose("claude-code", action + " login").sources.map(s => s.id)).toEqual(["skill:implementation"]);
    }
  },
);

it.each(["新增回歸測試，使用 fixture，不要修復", "Add regression tests with fixtures. Do not fix bugs."])(
  "AC43 test creation alone does not request product implementation: %s", task => {
    for (const runtime of ["codex", "claude-code"] as const) {
      expect(choose(runtime, task).sources.map(s => s.id)).toEqual(["skill:regression-test"]);
      expect(choose(runtime, "Add an endpoint. " + task).sources.map(s => s.id)).toContain("skill:implementation");
    }
  },
);

it.each([
  "新增回歸測試。只新增 test/example.test.ts，驗證「修復缺陷」需要 implementation。",
  "Add a regression test for the phrase 'fix a defect'.\n- Allowed: add test/example.test.ts only.",
])("AC43 examples in a test-only file request are not implementation deliverables: %s", task => {
  const result = choose("claude-code", task);
  expect(result.sources.map(s => s.id)).toEqual(["skill:regression-test"]);
  expect(result.expected.groups.filter(g => g.mode === "required").map(g => g.ids)).toEqual([["skill:regression-test"]]);
  expect(choose("codex", "Add test/example.test.ts and fix a defect in src/example.ts").sources.map(s => s.id))
    .toContain("skill:implementation");
});

it("keeps the downstream independent review out of the Solo developer's test-only prompt", () => {
  const task = "新增回歸測試。只新增 test/example.test.ts，驗證「修復缺陷」需要 implementation。\nIndependent review on Codex.";
  for (const runtime of ["codex", "claude-code"] as const) {
    const result = choose(runtime, task);
    expect(result.sources.map(s => s.id)).toEqual(["skill:regression-test"]);
    expect(result.expected.groups.find(g => g.ids.includes("skill:change-review"))?.mode).toBe("forbidden");
  }
});

it.each([
  "測試已新增，這次只做唯讀驗證及據實回報。若實作與測試已完成，由核心啟動必要獨立審查。",
  "The fix is complete. This is a verification-only regression test. Independent review follows.",
])("AC43 a verification-only follow-up does not repeat completed work: %s", task => {
  for (const runtime of ["codex", "claude-code"] as const) {
    const result = choose(runtime, task);
    expect(result.sources.map(s => s.id)).toEqual(["skill:regression-test"]);
    expect(result.expected.groups.find(g => g.ids.includes("skill:implementation"))?.mode).not.toBe("required");
  }
});

it.each([
  ["Add a read-only delivery note for label", "只需說明英文字母如何顯示，不修改任何專案檔案。", []],
  ["新增唯讀說明", "僅回覆說明，不修改專案。", []],
  ["Add a read-only field", "Implement feature: a read-only field on the form.", ["skill:implementation"]],
  ["補充唯讀交付說明", "只說明空白如何顯示，不改任何專案檔案。", []],
  ["Explain the output", "Describe whitespace handling. Do not edit files.", []],
  ["補充回歸測試", "新增回歸測試", ["skill:regression-test"]],
])("AC35 user follow-up scopes capability selection to the current deliverable: %s", (subject, goal, expected) => {
  const task = `# ${subject}\n## Goal\n${goal}\n## Scope\nPrior examples: 修復缺陷, fix a defect. Original: test/display.test.mjs\n## Verification\nnpm test`;
  const body = followupMessageBody({ text: task, acceptance: "Fix a defect", taskFile: "task.md", reportFile: "result.md", handoffLine: "", hasSteps: false });
  expect(assignmentFocus(subject, task, true)).toBeUndefined();
  for (const runtime of ["codex", "claude-code"] as const) {
    const result = runtimeSkills({
      runtime, role: "developer", task, assignment: assignmentFocus(subject, body, true),
      project: "demo", home, roots: [], budget: 16384, loaded: new Set(),
    });
    expect(result.sources.filter(s => s.selected).map(s => s.id)).toEqual(expected);
    expect(result.expected.groups.filter(g => g.mode === "required").flatMap(g => g.ids)).toEqual(expected);
  }
});
