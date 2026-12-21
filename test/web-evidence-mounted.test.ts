import { workspaceRoot } from "../src/worktree.js";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { submitReview } from "../src/review-submit.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { loadRunState } from "../src/run-store.js";
import { workflowStage } from "../src/solo-workflow.js";
import { FULL_DONE, git, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

import * as probes from "../src/solo-evidence-probes.js";
import { prepareTask } from "../src/task.js";
import { createHash } from "node:crypto";
import { digestOf } from "../src/review-evidence.js";
import * as snapshots from "../src/solo-evidence-finalize.js";
import { handleApi, type ConsoleDeps } from "../web/src/server/api.js";
import type http from "node:http";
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

  async function mountEvidence(dir: string) {
    const state = loadRunState(dir);
    const { repo } = snapshots.readSnapshot(dir, state.verify_done!).binding.data;
    const { ProjectView } = await import("../web/src/client/ProjectView.js");
    const requests: string[] = [];
    let complete!: () => void;
    const waitForGet = () => new Promise<void>(resolve => { complete = resolve; });
    const initial = waitForGet();
    let denied = false;
    let response = "";
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      requests.push(init?.method ?? "GET");
      if (denied) return new Response(null, { status: 403 });
      let body = "";
      let status = 500;
      await handleApi({ method: init?.method ?? "GET" } as http.IncomingMessage, {
        writeHead(code: number) { status = code; }, end(text: string) { body = text; },
      } as unknown as http.ServerResponse, new URL(url, "http://localhost"),
      { home: join(dir, "../../../.."), projectDir: () => repo } as unknown as ConsoleDeps);
      response = body;
      complete();
      return new Response(body, { status });
    });
    const frame = modeFrame({ runs: { historical: report("historical") } } as unknown as WatchFrame, "solo");
    await act(async () => root.render(createElement(ProjectView, {
      mode: "solo", name: state.project, frame, runId: state.run_id, live: "up", now: 0, onRun: vi.fn(),
    })));
    await act(async () => { await initial; });
    return { requests, response: () => response, deny: () => { denied = true; }, refresh: async () => {
      const pending = waitForGet();
      await click("重新驗證證據");
      await act(async () => { await pending; });
    } };
  }

  it("refreshes an admitted investigation using only GET and fails closed", async ({ onTestFinished }) => {
    vi.useRealTimers();
    const { historicalInvestigation } = await import("./fixtures/solo-evidence/historical.js");
    const { dir, cleanup } = await historicalInvestigation();
    onTestFinished(cleanup);
    const { requests, deny, refresh } = await mountEvidence(dir);
    expect(document.body.textContent).toContain("免審");
    expect(document.body.textContent).toContain("符合交付條件");
    expect(button("續跑／追問").disabled).toBe(true);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="驗證時間軸"] button:last-child')!.click());
    document.querySelector<HTMLElement>("tbody summary")!.click();
    expect(document.querySelector("details[open]")?.textContent).toContain("obs.AC-01");
    write(join(dir, "result.md"), "changed");
    await refresh();
    expect(document.body.textContent).toContain("執行紀錄、環境或工作區已變更");
    expect(document.body.textContent).not.toContain("符合交付條件");
    expect(button("續跑／追問").disabled).toBe(true);
    deny();
    await click("重新驗證證據");
    expect(document.body.textContent).toContain("授權失效");
    expect(button("續跑／追問").disabled).toBe(true);
    expect(requests).toEqual(["GET", "GET", "GET"]);
  }, 15000);

  it.for(["history", "implementation", "code-review"])("refreshes admitted %s and checks the live target using GET only", async (kind, { onTestFinished }) => {
    vi.useRealTimers();
    const env = makeEnv();
    onTestFinished(() => env.cleanup());
    const codeReview = kind === "code-review";
    const implementation = kind !== "history";
    const expected = implementation ? "fixed" : "abc";
    const command = implementation ? (codeReview ? "" : "[ ! -f test/check ] && exit 0; ") + "read x < src/a && [ \"$x\" = fixed ] && printf ok! || { printf bad; exit 1; }" : "printf ok";
    const fixture = JSON.stringify(implementation ? {
      version: 1, overlay: [{ path: "test/check", content: "abc" }],
      oracle: {
        ...(codeReview ? { "finding.a": { pass: "ok", fail: "bad" } } : {}),
        unit: { pass: "ok!", fail: "bad" },
        "risk.api": { pass: "o", fail: "bad" },
        "risk.race": { pass: "k", fail: "bad" },
        "risk.ui": { pass: "!", fail: "bad" },
      },
      cases: [], findings: [],
    } : { version: 1, overlay: [], oracle: { unit: { pass: "ok", fail: "bad" } }, cases: [], findings: [] });
    initGitRepo(env.repo, { "src/a": "abc\n", "solo-probes.json": fixture });
    registerReviewer(env, "other-reviewer");
    env.editProjectYaml(s => s.replace("  lead:\n", "  lead:\n    runtime: codex\n") + `\nsolo: {pipeline: {enabled: true, reviewer: other-reviewer}}\nverify:\n  commands: [{name: unit, run: '${command}', timeout_sec: 5}]\n`);
    const project = env.project();
    const sha = git(env.repo, "rev-parse", "HEAD");
    const pin = createHash("sha256").update(fixture).digest("hex");
    if (!probes.macProbe(env.repo, [], {})) {
      console.log("Evidence probe: controlled (OS isolation unavailable)");
      const observer = vi.spyOn(probes, "macProbe").mockReturnValue(request => {
        const passed = git(env.repo, "show", request.sha + ":src/a") === expected;
        return { requestDigest: digestOf(request), exit: passed ? 0 : 1, assertions: request.names.map(name => ({ name, passed })) };
      });
      onTestFinished(() => { observer.mockRestore(); });
    }
    const runDir = join(project.paths.runs, "historical");
    const policy = implementation ? `kind: ${kind}, risks: [api,race,ui]` :
      `kind: history, originalTip: ${sha}, targetRef: refs/heads/result, risks: []`;
    const task = `---
workflow: ${codeReview ? "fix" : "refactor"}
verify_done: {version: 1, ${policy}, scope: [src], checks: [unit], fixtures: [probes:${pin}]}
---
Inspect source
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"${expected}"}
`;
    const prepared = prepareTask({ text: task, cwd: env.repo, runDir, evidenceChecks: ["unit"] });
    const evidenceLease = acquireProjectLock(project.paths.root, "historical");
    try {
      const result = await runTeam({
        project, runDir, evidenceLease, soloAgent: "lead", log: () => {},
        task: prepared,
        invoker: async (input) => {
          const state = loadRunState(runDir);
          const stage = workflowStage(state.workflow!);
          if (stage === (codeReview ? "repair" : "refactor")) {
            const cwd = input.workspace!.dir;
            if (implementation) write(join(cwd, "src/a"), "fixed\n");
            if (codeReview) {
              write(join(cwd, "src/b"), "wrong");
              git(cwd, "add", "src/b");
            }
            git(cwd, "commit", "-a", "--allow-empty", "-m", "tip");
          }
          const row = {
            nonce: state.verify_done?.nonce, id: "AC-01", method: "observation",
            expected, actual: expected, ref: "obs.AC-01", status: "PASS",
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
Preserve behavior
## Verify done
${JSON.stringify([row, { nonce: row.nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" }])}
`);
          return { ok: true, text: "", exitCode: 0, timedOut: false };
        },
      });
      expect(result.outcome).toBe("completed");
    } finally {
      evidenceLease.release();
    }

    const dir = realpathSync(runDir);
    const { sourceSha: head } = snapshots.readSnapshot(dir, loadRunState(dir).verify_done!).binding.data;
    expect(head).not.toBe(sha);
    const { requests, refresh, response } = await mountEvidence(dir);
    const rendered = () => document.body.textContent;
    if (codeReview) {
      expect(rendered()).toContain("待審查");
      const review = await submitReview({
        home: env.home, project: project.name, implRunId: "historical", reviewer: "other-reviewer",
        invoker: async ({ userPrompt, observePrompt }) => {
          observePrompt?.("", userPrompt);
          const target = JSON.parse(/^Review target JSON: (.+)$/m.exec(userPrompt)![1]!);
          const checks = target.required.map((id: string) => ({ id, result: "fail", ref: "verify:1" }));
          const finding = { id: "a", location: "src/b:1", trigger: "read", expected: "correct", actual: "wrong", method: "cat", disputed: true };
          const text = [
            "FINDING: blocking in-scope | " + JSON.stringify(finding),
            "REVIEW_EVIDENCE: " + JSON.stringify({ ...target, checks, findings: [finding.location] }),
            "REVIEW_VERDICT: changes_requested",
          ].join("\n");
          return { ok: true, text, exitCode: 0, timedOut: false };
        },
      });
      expect(review).toMatchObject({ ok: true, entry: { verdict: "changes_requested" } });
      await refresh();
      expect(rendered()).toContain("審查完成 · 要求修改");
      expect(rendered()).not.toContain("已核准");
      expect(rendered()).toContain("未達交付條件");
      expect(rendered()).toContain("尚未取得有效的審查通過紀錄。");
      expect(requests).toEqual(["GET", "GET"]);
      return;
    }
    const ref = implementation ? "refs/heads/agent-lyceum/historical/lead" : "refs/heads/result";
    if (implementation) {
      document.querySelector<HTMLElement>("tbody summary")!.click();
      expect(document.querySelector("details[open]")?.textContent).toContain("obs.AC-01");
    } else {
      expect(rendered()).toContain("未確認");
      expect(rendered()).toContain(ref);
      expect(rendered()).toContain("尚未確認目標分支");
    }
    for (const [index, tip] of [head, sha, head].entries()) {
      if (!implementation || index !== 0) {
        git(env.repo, "update-ref", ref, tip);
        if (index === 0) {
          const reviewed = await runPipelineReview({
            home: env.home, project: project.name, implRunId: "historical", runDir, maxRounds: 2, reviewer: "other-reviewer",
            record() {}, followup: async () => { throw Error("Unexpected fix"); },
            submit: opts => submitReview({ ...opts, invoker: async ({ userPrompt }) => {
              const target = JSON.parse(/Review target JSON: (.+)/.exec(userPrompt)![1]!);
              const checks = target.required.map((id: string) => ({ id, result: "pass", ref: "verify:1" }));
              const text = "REVIEW_EVIDENCE: " + JSON.stringify({ ...target, checks, findings: [] }) + "\nREVIEW_VERDICT: pass";
              return { ok: true, text, exitCode: 0, timedOut: false };
            } }),
          });
          expect(reviewed, reviewed.reason).toMatchObject({ review: "pass", rounds: 1 });
        }
        await refresh();
      }
      const delivery = Array.from(document.querySelectorAll("dt"))
        .find(term => term.textContent === "交付位置")?.nextElementSibling?.textContent;
      expect(delivery).toContain(tip === head ? "已觀察" : "未確認");
      expect(delivery).toContain(ref + " " + tip);
      expect(rendered().includes("尚未確認目標分支")).toBe(tip !== head);
      if (implementation) expect(rendered()).toContain("待審查");
      else expect(rendered()).toContain("已核准");
      expect(rendered().includes("符合交付條件")).toBe(!implementation && tip === head);
      expect(button("續跑／追問").disabled).toBe(implementation || tip === head);
    }
    if (!implementation) {
      const cwd = workspaceRoot(project, "historical", "lead");
      const secret = "PRIVATE_FIXTURE_MARKER";
      const check = async (label: string, current: boolean) => {
        expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
        await refresh();
        expect.soft(JSON.parse(response()), label).toMatchObject({
          review: { approved: current }, delivery: { eligible: current }, canResume: false,
        });
        expect.soft(rendered().includes("已核准"), label).toBe(current);
        expect.soft(rendered().includes("符合交付條件"), label).toBe(current);
        expect.soft(button("續跑／追問").disabled, label).toBe(true);
        expect.soft(response() + rendered(), label).not.toContain(secret);
      };
      env.editProjectYaml(s => s.replace("verify:\n", "verify:\n  bind_task: true\n"));
      expect(env.project().verify?.bind_task).toBe(true);
      await check("bind_task", false);
      env.editProjectYaml(s => s.replace("  bind_task: true\n", ""));
      await check("settings restored", true);
      const file = join(cwd, "solo-probes.json");
      write(file, fixture + secret);
      await check("tracked fixture", false);
      write(file, fixture);
      await check("fixture restored", true);
    }
    write(join(dir, "evidence-probes-1.json"), "{}");
    await refresh();
    expect(rendered()).not.toContain("符合交付條件");
    expect(rendered()).toContain("驗證受阻");
    expect(button("續跑／追問").disabled).toBe(true);
    expect(requests).toEqual(Array(implementation ? 4 : 9).fill("GET"));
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
