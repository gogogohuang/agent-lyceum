import { realpathSync } from "node:fs";
import { join } from "node:path";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { loadRunState } from "../src/run-store.js";
import { workflowStage } from "../src/solo-workflow.js";
import { FULL_DONE, git, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

import { appendEntry, LedgerEntrySchema } from "../src/review-ledger.js";
import { createHash } from "node:crypto";
import { criteria, digestOf } from "../src/review-evidence.js";
import { countFindings } from "../src/review-findings.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as snapshots from "../src/solo-evidence-finalize.js";
import { handleApi, type ConsoleDeps } from "../web/src/server/api.js";
import type http from "node:http";
import { parseEvidence } from "../web/src/client/evidence.js";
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

function report(run_id: string, unanswered = 0) {
  return { agents: [], run: {
    run_id, solo_agent: "dev", state: "ended", rounds: 1, wakes: [], active: {},
    output_tokens: 0, started_at: "2026-01-01T00:00:00Z",
    ask: { total: 1, unanswered, path: "ask" },
  } };
}

describe.skipIf(!hasDom())("mounted Solo actions (requires jsdom)", () => {
  let root: import("../web/node_modules/react-dom/client.js").Root;
  let closeWindow: () => void;
  const reads: { run: string; signal: AbortSignal; reply: (status?: number) => void }[] = [];
  const posts: string[] = [];
  let job: Response | undefined;

  beforeEach(async () => {
    const { window } = new (load("jsdom").JSDOM)("<main></main>", { pretendToBeVisual: true });
    closeWindow = () => window.close();
    for (const key of ["window", "document", "Node", "Element", "HTMLElement", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
      vi.stubGlobal(key, window[key]);
    }
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // Only supply native dialog lifecycle. DOM click and disabled inheritance stay real.
    Object.assign(window.HTMLDialogElement.prototype, {
      showModal() { this.setAttribute("open", ""); },
      close() { this.removeAttribute("open"); },
    });
    job = undefined;
    reads.length = posts.length = 0;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/evidence?")) {
        const run = new URL(path, "https://local.invalid").searchParams.get("run")!;
        return new Promise<Response>(resolve => reads.push({
          run, signal: init!.signal!,
          reply: (status = 200) => resolve(Response.json({ version: 1, project: "p", run, kind: "legacy" }, { status })),
        }));
      }
      if (path === "/api/jobs/job") return job?.clone() ?? new Response(null, { status: 503 });
      if (init?.method === "POST") posts.push(path);
      if (path.startsWith("/api/ask?")) return Response.json({ questions: [{ id: "q", text: "Choose", asker: "dev", delivered: false }] });
      if (path === "/api/ask/answers") return Response.json({ complete: true, problems: [] });
      if (path === "/api/cmd/resume") return Response.json({ jobId: "job", pid: 1 }, { status: 202 });
      return new Response(null, { status: 404 });
    });
    const { createRoot } = await import("../web/node_modules/react-dom/client.js");
    root = createRoot(document.querySelector("main")!);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    closeWindow();
    vi.unstubAllGlobals();
  });

  it("refreshes an admitted investigation using only GET and fails closed", async ({ onTestFinished }) => {
    vi.useRealTimers();
    const { historicalInvestigation } = await import("./fixtures/solo-evidence/historical.js");
    const { dir, cleanup } = await historicalInvestigation();
    onTestFinished(cleanup);
    const state = loadRunState(dir);
    const { repo } = snapshots.readSnapshot(dir, state.verify_done!).binding.data;
    const { ProjectView } = await import("../web/src/client/ProjectView.js");
    const requests: string[] = [];
    let complete!: () => void;
    const waitForGet = () => new Promise<void>(resolve => { complete = resolve; });
    const initial = waitForGet();
    let denied = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      requests.push(init?.method ?? "GET");
      if (denied) return new Response(null, { status: 403 });
      let body = "";
      let status = 500;
      await handleApi({ method: init?.method ?? "GET" } as http.IncomingMessage, {
        writeHead(code: number) { status = code; }, end(text: string) { body = text; },
      } as unknown as http.ServerResponse, new URL(url, "http://localhost"),
      { home: join(dir, "../../../.."), projectDir: () => repo } as unknown as ConsoleDeps);
      complete();
      return new Response(body, { status });
    });
    const frame = modeFrame({ runs: { historical: report("historical") } } as unknown as WatchFrame, "solo");
    await act(async () => root.render(createElement(ProjectView, {
      mode: "solo", name: state.project, frame, runId: state.run_id, live: "up", now: 0, onRun: vi.fn(),
    })));
    await act(async () => { await initial; });
    expect(document.body.textContent).toContain("免審");
    expect(document.body.textContent).toContain("未達交付條件");
    expect(button("續跑／追問").disabled).toBe(false);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="驗證時間軸"] button:last-child')!.click());
    document.querySelector<HTMLElement>("tbody summary")!.click();
    expect(document.querySelector("details[open]")?.textContent).toContain("obs.AC-01");
    write(join(dir, "result.md"), "changed");
    const refresh = waitForGet();
    await click("重新驗證證據");
    await act(async () => { await refresh; });
    expect(document.body.textContent).toContain("執行紀錄、環境或工作區已變更");
    expect(document.body.textContent).not.toContain("符合交付條件");
    expect(button("續跑／追問").disabled).toBe(true);
    denied = true;
    await click("重新驗證證據");
    expect(document.body.textContent).toContain("授權失效");
    expect(button("續跑／追問").disabled).toBe(true);
    expect(requests).toEqual(["GET", "GET", "GET"]);
  }, 15000);

  it("refreshes history GET (fixture bypasses admission only during creation)", async ({ onTestFinished }) => {
    vi.useRealTimers();
    const { EvidencePanel } = await import("../web/src/client/EvidencePanel.js");
    const env = makeEnv();
    onTestFinished(() => env.cleanup());
    initGitRepo(env.repo, { "src/a": "one\n" });
    const sha = git(env.repo, "rev-parse", "HEAD").trim();
    // Only fixture creation bypasses investigation-only CLI admission. Restore before any GET.
    const admission = await import("../src/solo-evidence-admission.js");
    const gate = vi.spyOn(admission, "enabledEvidencePolicy").mockImplementation(admission.parseEvidencePolicy);
    registerReviewer(env, "other");
    const base = env.project();
    const project = { ...base,
      agents: { ...base.agents, lead: { ...base.agents.lead!, runtime: "codex" as const } },
      verify: {
        max_rejections: 2, bind_task: false, cross_runtime: true,
        commands: [{ name: "unit", run: "exit 0", timeout_sec: 5 }],
      }, pipeline: { enabled: true, maxReviewRounds: 2, reviewer: "other" } };
    const runDir = join(project.paths.runs, "historical");
    const task = `---
workflow: refactor
verify_done: {version: 1, kind: history, originalTip: ${sha}, targetRef: refs/heads/result, scope: [src], checks: [], risks: [], fixtures: []}
---
Inspect source
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"one"}
`;
    const copyPath = join(runDir, "task.md");
    write(copyPath, task);
    const evidenceLease = acquireProjectLock(project.paths.root, "historical");
    try {
      await runTeam({
        project, runDir, evidenceLease, soloAgent: "lead", log: () => {},
        task: { source: "file", content: task, copyPath, bytes: Buffer.byteLength(task), inline: true },
        invoker: async (input) => {
          const state = loadRunState(runDir);
          const stage = workflowStage(state.workflow!);
          if (stage === "refactor") git(input.workspace!.root, "commit", "--allow-empty", "-m", "tip");
          const row = {
            nonce: state.verify_done?.nonce, id: "AC-01", method: "observation",
            expected: "one", actual: "one", ref: "obs.AC-01", status: "PASS",
          };
          write(join(outboxDir(input.project, input.agent.name), stage + ".md"),
            `---
type: done
subject: Stage
outcome: completed
---
${FULL_DONE}
## Workflow evidence
Stage: ${stage}
Status: pass
Observed src/a:1 at ${sha} in ${env.repo} within src: one
## Verify done
${JSON.stringify([row, { nonce: row.nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" }])}
`);
          return { ok: true, text: "", exitCode: 0, timedOut: false };
        },
      });
    } finally {
      gate.mockRestore();
      evidenceLease.release();
    }

    const dir = realpathSync(runDir);
    env.editProjectYaml(text => text + "\nverify:\n  commands: [{name: unit, run: exit 0, timeout_sec: 5}]\n");
    const file = join(dir, "state.json");
    const state = JSON.parse(readFileSync(file, "utf8"));
    const record = state.verify.at(-1);
    const { sourceSha: head, baseSha } = snapshots.readSnapshot(dir, state.verify_done).binding.data;
    const required = criteria([{ label: "task", bytes: Buffer.from(task) }]);
    const evidence = { tree: record.diff_hash, verify_digest: digestOf(record), verify_index: state.verify.length };
    const target = { ...evidence, required, head, input_digest: record.input_digest, review_id: "r1",
      checks: required.map(id => ({ id, result: "pass", ref: "verify:1" })), findings: [] };
    const reply = "REVIEW_EVIDENCE: " + JSON.stringify(target) + "\nREVIEW_VERDICT: pass";
    const entry = { v: 2, delivery_id: state.deliveries?.at(-1), impl_run_id: state.run_id, review_id: "r1", head, base: baseSha,
      input_digest: record.input_digest, verify_head: head, impl_runtime: "codex", reviewer_runtime: "claude-code",
      reviewer_model: null, verdict: "pass", attempt_no: 1, at: new Date().toISOString(), findings: countFindings([]),
      raw_verdict: "pass", verdict_adjusted: false, evidence: { ...evidence, read_only: true },
      reply_sha256: createHash("sha256").update(reply).digest("hex") };
    writeFileSync(file, JSON.stringify({ ...state, review: "pass", review_rounds: 1, needs_human_review: false }));
    mkdirSync(join(dir, "reviews"), { recursive: true });
    writeFileSync(join(dir, "review-attempt"), "r1");

    const projectLedger = join(dir, "../../review-ledger.jsonl");
    appendEntry(projectLedger, LedgerEntrySchema.parse(entry), 2, dir);

    const review = join(dir, "reviews/r1.md");
    writeFileSync(review, reply);

    const name = state.project;
    async function refresh() {
      let body = "";
      await handleApi({ method: "GET" } as http.IncomingMessage, {
        writeHead() {}, end(text: string) { body = text; },
      } as unknown as http.ServerResponse, new URL("http://localhost/api/evidence?project=" + name + "&run=historical"),
      { home: env.home, projectDir: () => env.repo } as unknown as ConsoleDeps);
      const current = parseEvidence(JSON.parse(body), name, "historical");
      await act(async () => root.render(createElement(EvidencePanel, { state: {
        project: name, run: "historical", current, history: null, loading: false, error: null,
      }, refresh: vi.fn() })));
      return current;
    }
    git(env.repo, "branch", "result", head);
    expect(await refresh()).toMatchObject({ freshness: "current", review: { approved: true }, delivery: { eligible: true }, canResume: false });
    expect(document.body.textContent).toContain("已核准");
    git(env.repo, "branch", "-f", "result", sha);
    expect(await refresh()).toMatchObject({ delivery: { observed: false, eligible: false, sha } });
    expect(document.body.textContent).toContain("未確認");
    git(env.repo, "branch", "-f", "result", head);
    expect(await refresh()).toMatchObject({ delivery: { eligible: true } });
    write(join(dir, "result.md"), "changed");
    expect(await refresh()).toMatchObject({ freshness: "stale", review: { approved: false }, delivery: { observed: true, eligible: false } });
    expect(document.body.textContent).not.toContain("已核准");
  }, 15000);

  async function show(a: ReturnType<typeof report>, runId = "a", live: "up" | "down" = "up") {
    const { ProjectView } = await import("../web/src/client/ProjectView.js");
    const frame = modeFrame({ runs: { a, b: report("b") } } as unknown as WatchFrame, "solo");
    await act(async () => root.render(createElement(ProjectView, { mode: "solo", name: "p", frame, runId, live, now: 0, onRun: vi.fn() })));
  }

  function button(label: string) {
    const found = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.startsWith(label));
    if (!found) throw new Error("Missing button " + label);
    return found;
  }

  async function click(label: string) {
    await act(async () => button(label).click());
  }

  it.each(["running", "lost"])("keeps matching %s jobs locked across idle refresh and reopen", async state => {
    const reply = () => act(async () => reads.at(-1)!.reply());
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    const submit = () => act(async () => document.querySelector<HTMLButtonElement>("dialog[open] button[type=submit]")!.click());
    await show(report("a"));
    await reply();
    await click("續跑／追問");
    await submit();
    await click("關閉");
    await reply();

    job = Response.json({ id: "job", state });
    await tick();
    const before = reads.length;
    await show(report("a"));
    await reply();
    expect(reads.length).toBeGreaterThan(before);
    await reply(); // Drain a trailing refresh if the guard incorrectly accepted this job.
    expect.soft(button("續跑／追問").disabled).toBe(true);
    await click("續跑／追問");
    const reopened = document.querySelector("dialog[open]");
    if (reopened) await submit();
    expect.soft(reopened).toBeNull();
    expect(posts).toEqual(["/api/cmd/resume"]);

    const idle = reads.at(-1);
    job = Response.json({ id: "job", state: "ended", exit: 0 });
    await tick();
    expect(reads.at(-1)).not.toBe(idle);
    expect(button("續跑／追問").disabled).toBe(true);
    await reply();
    expect(button("續跑／追問").disabled).toBe(false);
    expect(posts).toEqual(["/api/cmd/resume"]);
  });

  it("holds a detached resume until matching failed exit and successful new evidence", async () => {
    const a = report("a");
    const reply = (status = 200) => act(async () => reads.at(-1)!.reply(status));
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    const submit = () => act(async () => document.querySelector<HTMLButtonElement>("dialog[open] button[type=submit]")!.click());
    await show(a, "b");
    await reply();
    await click("續跑／追問");
    await submit();
    await click("關閉");
    await reply();
    await click("續跑／追問");
    if (document.querySelector("dialog[open]")) await submit();
    expect(posts).toEqual(["/api/cmd/resume"]);
    await show(a);
    await reply();
    expect(button("續跑／追問").disabled).toBe(false);
    await show(a, "b");
    await reply();
    await tick();
    job = Response.json({ id: "other", state: "ended" });
    await tick();
    await reply();
    expect(button("續跑／追問").disabled).toBe(true);
    await show(a, "b");
    const delayed = reads.at(-1)!;
    job = Response.json({ id: "job", state: "ended", exit: 1 });
    await tick();
    await act(async () => delayed.reply());
    expect(reads.at(-1)).not.toBe(delayed);
    await tick();
    expect(button("續跑／追問").disabled).toBe(true);
    await reply(503);
    expect(button("續跑／追問").disabled).toBe(true);
    await click("重試");
    await reply();
    expect(button("續跑／追問").disabled).toBe(false);
    expect(posts).toEqual(["/api/cmd/resume"]);
  });

  it("closes the job receipt after the final answer disappears", async () => {
    await show(report("a", 1));
    await act(async () => reads[0].reply());
    await click("回答問題");
    const input = document.querySelector<HTMLInputElement>("dialog[open] input:not([type])")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "yes");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await click("送出並繼續任務");
    expect(posts).toEqual(["/api/ask/answers", "/api/cmd/resume"]);
    await show(report("a"));
    expect(document.querySelector("dialog[open]")?.textContent).toContain("答案已送出");
    await click("關閉");
    expect(document.querySelector("dialog[open]")).toBeNull();
    await act(async () => reads.at(-1)!.reply());
    await act(async () => reads.at(-1)!.reply());
    expect(button("續跑／追問").disabled).toBe(true);
    job = Response.json({ id: "job", state: "ended", exit: 0 });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await act(async () => reads.at(-1)!.reply());
    expect(button("續跑／追問").disabled).toBe(false);
    expect(posts).toEqual(["/api/ask/answers", "/api/cmd/resume"]);
  });

  it.each([true, false])("retains draft, disables submit and allows cancellation after failed poll (answer=%s)", async answer => {
    await show(report("a", Number(answer)));
    await act(async () => reads[0].reply());
    await click(answer ? "回答問題" : "續跑／追問");
    const selector = answer ? "dialog[open] input:not([type])" : "dialog[open] textarea";
    const field = () => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field()), "value")!.set!.call(field(), "draft");
      field().dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    expect(document.querySelector<HTMLButtonElement>("dialog[open] button[type=submit]")!.disabled).toBe(false);
    await act(async () => { vi.advanceTimersByTime(10000); });
    await act(async () => reads[1].reply(503));
    expect(field().value).toBe("draft");
    const submit = document.querySelector<HTMLButtonElement>("dialog[open] button[type=submit]")!;
    expect.soft(submit.matches(":disabled")).toBe(true);
    await act(async () => submit.click());
    expect(posts).toEqual([]);
    await click("取消");
    expect(document.querySelector("dialog[open]")).toBeNull();
  });

  it("ignores sibling frames, coalesces selected updates and drops late reads after reconnect and switch", async () => {
    const a = report("a");
    await show(a);
    await show(a);
    await act(async () => reads[0].reply());
    expect(reads).toHaveLength(1);
    expect(button("續跑／追問").disabled).toBe(false);
    const next = { ...a };
    await show(next);
    await show({ ...next });
    expect(reads).toHaveLength(2);
    await act(async () => reads[1].reply());
    expect(reads).toHaveLength(3);
    expect(button("續跑／追問").disabled).toBe(true);
    await act(async () => reads[2].reply());
    expect(button("續跑／追問").disabled).toBe(false);
    const stable = report("a");
    await show(stable, "a", "down");
    expect(button("續跑／追問").disabled).toBe(true);
    await show(stable);
    expect(reads).toHaveLength(4);
    await show(stable, "b");
    expect(reads.map(r => r.run)).toEqual(["a", "a", "a", "a", "b"]);
    expect(reads[3].signal.aborted).toBe(true);
    await act(async () => reads[3].reply());
    expect(button("續跑／追問").disabled).toBe(true);
    await act(async () => reads[4].reply());
    expect(button("續跑／追問").disabled).toBe(false);
  });
});
