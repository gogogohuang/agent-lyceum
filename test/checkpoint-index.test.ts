import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { checkpointIndex } from "../src/checkpoint-index.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const contract = {
  request: "private-goal", allow: ["private-path"], exclude: ["private-exclusion"],
  dependencies: ["private-dependency"], blockers: ["private-blocker"],
  clarifications: ["private-choice"], assumptions: ["private-assumption"], sources: ["private-source"],
  criteria: [{ id: "private-id", expected: "private-result" }, { id: "private-other", expected: "private-result" }],
};

test("Intent references bind each ID to its expectation without disclosing either", () => {
  const task = "# Task\n## Intent JSON\n```json\n" + JSON.stringify(contract, null, 2) + "\n```";
  const index = checkpointIndex({ task, followups: ["private-change"], steps: [{ text: "private-step", done: true }] });
  assert.equal(index.complete, true);
  assert.equal(index.acceptance, "unknown");
  assert.doesNotMatch(JSON.stringify(index), /private-/);
  assert.deepEqual(index.goals, [{ source: "intent", line: 4, field: "request", sha256: hash(contract.request) }]);
  assert.deepEqual(index.criteria, contract.criteria.map(({ id, expected }, i) => ({
    source: "intent", line: 4, field: "criteria", index: i, sha256: hash(JSON.stringify([id, expected])),
  })));
  assert.deepEqual(index.constraints.map((r) => r.sha256), [...contract.allow, ...contract.exclude].map(hash));
  assert.deepEqual(index.decisions.map((r) => r.sha256), [...contract.clarifications, ...contract.assumptions].map(hash));
  assert.equal(index.sources[0]?.sha256, hash(contract.sources[0]!));
  for (const field of ["dependencies", "blockers"] as const) {
    assert.deepEqual(index[field], [{
      source: "intent", line: 4, field, index: 0, sha256: hash(contract[field][0]!),
    }]);
  }
  const raw = checkpointIndex({ task: JSON.stringify(contract), followups: [], steps: [] });
  assert.equal(raw.complete, true);
  assert.deepEqual(raw.criteria.map((r) => r.sha256), index.criteria.map((r) => r.sha256));
});

test("Intent requires a nonblank ID and expectation for each criterion", () => {
  const valid = { id: " id ", expected: " result " };
  for (const invalid of ["plain text", null, { id: "id" }, { ...valid, id: " " }, { ...valid, expected: "\t" }]) {
    const task = JSON.stringify({ ...contract, criteria: [invalid, valid] });
    const index = checkpointIndex({ task, followups: [], steps: [] });
    assert.equal(index.complete, false);
    assert.deepEqual(index.criteria, [{
      source: "intent", line: 1, field: "criteria", index: 1, sha256: hash(JSON.stringify([valid.id, valid.expected])),
    }]);
  }
});

test("valid Intent cannot mask blank updates or followups dropped to fit the index", () => {
  const task = JSON.stringify(contract);
  assert.equal(checkpointIndex({ task, followups: [" "], steps: [] }).complete, false);
  assert.equal(checkpointIndex({ task, followups: [], steps: [{ text: " ", done: true }] }).complete, false);
  const followups = Array.from({ length: 80 }, (_, i) => String(i));
  const index = checkpointIndex({ task, followups, steps: [] });
  assert.ok(index.followups.length < followups.length);
  assert.equal(index.complete, false);
});

test("Markdown references preserve exact lines, duplicate positions and checklist state", () => {
  const lines = ["## Goal", "目標甲", "## Scope", "- src", "## Acceptance criteria", "  - 測試  ", "",
    "  - 測試  ", "## Decisions", "- choice", "```", "## Acceptance criteria", "- example", "```"];
  const followups = ["追加\n甲", "追加\n甲"];
  const steps = [{ text: "same", done: false }, { text: "same", done: true }];
  const index = checkpointIndex({ task: lines.join("\r\n"), followups, steps });
  const lineRef = (line: number) => ({ source: "task", line, sha256: hash(lines[line - 1]!) });
  assert.deepEqual(index.goals, [lineRef(2)]);
  assert.deepEqual(index.constraints, [lineRef(4)]);
  assert.deepEqual(index.criteria, [lineRef(6), lineRef(8)]);
  assert.deepEqual(index.decisions, [lineRef(10)]);
  assert.deepEqual(index.followups, followups.map((text, i) => ({ source: "followups", index: i, sha256: hash(text) })));
  assert.deepEqual(index.progress, [{ source: "steps", index: 1, sha256: hash("same") }]);
  assert.deepEqual(index.pending, [{ source: "steps", index: 0, sha256: hash("same") }]);
  assert.equal(index.omitted, 0);
  assert.equal(index.acceptance, "unknown");
});

