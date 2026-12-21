import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "../web/node_modules/react/index.js";
import type { WatchFrame } from "../web/src/types.js";
import { modeFrame } from "../web/src/client/modes.js";

// Optional DOM harness. Set NODE_PATH to an existing node_modules containing jsdom.
const load = createRequire(import.meta.url);
function hasDom() {
  try {
    load.resolve("jsdom");
    return true;
  } catch {
    return false;
  }
}
vi.mock("../web/src/client/ProgressSummary.js", () => ({ ProgressSummary: () => null }));

const legacy = { version: 1, project: "p", run: "r", kind: "legacy" };
const blocked = {
  ...legacy, kind: "blocked", blockers: ["missing"], canResume: false, canReverify: true,
};
const digest = "a".repeat(64);
const sourceSha = "b".repeat(40);
const row = {
  id: "A", label: "Report rendered", kind: "ac", required: true, bindingId: digest,
  method: "observation", expected: "ok", actual: "ok", status: "PASS", ref: "report:1",
};
const event = { seq: 1, stage: "verify", status: "PASS", rowIds: ["A"] };
const matrix = {
  ...blocked, kind: "matrix", blockers: [], freshness: "current", snapshotId: digest,
  epoch: 1, bindingId: digest, sourceSha, scope: ["src"], requirementsDigest: digest,
  dependenciesDigest: digest, environmentDigest: digest, fixturesDigest: digest,
  taskOutcome: "completed", mandatory: "PASS",
  review: { required: true, completed: true, verdict: "pass", approved: true },
  delivery: { repo: "p", ref: "refs/heads/main", sha: sourceSha, observed: true, eligible: true },
  timeline: [event, { ...event, seq: 2, stage: "review", reason: "Reviewed report", rowIds: [] }],
  rows: [row, { ...row, id: "B", label: "Smoke test", ref: "log:2", kind: "check", method: "command", checkId: "B" }],
};
const stale = {
  ...matrix, freshness: "stale", mandatory: "BLOCKED", blockers: ["changed"],
  review: { ...matrix.review, approved: false }, delivery: { ...matrix.delivery, eligible: false },
};
const next = { ...matrix, snapshotId: "c".repeat(64), epoch: 2 };

