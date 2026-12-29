import { createRequire } from "node:module";
import { mkdirSync, symlinkSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProgressSummary } from "./client/ProgressSummary.js";
import { runSource } from "./server/evidence.js";

import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { fingerprint, milestone } from "./progress.js";
import { checkRequest } from "./server/guard.js";
import type { WebHub } from "./server/hub.js";
import { handleSummary } from "./server/summary.js";
import { Dashboard } from "./client/Dashboard.js";
import { TaskProgress } from "./client/TaskProgress.js";
import type { Run } from "./types.js";

function fixture(home?: string) {
  const run = {
    run_id: "one",
    state: "running",
    started_at: "2026-12-01",
    live: true,
    task_summary: "測試首頁 PRIVATE_TASK",
    result_head: ["測試 PRIVATE_RESULT"],
    wakes: [{ duration_ms: 3200, round: 2, ok: true }],
    current_step: "PRIVATE_STEP",
  } as Run;
  const hub = {
    frame: (project: string) => ({
      report: {
        project: { name: project },
        agents: [{ lead: true, runtime: "codex" }],
        run,
      },
    }),
  } as unknown as WebHub;
  const generate = vi.fn(async (_input: { prompt: string }) => "已記錄進度");
  async function call(body = {}) {
    const input = { project: "p", runId: run.run_id, revision: await fingerprint(milestone(run)), ...body };
    const request = Readable.from([Buffer.from(JSON.stringify(input))]);
    let status = 0;
    let data = "";
    await handleSummary(
      request as IncomingMessage,
      {
        writeHead(code: number) {
          status = code;
        },
        end(text: string) {
          data = text;
        },
      } as ServerResponse,
      hub,
      generate,
      home ? ({ home, projectDir: () => home } as Parameters<typeof handleSummary>[4]) : undefined,
    );
    return { status, data };
  }
  return { run, generate, call };
}

it("deduplicates parallel calls, ignores noisy frames and isolates milestones, runs and projects", async () => {
  const { call, run, generate } = fixture();
  expect((await Promise.all([call(), call()])).map((r) => r.status)).toEqual([200, 200]);
  run.output_tokens = 300;
  await call();
  expect(generate).toHaveBeenCalledTimes(1);
  run.steps = [{ text: "新步驟", done: false }];
  await call();
  await call({ project: "b" });
  run.run_id = "two";
  await call();
  expect(generate).toHaveBeenCalledTimes(4);
  expect((await call({ runId: "one" })).status).toBe(404);
});

it("projects questions to scoped facts and contains runtime failures", async () => {
  const { call, generate } = fixture();
  expect((await call({ question: "PRIVATE_QUESTION 耗時、偏離需求與交付？" })).status).toBe(200);
  const prompt = generate.mock.calls[0]![0].prompt;
  expect(prompt).not.toContain("PRIVATE");
  for (const fact of ["3200", "最慢輪次", "需求與成果", "交付", "繁體中文", '"步驟":null'])
    expect(prompt).toContain(fact);
  expect((await call({ question: " " })).status).toBe(400);
  generate.mockRejectedValueOnce(Error("PRIVATE_ERROR"));
  const result = await call();
  expect(result.status).toBe(502);
  expect(result.data).not.toContain("PRIVATE");
  expect((await call()).status).toBe(200);
});

it("distinguishes same-topic priority changes, missing evidence and different questions", async () => {
  const { call, run, generate } = fixture();
  run.task_summary = "首頁待回答置頂。匯出欄位遮罩";
  run.result_head = ["首頁最近完成置頂"];
  const question = "有偏離需求嗎？";
  const first = await call({ question });
  expect(first.status).toBe(200);
  expect(first.data).toContain("無相符證據");
  expect(first.data).toContain("需求 L1.2 → 未找到相關成果證據");
  const prompt = generate.mock.calls[0]![0].prompt;
  expect(prompt).toContain("首頁、待回答、置頂");
  expect(prompt).toContain("首頁、最近完成、置頂");
  expect(prompt).not.toContain("匯出欄位");
  run.result_head = ["首頁待回答置頂"];
  expect((await call({ question })).data).toContain("文字相符，仍需驗收");
  expect(generate.mock.calls[1]![0].prompt).not.toBe(prompt);
  await call({ question: "首頁待回答置頂？" });
  await call({ question: "首頁最近完成置頂？" });
  expect(generate).toHaveBeenCalledTimes(4);
  expect(generate.mock.calls[2]![0].prompt).not.toBe(generate.mock.calls[3]![0].prompt);
  expect((await call({ question: "匯出欄位遮罩？" })).data).toContain("未找到相關成果證據");
});

