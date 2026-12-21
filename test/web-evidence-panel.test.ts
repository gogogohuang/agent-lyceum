import { createElement } from "../web/node_modules/react/index.js";
import { renderToStaticMarkup } from "../web/node_modules/react-dom/server.node.js";
import { EvidencePanel, Snapshot } from "../web/src/client/EvidencePanel.js";
import { parseEvidence } from "../web/src/client/evidence.js";
import type { EvidenceState } from "../web/src/client/evidence-controller.js";
import { expect, it } from "vitest";
import { bindEvidence, evaluate, parsePolicy } from "../src/solo-evidence.js";

// Exercise the production evaluator before parsing the wire envelope.
const raw = {
  version: 1,
  kind: "implementation",
  scope: ["src"],
  checks: ["unit"],
  risks: ["api"],
  fixtures: ["db"],
};
const policy = parsePolicy(raw, "feature", ["unit", "lint"]);
const hash = "a".repeat(64);
const inputs = {
  run: "run",
  epoch: 1,
  nonce: "nonce",
  delivery: "one",
  repo: "repo",
  baseSha: "b".repeat(40),
  sourceSha: "a".repeat(40),
  tree: "c".repeat(40),
  task: "task",
  followups: ["more"],
  criteria: [{ id: "AC1", label: "works" }],
  dependenciesDigest: hash,
  node: "22",
  platform: "darwin",
  arch: "arm64",
  environmentDigest: hash,
  fixturesDigest: hash,
  commands: [
    { id: "unit", digest: hash },
    { id: "lint", digest: hash },
  ],
  verifyIndex: 1,
  verifyDigest: hash,
  reportDigest: hash,
};
const binding = bindEvidence(policy, inputs);
const rows = ["AC1", "unit", "lint"].map((id, i) => ({
  id,
  nonce: "nonce",
  ...(i ? { method: "command" as const, checkId: id } : { method: "observation" as const }),
  status: "PASS" as const,
  expected: "ok",
  actual: "ok",
  ref: id,
}));
function fixture(exempt = false, missing = false, stale = false) {
  const p = exempt ? parsePolicy({ ...raw, kind: "investigation" }, "investigate", ["unit", "lint"]) : policy;
  const b = exempt ? bindEvidence(p, inputs) : binding;
  const data = missing ? [{ ...rows[0], status: "BLOCKED", actual: "<script>" }] : rows;
  const result = evaluate(p, b, data, {
    bindingId: stale ? "0".repeat(64) : b.bindingId, rows: data, taskOutcome: "completed", verdict: null,
    delivery: { repo: "repo", ref: "main", sha: inputs.sourceSha, observed: true },
  });
  const view = parseEvidence({
    ...result, version: 1, project: "p", run: "run", kind: "matrix", snapshotId: hash,
    freshness: stale ? "stale" : "current", canResume: false, canReverify: true,
    epoch: 1, bindingId: b.bindingId, sourceSha: inputs.sourceSha, scope: raw.scope,
    requirementsDigest: hash, dependenciesDigest: hash, environmentDigest: hash, fixturesDigest: hash,
    timeline: [
      { seq: 1, stage: "驗收", status: result.mandatory, rowIds: ["AC1"] },
      { seq: 2, stage: "交接", status: "NOT RUN", reason: "等待交接", rowIds: [] },
    ],
  }, "p", "run");
  if (view.kind !== "matrix") throw Error();
  return view;
}

function render(current: EvidenceState["current"], patch: Partial<EvidenceState> = {}) {
  const state = { project: "p", run: "run", current, history: current, loading: false, error: null, ...patch };
  return renderToStaticMarkup(createElement(EvidencePanel, { state, refresh() {} }));
}

it("separates mandatory checks, task, review and delivery", () => {
  const pending = render(fixture());
  for (const label of ["任務結果", "必要檢查", "待審查", "未達交付條件", "main", hash, "重新驗證證據（不重跑測試）"]) {
    expect(pending).toContain(label);
  }
  const exempt = render(fixture(true));
  expect(exempt).toContain("免審");
  expect(exempt).toContain("符合交付條件");
  expect(exempt).not.toContain("已核准");
});

it("renders blockers and escaped complete and missing details", () => {
  const html = render(fixture(false, true));
  for (const text of ["阻塞", "BLOCKED", "&lt;script&gt;", "Missing or mismatched evidence", "<details"]) {
    expect(html).toContain(text);
  }
});

it("filters all, linked and empty events", () => {
  const view = fixture();
  const detail = (seq: number | null) => renderToStaticMarkup(createElement(Snapshot, { view, seq, select() {} }));
  expect(detail(null)).toContain("lint");
  expect(detail(1)).toContain("works");
  expect(detail(1)).not.toContain("lint");
  expect(detail(2)).not.toContain("works");
  expect(detail(2)).toContain("等待交接");
  expect(detail(2)).toContain("無關聯項目");
});

it("withholds current conclusions during refresh, failure and stale history", () => {
  const history = fixture(true);
  const failed = render(null, { history, error: 500 });
  const denied = render(null, { history, error: 403 });
  for (const html of [failed, denied, render(null, { history, loading: true }), render(null, { history: fixture(true, false, true) })]) {
    expect(html).toContain("歷史");
    expect(html).not.toContain("符合交付條件");
  }
  expect(failed).toContain("重試");
  expect(denied).toContain("重新載入");
  expect(denied).not.toContain("重試");
  expect(render(parseEvidence({ version: 1, kind: "legacy", project: "p", run: "run" }, "p", "run"))).toBe("");
});

it("shows blocked reasons without offering a prohibited reverify", () => {
  const blocked = parseEvidence({
    version: 1, project: "p", run: "run", kind: "blocked", blockers: ["缺少快照"],
    canResume: false, canReverify: false,
  }, "p", "run");
  const html = render(blocked);
  expect(html).toContain("缺少快照");
  expect(html).not.toContain("<button");
  expect(html).not.toContain("符合交付條件");
});