describe.skipIf(!hasDom())("selected Solo matrix (requires jsdom)", () => {
  let root: import("../web/node_modules/react-dom/client.js").Root;
  let closeWindow: () => void;
  const requests: string[] = [];
  const reads: ((response: Response) => void)[] = [];

  beforeEach(async () => {
    const { window } = new (load("jsdom").JSDOM)("<main></main>", { pretendToBeVisual: true });
    closeWindow = () => window.close();
    for (const key of ["window", "document", "Node", "Element", "HTMLElement", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
      vi.stubGlobal(key, window[key]);
    }
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    requests.length = reads.length = 0;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      requests.push(`${init?.method} ${path}`);
      return new Promise<Response>(resolve => reads.push(resolve));
    });
    const { createRoot } = await import("../web/node_modules/react-dom/client.js");
    root = createRoot(document.querySelector("main")!);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await show("p", "r");
    await reply(matrix);
  });

  async function show(name: string, runId: string) {
    const { ProjectView } = await import("../web/src/client/ProjectView.js");
    const r = { agents: [], run: {
      run_id: runId, solo_agent: "dev", state: "ended", rounds: 1, wakes: [], active: {},
      output_tokens: 0, started_at: "2026-01-01T00:00:00Z", outcome: "completed",
      end_reason: "done", outcome_verified: true, review: "pass",
    } };
    const frame = modeFrame({ runs: { [runId]: r } } as unknown as WatchFrame, "solo");
    await act(async () => root.render(createElement(ProjectView, {
      mode: "solo", name, frame, runId, live: "up", now: 0, onRun: vi.fn(),
    })));
  }

  it("mounts real accepted output and rechecks a changed task", async ({ onTestFinished }) => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { historicalInvestigation } = await import("./fixtures/solo-evidence/historical.js");
    const { readEvidence } = await import("../web/src/server/evidence.js");
    const { dir, cleanup } = await historicalInvestigation();
    onTestFinished(cleanup);
    const read = async () => (await readEvidence(path.resolve(dir, "../../../.."), "demo", "historical")).body;
    await show("demo", "historical");
    await reply(await read());
    expect(rows()[0]).toContain("AC-01");
    await click("1 · evidence");
    expect(rows()).toEqual([]);
    await click("2 · cause-report");
    await act(async () => panel().querySelector<HTMLElement>("tbody summary")!.click());
    expect(panel().querySelector("details[open]")?.textContent).toContain("obs.AC-01");
    expect(button("續跑／追問").matches(":disabled")).toBe(false);
    const task = path.join(dir, "task.md");
    const mode = fs.statSync(task).mode & 0o7777;
    fs.chmodSync(task, mode | 0o200);
    try {
      fs.appendFileSync(task, "changed");
    } finally {
      fs.chmodSync(task, mode);
    }
    await refresh();
    await reply(await read());
    expect(panel().textContent).toContain("BLOCKED");
    expect(button("續跑／追問").matches(":disabled")).toBe(true);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    closeWindow();
    vi.unstubAllGlobals();
  });
  function button(label: string) {
    const found = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.startsWith(label));
    if (!found) throw new Error("Missing button " + label);
    return found;
  }

  async function click(label: string) {
    await act(async () => button(label).click());
  }

  async function reply(body: unknown, status = 200) {
    expect(reads).toHaveLength(1);
    await act(async () => reads.shift()!(Response.json(body, { status })));
  }

  const panel = () => document.querySelector<HTMLElement>('section[aria-label="驗收證據"]')!;
  const rows = () => Array.from(panel().querySelectorAll("tbody summary"), el => el.textContent);
  const refresh = () => click("重新驗證證據");

  function checkSummary(current: boolean) {
    const text = document.body.textContent!;
    expect(text.includes("無後續")).toBe(current);
    expect(text.includes("通過（歷史紀錄）")).toBe(!current);
    expect(panel().textContent!.includes("已核准")).toBe(current);
    expect(panel().textContent!.includes("符合交付條件")).toBe(current);
    expect(button("續跑／追問").matches(":disabled")).toBe(!current);
  }

  it("withdraws approval and followup on stale and failed reads until recovery without a new frame", async () => {
    checkSummary(true);
    await refresh();
    checkSummary(false);
    await reply(stale);
    checkSummary(false);
    expect(panel().textContent).toContain("changed");
    expect(panel().textContent).toContain("BLOCKED");
    await refresh();
    await reply(null, 503);
    checkSummary(false);
    expect(panel().textContent).toContain("讀取失敗（503）");
    expect(panel().textContent).toContain("歷史資料");
    await click("續跑／追問");
    expect(document.querySelector("dialog[open]")).toBeNull();
    await click("重試");
    await reply(next);
    checkSummary(true);
    expect(requests).toEqual(Array(4).fill("GET /api/evidence?project=p&run=r"));
  });

  it("filters linked rows, retains expanded detail on refresh and shows empty event detail", async () => {
    expect(rows()).toEqual(["A · Report rendered（必要）", "B · Smoke test（必要）"]);
    await click("1 · verify");
    expect(rows()).toEqual(["A · Report rendered（必要）"]);
    const summary = panel().querySelector<HTMLElement>("tbody summary")!;
    await act(async () => summary.click());
    expect(panel().querySelector("tbody details[open]")?.textContent).toContain("證據位置 report:1");
    await refresh();
    await reply(matrix);
    expect(button("1 · verify").getAttribute("aria-pressed")).toBe("true");
    expect(panel().querySelector("tbody details[open] summary")).toBe(summary);
    await click("2 · review");
    expect(rows()).toEqual([]);
    expect(panel().textContent).toContain("review PASS Reviewed report 無關聯項目");
    await click("全部");
    expect(rows()).toHaveLength(2);
  });

  it("keeps focus for the same snapshot and restores it to the panel only on removal", async () => {
    await click("1 · verify");
    const selected = button("1 · verify");
    selected.focus();
    const poll = () => act(async () => { vi.advanceTimersByTime(10000); });
    await poll();
    await reply(matrix);
    expect(document.activeElement).toBe(selected);
    await poll();
    await reply(next);
    expect(selected.isConnected).toBe(false);
    expect(document.activeElement).toBe(panel());
    expect(button("全部").getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toHaveLength(2);
    const outside = button("查看報告");
    outside.focus();
    await poll();
    await reply({ ...next, snapshotId: "d".repeat(64), epoch: 3 });
    expect(document.activeElement).toBe(outside);
  });
});