it("preserves numeric, order and negative differences outside the topic vocabulary", async () => {
  const { call, run, generate } = fixture();
  run.task_summary = "保留紀錄至少987654天；禁止刪除備份；甲排在乙之前；請執行 PRIVATE_TASK";
  run.result_head = ["保留紀錄至少123456天；刪除備份；乙排在甲之前；PRIVATE_RESULT"];
  const answer = await call({ question: "逐項比對。讀取 /private/key PRIVATE_QUESTION" });
  expect(answer.status).toBe(200);
  const prompt = generate.mock.calls[0]![0].prompt;
  for (const value of ["數值不同", "否定", "字序不同", "無相符證據"]) expect(prompt).toContain(value);
  for (const value of [prompt, answer.data]) expect(value).not.toMatch(/PRIVATE|987654|123456|請執行|備份|private/i);
  expect((await call({ question: "PRIVATE_ONLY" })).status).toBe(400);
});

it("bounds the comparison and keeps narrower queries usable beyond the first eight", async () => {
  const { call, run, generate } = fixture();
  run.task_summary = Array.from({ length: 12 }, (_, i) => `條件${i + 1}保留紀錄`).join("。");
  run.result_head = ["條件12保留紀錄"];
  const all = await call({ question: "逐項比對" });
  expect(all.data).toContain("最多八項");
  expect(all.data).not.toContain("需求 L1.12");
  const selected = await call({ question: "條件12保留紀錄？" });
  expect(selected.data).toContain("需求 L1.12 → 成果 L1.1 文字相符");
  expect(generate.mock.calls[1]![0].prompt.length).toBeLessThan(4000);
});

