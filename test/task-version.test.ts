import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readFixedVersion, parseTaskVersion, publishTaskVersion, readTaskVersion, TaskVersionConflict } from "../src/task-version.js";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-version-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const intent = {
  request: "原始需求", clarifications: [], assumptions: [], sources: ["ticket"],
  allow: ["src"], exclude: ["src/private"],
  criteria: [{ id: "AC3", expected: "只讀取 src 內的檔案。" }],
};
const original = `## Goal
保留原始目標
## Intent
${JSON.stringify(intent)}
## Constraints
- 保留紀錄
## 禁止事項
- 不得發布
## 授權
- 可讀取
## Decisions
- 使用 JSON
## Acceptance criteria
- [ ] AC3　只讀取 src 內的檔案
- [x] AC4：只讀取 src/api 內的檔案。
- AC5 只讀取 SRC 內的檔案。
## Sources
ticket#533`;

it("AC7 merges matching Chinese criteria with both references and keeps distinct scopes", () => {
  const { current } = parseTaskVersion(original);
  expect(current.criteria).toEqual([
    { expected: intent.criteria[0]!.expected, refs: ["Intent/AC3", "Acceptance criteria/1"] },
    { expected: "只讀取 src/api 內的檔案。", refs: ["Acceptance criteria/2"] },
    { expected: "只讀取 SRC 內的檔案。", refs: ["Acceptance criteria/3"] },
  ]);
  expect(current.sources).toEqual(["ticket", "ticket#533"]);
});

it("AC3 reads each published increment independently and keeps prior fixed versions", () => {
  const first = publishTaskVersion(dir, 0, original);
  const second = publishTaskVersion(dir, 1, "補測試\n## 驗收條件\n- 只驗收新增測試");
  expect(second.fixed).toEqual(first.fixed);
  expect(second.current.increment).toBe("補測試");
  expect(second.current.criteria.map(c => c.expected)).toEqual(["只驗收新增測試"]);
  const third = publishTaskVersion(dir, 2, "## Goal\n補文件\n## Constraints\n不得刪檔\n## 決策\n改用 YAML");
  expect(third.fixed).toMatchObject({
    goal: "保留原始目標", version: 2, constraints: ["不得刪檔", "保留紀錄"], decisions: ["改用 YAML"], prohibitions: ["不得發布"],
    approvals: ["可讀取"], allow: ["src"], exclude: ["src/private"],
  });
  expect(third.current).toMatchObject({ source: "followups/2.md", increment: "補文件", criteria: [] });
  expect(readFixedVersion(dir, 1)).toEqual(first.fixed);
  expect(readFixedVersion(dir, 2)).toEqual(third.fixed);
  expect(() => readFixedVersion(dir, 3)).toThrow("Unknown published fixed version");
  expect(readTaskVersion(dir, 0)).toEqual(first);
  expect(readTaskVersion(dir, 1)).toEqual(second);
  fs.renameSync(path.join(dir, "task-versions/0.json"), path.join(dir, "archived"));
  expect(readTaskVersion(dir)).toEqual(third);
  expect(() => publishTaskVersion(dir, 2, "overwrite")).toThrow();
  expect(() => readTaskVersion(dir, -1)).toThrow();
});

it("AC4 reports all missing and widened fields without publishing or overwriting", () => {
  const first = publishTaskVersion(dir, 0, original);
  const folder = path.join(dir, "task-versions");
  const bytes = fs.readFileSync(path.join(folder, "0.json"));
  const change = `## Intent
${JSON.stringify({ ...intent, allow: ["src", "test"], exclude: [] })}
## 授權
- 可讀取
- 可發布`;
  expect.assertions(7);
  try {
    publishTaskVersion(dir, 1, change, "replace");
  } catch (e) {
    expect(e).toBeInstanceOf(TaskVersionConflict);
    expect(e).toMatchObject({ segment: 1, differences: expect.arrayContaining([
      "constraints: -保留紀錄", "prohibitions: -不得發布", "approvals: +可發布",
      "allow: +test", "exclude: -src/private",
    ]) });
  }
  expect(() => publishTaskVersion(dir, 1, "## 禁止事項\n")).toThrow("prohibitions: -不得發布");
  expect(() => publishTaskVersion(dir, 1, "## 授權\n")).toThrow("approvals: -可讀取");
  expect(fs.readdirSync(folder)).toEqual(["0.json"]);
  expect(fs.readFileSync(path.join(folder, "0.json"))).toEqual(bytes);
  expect(readTaskVersion(dir)).toEqual(first);
});

it("keeps typed path and unit grants, read-only and action bans", () => {
  const contract = {
    revision: 1, version: 1, readOnly: true, deny: ["write-test"],
    sources: [{ id: "ticket", version: "1", quote: "src" }],
    paths: [{ id: "p", value: "src", kind: "literal", sourceId: "ticket" }],
    units: [{ id: "u", role: "owner", phase: "view", sourceId: "ticket", action: "read", pathIds: ["p"], capabilities: [] }],
  };
  const doc = (c: unknown) => "## Intent\n" + JSON.stringify({ ...intent, exclude: [], contract: c });
  const first = parseTaskVersion(doc(contract));
  expect(first.current.intentSources).toEqual(contract.sources);
  expect(parseTaskVersion("追加", first).fixed).toEqual(first.fixed);
  expect(() => parseTaskVersion(doc({ ...contract, readOnly: false, deny: [] }), first))
    .toThrow(/readOnly.*deny: -write-test/);
  expect(() => parseTaskVersion(doc({ ...contract, paths: [{ ...contract.paths[0], kind: "directory" }] }), first))
    .toThrow(/grants: .*directory/);
  expect(() => parseTaskVersion(doc({ ...contract, units: [{ ...contract.units[0], action: "write-product" }] }), first))
    .toThrow(/grants: .*write-product/);
});

