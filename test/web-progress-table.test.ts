import { createElement } from "../web/node_modules/react/index.js";
import { renderToStaticMarkup } from "../web/node_modules/react-dom/server.node.js";
import { expect, it } from "vitest";
import { SessionHistory } from "../web/src/client/SessionHistory";
import { Acceptance } from "../web/src/client/TaskProgress";
import type { Run } from "../web/src/types";
import type { EvidenceState } from "../web/src/client/evidence-controller";

const run = {
  run_id: "r", solo_agent: "dev", verification: "Typecheck、Lint 已通過",
  steps: [{ text: "修前失敗重現", done: true }],
  delivery: {
    reason: "verification_failed", detail: "驗證失敗",
    details: { gateReason: "no-entry", files: 20 },
    evidence: { verification: "failed", review: "missing", gate: "rejected", head: "6921578e".repeat(5) },
  },
} as Run;

function table(current: EvidenceState["current"], live = "up") {
  const state = { project: "p", run: "r", loading: false, error: null, current, history: null };
  return renderToStaticMarkup(createElement(Acceptance, { run, project: "p", live, state }));
}

it("distinguishes agent reports from delivery facts and shows the actual gate rejection", () => {
  const html = table({ kind: "legacy", version: 1, project: "p", run: "r" });
  for (const fact of ["項目", "狀態", "最新證據", "6921578e，20 個檔案", "修前失敗重現", "Agent 回報", "驗證失敗", "無審查紀錄", "no-entry"]) {
    expect(html).toContain(fact);
  }
  expect(html).not.toContain("✅ 通過");
});

it("lists individual measurements only for current evidence", () => {
  const matrix = {
    kind: "matrix", freshness: "current", sourceSha: "b".repeat(40), mandatory: "FAIL",
    rows: [{ label: "聚焦測試", status: "PASS", actual: "73/73" },
      { label: "完整回歸", status: "FAIL", actual: "6537 通過、180 失敗、15 跳過" }],
    review: { required: true, completed: false }, delivery: { eligible: false }, blockers: ["回歸失敗"],
  } as unknown as Extract<EvidenceState["current"], { kind: "matrix" }>;
  const html = table(matrix);
  expect(html).toMatch(/聚焦測試.*✅ 通過.*73\/73.*完整回歸.*❌ 未通過.*180 失敗.*待審查/);
  expect(html).not.toContain("20 個檔案");
  for (const stale of [table({ ...matrix, freshness: "stale" }), table(matrix, "down"), table(null)]) {
    expect(stale).not.toMatch(/73\/73|no-entry|✅ 通過/);
  }
});

it("shows newest session decisions first and folds older attempts and technical details", () => {
  const timeline = [1,2,3,4].map(round => ({
    round, agent: "dev", runtime: "codex", attempt: String(round), completed: round !== 4,
    decision: round === 4 ? "handoff" : "resume", reason: round === 4 ? "context-limit" : "continuous",
    recovery: round === 4 ? "invalid" : "unknown",
  }));
  const history = { timeline, incomplete: true, measured: 0, attempts: 4 };
  const html = renderToStaticMarkup(createElement(SessionHistory, { history }));
  expect(html).toMatch(/部分紀錄不完整.*第 4 輪.*接近視窗上限.*嘗試失敗.*交接資料無效.*第 2 輪.*查看較早的 1 次.*第 1 輪/);
  expect(html).toContain("本次用量");
  expect(html).not.toMatch(/<table|<details open/);
});
