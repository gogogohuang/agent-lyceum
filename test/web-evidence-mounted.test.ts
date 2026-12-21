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