it("reads legacy files without rewriting them and skips fenced headings", () => {
  fs.writeFileSync(path.join(dir, "task.md"), "原始\n~~~\n## Constraints\n範例\n~~~");
  fs.mkdirSync(path.join(dir, "followups"));
  fs.writeFileSync(path.join(dir, "followups/1.md"), "追加");
  expect(readTaskVersion(dir).fixed.constraints).toEqual([]);
  expect(readTaskVersion(dir).current.increment).toBe("追加");
  expect(readTaskVersion(dir, 0).current.document).toContain("範例");
  expect(fs.existsSync(path.join(dir, "task-versions"))).toBe(false);
});

it("supports a complete replacement with stronger protections and unchanged grants", () => {
  const first = publishTaskVersion(dir, 0, original);
  const replacement = original.replace("保留原始目標", "本次目標").replace("不得發布", "不得發布\n- 不得推送");
  const next = publishTaskVersion(dir, 1, replacement, "replace");
  expect(next.fixed).toEqual({ ...first.fixed, version: 2, prohibitions: ["不得推送", "不得發布"] });
  expect(next.current.increment).toBe("本次目標");
  expect(() => publishTaskVersion(dir, 2, original, "replace")).toThrow("prohibitions: -不得推送");
  expect(readTaskVersion(dir)).toEqual(next);
  expect(readFixedVersion(dir, 1)).toEqual(first.fixed);
});

it("keeps the original constraints when a follow-up claims a broader scope", () => {
  const first = parseTaskVersion(original);
  const changed = "## Intent\n" + JSON.stringify({ ...intent, allow: ["src", "docs"] });
  expect(() => parseTaskVersion(changed, first)).toThrow("allow: +docs");
  expect(() => parseTaskVersion("## Constraints\n可選擇保留紀錄", first, "replace")).toThrow("constraints: -保留紀錄");
  expect(() => parseTaskVersion("## Intent\n{", first)).toThrow();
  expect(() => parseTaskVersion("## Intent\n{}\n## Intent\n{}", first)).toThrow("Duplicate Intent");
});

it("merges only new protections across deltas, including legacy files", () => {
  const delta = `## Intent
${JSON.stringify({ ...intent, exclude: ["src/other"] })}
## Constraints
- 不得刪檔
## 禁止事項
- 不得推送`;
  const first = publishTaskVersion(dir, 0, original);
  const next = publishTaskVersion(dir, 1, delta);
  expect(next.fixed).toMatchObject({
    constraints: ["不得刪檔", "保留紀錄"], prohibitions: ["不得推送", "不得發布"],
    exclude: ["src/other", "src/private"],
  });
  expect(parseTaskVersion(delta, next).fixed).toEqual(next.fixed);
  expect(() => parseTaskVersion("## 授權\n可發布", first)).toThrow("approvals: +可發布");
  const legacy = path.join(dir, "legacy");
  fs.mkdirSync(path.join(legacy, "followups"), { recursive: true });
  fs.writeFileSync(path.join(legacy, "task.md"), original);
  fs.writeFileSync(path.join(legacy, "followups/1.md"), delta);
  fs.writeFileSync(path.join(legacy, "followups/2.md"), "追加");
  expect(readTaskVersion(legacy, 1)).toEqual(next);
  expect(readTaskVersion(legacy).fixed).toEqual(next.fixed);
});

it("keeps follow-up review wording local while retaining permanent read-only", () => {
  const doc = (readOnly: boolean) => "## Intent\n" + JSON.stringify({ ...intent, contract: {
    revision: 1, version: 1, readOnly, deny: [], sources: [{ id: "ticket", version: "1", quote: "src" }],
    paths: [], units: [{ id: "u", role: "dev", phase: "view", action: "read", sourceId: "ticket", pathIds: [], capabilities: [] }],
  } });
  const first = publishTaskVersion(dir, 0, doc(false));
  const review = publishTaskVersion(dir, 1, "唯讀審查目前結果");
  expect(review.fixed).toEqual(first.fixed);
  expect(readTaskVersion(dir, 1).current.readOnly).toBe(true);
  expect(publishTaskVersion(dir, 2, "繼續實作").current.readOnly).toBe(false);
  expect(publishTaskVersion(dir, 3, doc(false)).fixed).toEqual(first.fixed);
  const locked = parseTaskVersion(doc(true), review);
  expect(locked.fixed.readOnly).toBe(true);
  expect(parseTaskVersion("追加", locked).current.readOnly).toBe(true);
  expect(() => parseTaskVersion(doc(false), locked)).toThrow("readOnly: true -> false");
});

it("treats typed exclusions as restrictions without adding grants", () => {
  function doc(exclude: string[]) {
    const contract = {
      revision: 1, version: 1, readOnly: false, deny: [],
      sources: [{ id: "ticket", version: "1", quote: "src" }],
      paths: ["src", ...exclude].map(value => ({ id: value, value, kind: "directory", sourceId: "ticket" })),
      units: [{ id: "u", role: "dev", phase: "edit", action: "write-product", sourceId: "ticket", pathIds: ["src"], capabilities: [] }],
    };
    return "## Intent\n" + JSON.stringify({ ...intent, exclude, contract });
  }
  const first = parseTaskVersion(doc(["src/private"]));
  const next = parseTaskVersion(doc(["src/other"]), first);
  expect(next.fixed.exclude).toEqual(["src/other", "src/private"]);
  expect(next.fixed.excludedPaths).toHaveLength(2);
  expect(next.fixed.grants).toEqual(first.fixed.grants);
  expect(() => parseTaskVersion(doc(["src/other"]), first, "replace")).toThrow("exclude: -src/private");
});