test("nested Markdown inherits the nearest section and stops at unrelated siblings", () => {
  const lines = [
    "## Scope", "### Backend", "Only edit src/api.",
    "### Sources", "#### Docs", "API guide", "### Frontend", "Leave UI alone.",
    "## Notes", "Ignore this.", "### Details", "Ignore this too.",
  ];
  const index = checkpointIndex({ task: lines.join("\n"), followups: [], steps: [] });
  const lineRef = (line: number) => ({ source: "task", line, sha256: hash(lines[line - 1]!) });
  assert.deepEqual(index.constraints, [lineRef(3), lineRef(8)]);
  assert.deepEqual(index.sources, [lineRef(6)]);
  assert.deepEqual(index.goals, []);
});

test("recognized Markdown siblings route nested content to their own groups", () => {
  const task = [
    "goal", "## Constraints", "### Backend", "No uploads",
    "## AC", "### Checks", "Pass", "## Assumptions", "### Environment", "Offline",
    "## Sources", "### Local", "README", "## Notes", "Ignore",
  ].join("\n");
  const index = checkpointIndex({ task, followups: [], steps: [] });
  assert.deepEqual(index.constraints.map((r) => r.sha256), [hash("No uploads")]);
  assert.deepEqual(index.criteria.map((r) => r.sha256), [hash("Pass")]);
  assert.deepEqual(index.decisions.map((r) => r.sha256), [hash("Offline")]);
  assert.deepEqual(index.sources.map((r) => r.sha256), [hash("README")]);
  assert.equal(index.complete, true);
});

test("Markdown indexes constraints, dependencies and blockers in English and Chinese", () => {
  const lines = ["## Allow", "private-a", "## Exclude", "private-b", "## 允許：", "private-c", "## 排除", "private-d",
    "## Dependencies", " private-e ", "## 依賴", "private-f", "## Blockers", "private-g", "## 阻塞", "private-h",
    "## 驗收", "private-check", "## 范围", "private-i"];
  const task = lines.join("\n");
  const index = checkpointIndex({ task, followups: [], steps: [] });
  const lineRef = (line: number) => ({ source: "task", line, sha256: hash(lines[line - 1]!) });
  assert.deepEqual(index.constraints, [2, 4, 6, 8, 20].map(lineRef));
  assert.deepEqual(index.dependencies, [10, 12].map(lineRef));
  assert.deepEqual(index.blockers, [14, 16].map(lineRef));
  assert.doesNotMatch(JSON.stringify(index), /private-/);
  assert.equal(index.complete, false);
  assert.equal(checkpointIndex({ task: "goal\n" + task, followups: [], steps: [] }).complete, true);
});

test("invalid Intent leaves coverage incomplete while retaining Markdown fallback", () => {
  const task = "goal\n## Intent\n```json\n{private-invalid\n```\n## Acceptance criteria\n- fallback";
  const index = checkpointIndex({ task, followups: [], steps: [] });
  assert.equal(index.complete, false);
  assert.equal(index.criteria[0]?.sha256, hash("- fallback"));
  assert.doesNotMatch(JSON.stringify(index), /private-invalid/);
});

test("oversized input has deterministic bounded coverage and accounts for every omitted reference", () => {
  const items = Array.from({ length: 1000 }, (_, i) => "機密" + i);
  const input = {
    task: ["## Goal", "機密", "## Acceptance criteria", ...items, "## Dependencies", ...items, "## Blockers", ...items].join("\n"),
    followups: items,
    steps: items.map((text, i) => ({ text, done: i % 2 === 0 })),
  };
  const index = checkpointIndex(input);
  assert.deepEqual(checkpointIndex(input), index);
  assert.ok(Buffer.byteLength(JSON.stringify(index)) <= 8192);
  assert.doesNotMatch(JSON.stringify(index), /機密/);
  assert.equal(index.complete, false);
  const lists = [index.goals, index.criteria, index.dependencies, index.blockers, index.followups, index.progress, index.pending];
  assert.ok(lists.every((list) => list.length > 0));
  assert.equal(lists.reduce((n, list) => n + list.length, index.omitted), 5001);
});

test("duplicate Intent criterion IDs cannot certify a complete checkpoint", () => {
  const task = JSON.stringify({ ...contract, criteria: [contract.criteria[0], contract.criteria[0]] });
  assert.equal(checkpointIndex({ task, followups: [], steps: [] }).complete, false);
});
