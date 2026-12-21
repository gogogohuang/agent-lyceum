import { expect, it, vi } from "vitest";
import type { Run } from "../web/src/types.js";
import type { EvidenceState } from "../web/src/client/evidence-controller.js";
import { evidenceView } from "../web/src/client/evidence-view.js";
import { runOverview } from "../web/src/client/run-overview.js";
import { runLabel } from "../web/src/client/view.js";

const run = {
  run_id: "r", solo_agent: "a", state: "ended", outcome_verified: true,
  outcome: "completed", end_reason: "done", review: "pass",
} as Run;
const legacy = { project: "p", run: "r", version: 1, kind: "legacy" } as const;
const matrix = {
  ...legacy, kind: "matrix", taskOutcome: "completed", freshness: "current", delivery: { eligible: true },
  review: { approved: true }, canResume: false,
} as EvidenceState["current"];
const current: EvidenceState = {
  project: "p", run: "r", current: matrix, history: matrix, loading: false, error: null,
};

it("keeps confirmed legacy and current delivery, including followup", () => {
  for (const state of [current, { ...current, current: legacy }]) {
    const view = evidenceView(run, "p", state);
    expect(runOverview(view.summary, "up")[2].text).toBe("無後續");
    expect(view.historical).toBe(false);
    expect(view.allowResume).toBe(true);
  }
});

it("withdraws approval and actions without a status change", () => {
  const stale = { ...current, current: null };
  const blocked = { ...legacy, kind: "blocked", blockers: ["missing"], canResume: false, canReverify: true } as const;
  const denied = { ...matrix, delivery: { eligible: false }, taskOutcome: "partial", review: { approved: false } } as EvidenceState["current"];
  for (const state of [null, { ...current, current: denied }, { ...current, current: { ...blocked, blockers: ["missing"] } }, stale, { ...stale, error: 403 as const },
    { ...current, loading: true }, { ...current, project: "other" }, { ...current, run: "other" }]) {
    const view = evidenceView(run, "p", state);
    expect(runOverview(view.summary, "up")[2].text).toBe("未知");
    expect(runLabel(view.summary)).not.toContain("審查通過");
    expect(view.historical).toBe(true);
    expect(view.allowResume).toBe(false);
    expect(view.allowAnswer).toBe(state?.current === denied);
  }
});

import { createElement } from "../web/node_modules/react/index.js";
import { renderToStaticMarkup } from "../web/node_modules/react-dom/server.node.js";
import { SoloView } from "../web/src/client/SoloView.js";
import { RunActions } from "../web/src/client/RunActions.js";

it("renders historical pass and gates resume, retaining answers on valid data", () => {
  const waiting = { ...run, state: "waiting", ask: { unanswered: 1, total: 1, path: "ask" } } as Run;
  for (const state of [current, { ...current, current: legacy }, null]) {
    const evidence = evidenceView(waiting, "p", state);
    const actions = renderToStaticMarkup(createElement(RunActions, {
      run: waiting, project: "p", roster: ["a"], mode: "solo", evidence,
    }));
    expect(actions).toMatch(/disabled="">續跑／追問/);
    expect(actions).toContain("回答問題（1）");
    expect(actions.includes('disabled="">回答問題')).toBe(!state);
  }
  const view = evidenceView(run, "p", null);
  const html = renderToStaticMarkup(createElement(SoloView, {
    run: { ...view.summary, wakes: [] }, now: 0, historical: view.historical,
  }));
  expect(html).toContain("通過（歷史紀錄）");
  expect(html).not.toContain("審查通過");
});
vi.mock("../web/src/client/ReportsDialog.js", () => ({ ReportsDialog: () => null }));