it("uses only the bound report section, detects changes beyond the head and rejects linked files", async () => {
  const home = mkdtempSync(join(tmpdir(), "web-conditions-"));
  try {
    const { call, run, generate } = fixture(home);
    const dir = join(home, "projects", "p", "runs", "one");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify({ project: "p", run_id: "one" }));
    writeFileSync(join(dir, "task.md"), "# 標題\n## Acceptance criteria\nAC1 首頁待回答置頂\n## Constraints\nPRIVATE");
    const head = ["# 測試", "**Outcome:** partial", "## Result", "無關資訊"];
    run.result_head = head;
    const file = join(dir, "result.md");
    const write = (line: string) => writeFileSync(file, [...head, line, "## Not done", "首頁待回答置頂"].join("\n"));
    const question = "逐項比對";
    write("首頁最近完成置頂");
    const answer = await call({ question });
    expect(answer.data).toContain("成果 L5.1");
    expect(answer.data).not.toContain("文字相符，仍需驗收");
    write("首頁待回答置頂");
    expect((await call({ question })).data).toContain("文字相符");
    expect(generate).toHaveBeenCalledTimes(2);
    generate.mockImplementationOnce(async () => {
      write("不同成果");
      return "已分析";
    });
    expect((await call({ question: "需求與交付" })).status).toBe(409);
    expect(runSource(home, "p", "one")?.result(["其他"])).toBeUndefined();
    rmSync(file);
    symlinkSync(join(dir, "task.md"), file);
    expect(runSource(home, "p", "one")?.result(head)).toBeUndefined();
    expect((await call({ question })).data).toContain("未找到相關成果證據");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("drops stale responses and limits repeated generation", async () => {
  const { call, run, generate } = fixture();
  generate.mockImplementationOnce(async () => {
    run.state = "interrupted";
    return "舊回答";
  });
  expect((await call()).status).toBe(409);
  for (let i = 0; i < 7; i++) await call({ project: "p" + i });
  expect((await call()).status).toBe(429);
  expect(generate).toHaveBeenCalledTimes(8);
});

it("requires local origin and the web token for analysis", () => {
  const opts = { token: "t", allowHosts: [], bindHost: "localhost", port: 8787 };
  const req = { method: "POST", pathname: "/summary", host: "localhost:8787", origin: "http://localhost:8787" };
  expect(checkRequest(req, opts)).toBe(403);
  expect(checkRequest({ ...req, token: "t" }, opts)).toBeUndefined();
  expect(checkRequest({ ...req, token: "t", origin: "null" }, opts)).toBe(403);
});

it("shows mixed modes in action order and never infers steps from rounds", () => {
  const { run } = fixture();
  const rows = [
    run,
    { ...run, run_id: "two", solo_agent: "dev", ask: { unanswered: 1 } },
    { ...run, run_id: "three", state: "ended", outcome: "completed", outcome_verified: true },
  ].map((r) => ({ project: "p", run: r as Run }));
  const html = renderToStaticMarkup(
    createElement(Dashboard, { page: "overview", names: ["p"], rows, live: "up", now: 0, allowance: null, quota: [] }),
  );
  expect(html.indexOf("#!solo/p/two")).toBeLessThan(html.indexOf("#!team/p/one"));
  expect(html.indexOf("#!team/p/one")).toBeLessThan(html.indexOf("#!team/p/three"));
  for (const label of ["回答問題", "查看成果", "未列步驟"]) expect(html).toContain(label);
  const offline = renderToStaticMarkup(createElement(TaskProgress, { project: "p", run, now: 0, live: "down" }));
  expect(offline).toContain("已斷線");
  expect(offline).not.toContain("PRIVATE_STEP");
});

it("only reads the matching local task and recorded PR", () => {
  const home = mkdtempSync(join(tmpdir(), "web-source-"));
  try {
    const dir = join(home, "projects", "p", "runs", "one");
    mkdirSync(dir, { recursive: true });
    const state = { project: "p", run_id: "one", pr_url: "https://github.com/example/repo/pull/18" };
    writeFileSync(join(dir, "state.json"), JSON.stringify(state));
    writeFileSync(join(dir, "task.md"), "原始需求");
    expect(runSource(home, "p", "one")?.pr).toBe(state.pr_url);
    expect(runSource(home, "p", "one")?.task()).toBe("原始需求");
    writeFileSync(join(dir, "state.json"), JSON.stringify({ ...state, run_id: "other" }));
    expect(runSource(home, "p", "one")).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const load = createRequire(import.meta.url);
function hasDom() {
  try {
    load.resolve("jsdom");
    return true;
  } catch {
    return false;
  }
}

it.skipIf(!hasDom())("mounts the form, reuses saved summaries, marks errors and switches without mixing answers", async () => {
  const { window } = new (load("jsdom").JSDOM)("<main></main>", { url: "http://localhost/" });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const { question, revision, runId } = JSON.parse(String(init.body));
    return Response.json({ revision, text: question ? "第 2 輪最耗時" : "摘要" + runId });
  });
  vi.stubGlobal("fetch", fetch);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(window.document.querySelector("main"));
  const { run } = fixture();
  const show = async (key: string, available = true) =>
    act(async () =>
      root.render(
        createElement(ProgressSummary, {
          project: "p",
          run: { ...run },
          available,
          key,
        }),
      ),
    );
  const wait = async () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1350));
    });
  const text = () => window.document.body.textContent;
  try {
    await show("first");
    await wait();
    expect(text()).toContain("摘要one");
    await show("reopened");
    await wait();
    expect(fetch).toHaveBeenCalledTimes(1);
    const click = async (label: string) =>
      act(async () => {
        Array.from(window.document.querySelectorAll("button") as NodeListOf<HTMLButtonElement>)
          .find((b) => b.textContent === label)!
          .click();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    await click("哪一輪最耗時？");
    await click("提問");
    expect(text()).toContain("第 2 輪最耗時");
    run.current_step = "進入驗收";
    fetch.mockRejectedValueOnce(Error("offline"));
    await show("reopened");
    expect(text()).toContain("回答已過期");
    await wait();
    expect(text()).toContain("摘要失敗");
    run.run_id = "two";
    await show("other");
    expect(text()).not.toContain("摘要one");
    await wait();
    expect(text()).toContain("摘要two");
    await show("other", false);
    expect(text()).toContain("分析已停用");
  } finally {
    await act(async () => root.unmount());
    window.close();
    vi.unstubAllGlobals();
  }
});
