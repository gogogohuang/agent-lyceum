import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { listUnread, readMessageNoFollow } from "../src/mailbox.js";
import { setFaultHook } from "../src/message-store.js";
import type { CommandRunner } from "../src/open-pr.js";
import { inboxDir, outboxDir } from "../src/policy.js";
import { bindRunProject, loadRunState } from "../src/run-store.js";
import { soloReviewProject } from "../src/solo.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => {
  setFaultHook(undefined);
  env?.cleanup();
});

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
const CANCELLED: WakeResult = { ok: false, text: "", exitCode: null, timedOut: false, cancelled: true };

describe("solo review run", () => {
  it("wakes the reviewer after a completed done and ends when they pass", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const woken: string[] = [];
    let authorPrompt = "";
    const invoker: Invoker = async (i) => {
      woken.push(i.agent.name);
      if (i.agent.name === "fe-member") {
        authorPrompt = i.systemPrompt;
        write(
          path.join(outboxDir(i.project, "fe-member"), "done.md"),
          `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`,
        );
        return OK;
      }
      expect(i.policy).toBeTruthy();
      expect(i.systemPrompt).toContain("reviewing **fe-member**");
      expect(i.userPrompt).toContain("<user_task");
      write(
        path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
        `---\nto: fe-member\ntype: reply\nsubject: looks good\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
      );
      return OK;
    };
    const summary = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: () => {} });
    const state = loadRunState(runDir);
    expect(woken).toEqual(["fe-member", "qa-member"]);
    expect(summary.outcome).toBe("completed");
    expect(summary.endReason).toBe("done");
    expect(state.schema_version).toBe(5);
    expect(state.reviews).toEqual([expect.objectContaining({ reviewer: "qa-member", verdict: "pass" })]);
    expect(state.solo_review?.reviewer).toBe("qa-member");
    expect(state.solo_review?.pending_source).toBeUndefined();
    expect(authorPrompt).toContain("working alone");
  });

  it("sends the work back to the same session, then ends on a pass", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    expect(env.project().agents["fe-member"]?.resume).toBe(false);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const order: string[] = [];
    let fe = 0;
    let qa = 0;
    const invoker: Invoker = async (i) => {
      order.push(i.agent.name);
      if (i.agent.name === "fe-member") {
        fe++;
        if (fe > 1) expect(i.sessionId).toBe("sess-1");
        write(path.join(outboxDir(i.project, "fe-member"), `done-${fe}.md`), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
        return fe === 1 ? { ...OK, sessionId: "sess-1" } : OK;
      }
      qa++;
      const verdict = qa === 1 ? "changes_requested" : "pass";
      write(
        path.join(outboxDir(i.project, "qa-member"), `verdict-${qa}.md`),
        `---\nto: fe-member\ntype: reply\nsubject: round ${qa}\nverdict: ${verdict}\n---\n\n${withSections("reply", "round text")}\n`,
      );
      return OK;
    };
    const summary = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: () => {} });
    const state = loadRunState(runDir);
    expect(order).toEqual(["fe-member", "qa-member", "fe-member", "qa-member"]);
    expect(summary.outcome).toBe("completed");
    expect(state.solo_review?.send_backs).toBe(1);
    expect(state.reviews?.at(-1)?.verdict).toBe("pass");
    expect(state.done_rejections ?? 0).toBe(0);
  });

  it("ends partial when the third reply is still changes_requested", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const order: string[] = [];
    let fe = 0;
    let qa = 0;
    const invoker: Invoker = async (i) => {
      order.push(i.agent.name);
      if (i.agent.name === "fe-member") {
        fe++;
        write(path.join(outboxDir(i.project, "fe-member"), `done-${fe}.md`), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
        return { ...OK, sessionId: "sess-1" };
      }
      qa++;
      write(
        path.join(outboxDir(i.project, "qa-member"), `verdict-${qa}.md`),
        `---\nto: fe-member\ntype: reply\nsubject: again ${qa}\nverdict: changes_requested\n---\n\n${withSections("reply", "same text")}\n`,
      );
      return OK;
    };
    const summary = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: () => {} });
    const state = loadRunState(runDir);
    const bound = bindRunProject(soloReviewProject(env.project(), "fe-member", "qa-member"), runDir, "run");
    const readDir = path.join(inboxDir(bound, "fe-member"), "read");
    const readBodies = fs.readdirSync(readDir).map((f) => fs.readFileSync(path.join(readDir, f), "utf8"));
    expect(order).toEqual(["fe-member", "qa-member", "fe-member", "qa-member", "fe-member", "qa-member"]);
    expect(summary.outcome).toBe("partial");
    expect(summary.endReason).toBe("done");
    expect(summary.outcomeNote).toContain("changes_requested");
    const thirdReport = fs.readFileSync(path.join(runDir, "result.md"), "utf8");
    expect(thirdReport).toContain("same text");
    expect(thirdReport).toContain(`**Outcome:** partial (${summary.outcomeNote})`);
    expect(thirdReport).not.toContain("**Outcome:** completed");
    expect(state.solo_review?.send_backs).toBe(2);
    expect(state.solo_review?.pending_source).toBeUndefined();
    expect(listUnread(bound, "fe-member").some((m) => m.meta.type === "reply")).toBe(false);
    expect(readBodies.some((b) => b.includes("type: reply"))).toBe(true);
    expect(state.done_rejections ?? 0).toBe(0);
  });

  it("ends partial on a fail without a send-back", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const order: string[] = [];
    const invoker: Invoker = async (i) => {
      order.push(i.agent.name);
      if (i.agent.name === "fe-member") {
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
        return OK;
      }
      write(
        path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
        `---\nto: fe-member\ntype: reply\nsubject: no\nverdict: fail\n---\n\n${withSections("reply", "blocked")}\n`,
      );
      return OK;
    };
    const summary = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: () => {} });
    const state = loadRunState(runDir);
    expect(order).toEqual(["fe-member", "qa-member"]);
    expect(summary.outcome).toBe("partial");
    expect(summary.endReason).toBe("done");
    expect(state.solo_review?.send_backs).toBe(0);
    expect(state.solo_review?.pending_source).toBeUndefined();
    expect(state.done_rejections ?? 0).toBe(0);
  });

  it("ends partial after two nudges when the reviewer never sends a verdict", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const order: string[] = [];
    const qaPolicy: boolean[] = [];
    const invoker: Invoker = async (i) => {
      order.push(i.agent.name);
      if (i.agent.name === "fe-member") {
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
        return OK;
      }
      qaPolicy.push(!!i.policy);
      return OK;
    };
    const summary = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: () => {} });
    const state = loadRunState(runDir);
    expect(order).toEqual(["fe-member", "qa-member", "qa-member", "qa-member"]);
    expect(summary.outcome).toBe("partial");
    expect(summary.endReason).toBe("done");
    expect(summary.outcomeNote).toContain("verdict");
    expect(summary.outcomeNote).not.toContain("review did not finish");
    expect(state.solo_review?.nudges).toBe(2);
    expect(state.solo_review?.pending_source).toBeUndefined();
    expect(qaPolicy[1]).toBe(true);
    expect(qaPolicy[2]).toBe(true);
    expect(state.implementers?.some((w) => w.agent === "qa-member") ?? false).toBe(false);
    expect(state.done_rejections ?? 0).toBe(0);
  });

  it("a partial done does not wake the reviewer", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const woken: string[] = [];
    const invoker: Invoker = async (i) => {
      woken.push(i.agent.name);
      write(
        path.join(outboxDir(i.project, "fe-member"), "done.md"),
        "---\ntype: done\nsubject: not yet\noutcome: partial\n---\n\n## Result\nleft some work\n\n## Not done\nthe rest\n",
      );
      return OK;
    };
    const summary = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: () => {} });
    expect(woken).toEqual(["fe-member"]);
    expect(summary.outcome).toBe("partial");
  });

  it("a failing verify command does not wake the reviewer", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    env.editProjectYaml((t) => `${t}\nverify:\n  commands:\n    - { name: never, run: "false" }\n`);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const woken: string[] = [];
    const invoker: Invoker = async (i) => {
      woken.push(i.agent.name);
      write(path.join(outboxDir(i.project, "fe-member"), `done-${woken.length}.md`), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
      return OK;
    };
    const summary = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: () => {} });
    expect(woken.every((n) => n === "fe-member")).toBe(true);
    expect(woken).not.toContain("qa-member");
    expect(summary.outcome).toBe("partial");
  });

  it("resumes a cancelled review without waking the implementer again", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const ac = new AbortController();
    const first: Invoker = async (i) => {
      if (i.agent.name === "fe-member") {
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
        return OK;
      }
      return new Promise((resolve) => {
        setTimeout(() => ac.abort(), 20);
        i.signal?.addEventListener("abort", () => resolve(CANCELLED));
      });
    };
    const cancelled = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: first, signal: ac.signal, log: () => {} });
    expect(cancelled.endReason).toBe("cancelled");
    expect(loadRunState(runDir).solo_review?.pending_source).toBeTruthy();
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("## Result");

    const woken: string[] = [];
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        woken.push(i.agent.name);
        write(
          path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
          `---\nto: fe-member\ntype: reply\nsubject: looks good\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    const bound = bindRunProject(soloReviewProject(env.project(), "fe-member", "qa-member"), runDir, "run");
    const names: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.includes("dispatcher")) names.push(e.name);
      }
    };
    walk(inboxDir(bound, "qa-member"));
    expect(woken).toEqual(["qa-member"]);
    expect(summary.outcome).toBe("completed");
    expect(summary.doneMessage).toBeTruthy();
    expect(fs.existsSync(path.join(runDir, "done-1.md"))).toBe(true);
    expect(names).toHaveLength(1);
  });

  it("resumes after the verdict was delivered but not saved", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    setFaultHook((step) => {
      if (step === "route:moved") throw new Error("crash");
    });
    const crashing: Invoker = async (i) => {
      if (i.agent.name === "fe-member") {
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
        return OK;
      }
      write(
        path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
        `---\nto: fe-member\ntype: reply\nsubject: looks good\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
      );
      return OK;
    };
    await expect(runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: crashing, log: () => {} })).rejects.toThrow("crash");
    setFaultHook(undefined);
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async () => OK,
      log: () => {},
    });
    const state = loadRunState(runDir);
    const bound = bindRunProject(soloReviewProject(env.project(), "fe-member", "qa-member"), runDir, "run");
    const readDir = path.join(inboxDir(bound, "fe-member"), "read");
    const reply = fs.readdirSync(readDir).map((f) => readMessageNoFollow(path.join(readDir, f))).find((m) => m.meta.verdict === "pass");
    expect(summary.endReason).not.toBe("idle");
    expect(summary.outcome).toBe("completed");
    expect(state.reviews).toEqual([expect.objectContaining({ reviewer: "qa-member", verdict: "pass" })]);
    expect(state.solo_review?.consumed_reply).toBe(reply?.meta.id);
  });

  it("stops at the round limit while the review is still open", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    env.editProjectYaml((t) => t.replace("max_rounds: 0", "max_rounds: 1"));
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const summary = await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
        return OK;
      },
      log: () => {},
    });
    expect(summary.endReason).toBe("max_rounds");
    expect(summary.outcome).toBe("partial");
    expect(summary.outcomeNote).toContain("review did not finish");
    const stopped = fs.readFileSync(path.join(runDir, "result.md"), "utf8");
    expect(stopped).toContain("## Result");
    expect(stopped).toContain(`**Outcome:** partial (${summary.outcomeNote})`);
    expect(stopped).not.toContain("**Outcome:** completed");
  });

  it("opens a pull request only for the done that passed", async () => {
    const run = async (secondOpen: boolean) => {
      env = makeEnv();
      initGitRepo(env.repo);
      const project = env.project();
      const runDir = path.join(project.paths.runs, "run-review");
      const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
      let fe = 0;
      let gh = 0;
      const pr: CommandRunner = (cmd, args) => {
        if (cmd === "gh" && args[0] === "pr") gh++;
        if (cmd === "git" && args[0] === "remote") return { ok: true, out: "https://example.com/repo.git" };
        if (cmd === "git" && args.includes("push")) return { ok: true, out: "" };
        if (cmd === "gh") return { ok: true, out: "https://example.com/pull/1\n" };
        return { ok: true, out: "" };
      };
      let qa = 0;
      await runTeam({
        project,
        task,
        runDir,
        soloAgent: "fe-member",
        soloReviewer: "qa-member",
        pr,
        invoker: async (i) => {
          if (i.agent.name === "fe-member") {
            fe++;
            if (i.workspace) write(path.join(i.workspace.dir, "reviewed.txt"), "x\n");
            const open = fe === 1 || secondOpen ? "open_pr: true\n" : "";
            write(path.join(outboxDir(i.project, "fe-member"), `done-${fe}.md`), `---\ntype: done\nsubject: shipped\noutcome: completed\n${open}---\n\n${FULL_DONE}`);
            return OK;
          }
          qa++;
          const verdict = qa === 1 ? "changes_requested" : "pass";
          write(
            path.join(outboxDir(i.project, "qa-member"), `verdict-${qa}.md`),
            `---\nto: fe-member\ntype: reply\nsubject: round ${qa}\nverdict: ${verdict}\n---\n\n${withSections("reply", "note")}\n`,
          );
          return OK;
        },
        log: () => {},
      });
      return gh;
    };
    expect(await run(false)).toBe(0);
    expect(await run(true)).toBe(1);
  });

  it("a follow-up does not reuse the earlier pass", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        write(
          path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
          `---\nto: fe-member\ntype: reply\nsubject: earlier-review-subject\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    let firstPrompt = "";
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      followup: { text: "follow-up token alpha" },
      invoker: async (i) => {
        if (i.agent.name === "fe-member" && !firstPrompt) firstPrompt = i.userPrompt;
        if (i.agent.name === "fe-member") {
          write(path.join(outboxDir(i.project, "fe-member"), "done-2.md"), `---\ntype: done\nsubject: shipped again\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        write(
          path.join(outboxDir(i.project, "qa-member"), "verdict-2.md"),
          `---\nto: fe-member\ntype: reply\nsubject: no\nverdict: fail\n---\n\n${withSections("reply", "blocked")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(firstPrompt).toContain("follow-up token alpha");
    expect(firstPrompt).not.toContain("earlier-review-subject");
    expect(summary.outcome).toBe("partial");
    expect(loadRunState(runDir).solo_review?.send_backs).toBe(0);
  });

  it("a malformed reviewer reply never makes the reviewer writable", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const policies: boolean[] = [];
    const summary = await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        policies.push(i.policy !== undefined);
        if (i.workspace) write(path.join(i.workspace.dir, "sneak.txt"), "nope\n");
        if (policies.length === 1) write(path.join(outboxDir(i.project, "qa-member"), "bad.md"), "not frontmatter\n");
        return OK;
      },
      log: () => {},
    });
    const state = loadRunState(runDir);
    const bound = bindRunProject(soloReviewProject(env.project(), "fe-member", "qa-member"), runDir, "run");
    const hits: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === ".git") continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === "sneak.txt") hits.push(p);
      }
    };
    walk(env.root);
    expect(policies.length).toBeGreaterThan(0);
    expect(policies).toEqual(policies.map(() => true));
    expect(listUnread(bound, "qa-member").filter((m) => m.meta.type === "failure")).toEqual([]);
    expect(state.implementers?.some((w) => w.agent === "qa-member") ?? false).toBe(false);
    expect(hits).toEqual([]);
    expect(summary.outcome).toBe("partial");
  });

  it("resumes a recorded pass that crashed at claim:marked", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let marked = 0;
    setFaultHook((step) => {
      if (step !== "claim:marked") return;
      marked += 1;
      if (marked === 2) throw new Error("crash");
    });
    await expect(
      runTeam({
        project,
        task,
        runDir,
        soloAgent: "fe-member",
        soloReviewer: "qa-member",
        invoker: async (i) => {
          if (i.agent.name === "fe-member") {
            write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
            return OK;
          }
          write(
            path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
            `---\nto: fe-member\ntype: reply\nsubject: looks good\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
          );
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow("crash");
    setFaultHook(undefined);
    const woken: string[] = [];
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        woken.push(i.agent.name);
        return OK;
      },
      log: () => {},
    });
    const state = loadRunState(runDir);
    const bound = bindRunProject(soloReviewProject(env.project(), "fe-member", "qa-member"), runDir, "run");
    const readDir = path.join(inboxDir(bound, "fe-member"), "read");
    const reply = fs.readdirSync(readDir).map((f) => readMessageNoFollow(path.join(readDir, f))).find((m) => m.meta.verdict === "pass");
    expect(woken).toEqual([]);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("completed");
    expect(summary.verification).toContain("npm test");
    expect(state.solo_review?.pending_source).toBeUndefined();
    expect(state.solo_review?.consumed_reply).toBe(reply?.meta.id);
    expect(state.reviews).toEqual([expect.objectContaining({ reviewer: "qa-member", verdict: "pass", id: reply?.meta.id })]);
  });

  it("keeps the first verdict when a second reply arrives after a crash", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let moved = 0;
    setFaultHook((step) => {
      if (step !== "route:moved") return;
      moved += 1;
      if (moved === 1) throw new Error("crash");
    });
    await expect(
      runTeam({
        project,
        task,
        runDir,
        soloAgent: "fe-member",
        soloReviewer: "qa-member",
        invoker: async (i) => {
          if (i.agent.name === "fe-member") {
            write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
            return OK;
          }
          write(
            path.join(outboxDir(i.project, "qa-member"), "a-pass.md"),
            `---\nto: fe-member\ntype: reply\nsubject: first\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
          );
          write(
            path.join(outboxDir(i.project, "qa-member"), "b-fail.md"),
            `---\nto: fe-member\ntype: reply\nsubject: second\nverdict: fail\n---\n\n${withSections("reply", "fail")}\n`,
          );
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow("crash");
    setFaultHook(undefined);
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async () => OK,
      log: () => {},
    });
    const state = loadRunState(runDir);
    expect(summary.outcome).toBe("completed");
    expect(state.reviews?.map((r) => r.verdict)).toEqual(["pass"]);
  });

  it("publishes the dispatcher outcome when a review fails or is interrupted", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const summary = await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        write(
          path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
          `---\nto: fe-member\ntype: reply\nsubject: no\nverdict: fail\n---\n\n${withSections("reply", "blocked")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    const report = fs.readFileSync(path.join(runDir, "result.md"), "utf8");
    expect(summary.outcome).toBe("partial");
    expect(summary.outcomeNote).toContain("fail");
    expect(report).toContain(`**Outcome:** partial (${summary.outcomeNote})`);
    expect(report).not.toContain("**Outcome:** completed");
  });

  it("runs verify before the reviewer is woken, and again on the next done", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const mark = path.join(env.root, "verified.txt");
    env.editProjectYaml((t) => `${t}\nverify:\n  commands:\n    - { name: mark, run: "printf x >> ${mark}" }\n`);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let qa = 0;
    const summary = await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          write(path.join(outboxDir(i.project, "fe-member"), `done-${qa}.md`), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        qa++;
        expect(fs.readFileSync(mark, "utf8")).toBe("x".repeat(qa));
        const verdict = qa === 1 ? "changes_requested" : "pass";
        write(
          path.join(outboxDir(i.project, "qa-member"), `verdict-${qa}.md`),
          `---\nto: fe-member\ntype: reply\nsubject: round ${qa}\nverdict: ${verdict}\n---\n\n${withSections("reply", verdict)}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(summary.outcome).toBe("completed");
    expect(fs.readFileSync(mark, "utf8")).toBe("xx");
  });

  it.each(["blocked", "failed"] as const)("does not send an explicit %s done to the reviewer", async (outcome) => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const woken: string[] = [];
    const summary = await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        woken.push(i.agent.name);
        write(
          path.join(outboxDir(i.project, "fe-member"), "done.md"),
          `---\ntype: done\nsubject: stopped\noutcome: ${outcome}\n---\n\n## Result\nstopped\n\n## Not done\nnone\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(woken).toEqual(["fe-member"]);
    expect(summary.outcome).toBe(outcome);
    expect(loadRunState(runDir).solo_review?.pending_source).toBeUndefined();
  });

  it("resets the counters on a follow-up and trailers only the new segment", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let qa = 0;
    await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          if (i.workspace) write(path.join(i.workspace.dir, "first.txt"), "one\n");
          write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        qa++;
        const verdict = qa === 1 ? "changes_requested" : "pass";
        write(
          path.join(outboxDir(i.project, "qa-member"), `verdict-${qa}.md`),
          `---\nto: fe-member\ntype: reply\nsubject: first-segment\nverdict: ${verdict}\n---\n\n${withSections("reply", verdict)}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(loadRunState(runDir).solo_review?.send_backs).toBe(1);
    let seenReset = false;
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      followup: { text: "follow-up token beta" },
      invoker: async (i) => {
        if (i.agent.name === "fe-member" && !seenReset) {
          const review = loadRunState(runDir).solo_review;
          expect(review?.send_backs).toBe(0);
          expect(review?.nudges).toBe(0);
          seenReset = true;
        }
        if (i.agent.name === "fe-member") {
          if (i.workspace) write(path.join(i.workspace.dir, "second.txt"), "two\n");
          write(path.join(outboxDir(i.project, "fe-member"), "done-2.md"), `---\ntype: done\nsubject: shipped again\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        write(
          path.join(outboxDir(i.project, "qa-member"), "verdict-new.md"),
          `---\nto: fe-member\ntype: reply\nsubject: second-segment\nverdict: fail\n---\n\n${withSections("reply", "no")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(seenReset).toBe(true);
    expect(summary.outcome).toBe("partial");
    const branch = loadRunState(runDir).result_branch?.branch;
    const message = execFileSync("git", ["log", "-1", "--format=%B", branch ?? "HEAD"], { cwd: env.repo, encoding: "utf8" });
    expect(message).toContain("Reviewed-by: qa-member [fail]");
    expect(message).not.toContain("[pass]");
    expect(message).not.toContain("[changes_requested]");
  });

  it("redelivers a counted nudge after a crash before the nudge is written", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    setFaultHook((step) => {
      if (step === "review:nudge") throw new Error("crash");
    });
    await expect(
      runTeam({
        project,
        task,
        runDir,
        soloAgent: "fe-member",
        soloReviewer: "qa-member",
        invoker: async (i) => {
          if (i.agent.name === "fe-member") {
            write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
          }
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow(/crash/);
    expect(loadRunState(runDir).solo_review?.nudges).toBe(1);
    setFaultHook(undefined);
    const woken: string[] = [];
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        woken.push(i.agent.name);
        write(
          path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
          `---\nto: fe-member\ntype: reply\nsubject: now\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(woken).toEqual(["qa-member"]);
    expect(summary.outcome).toBe("completed");
    expect(summary.verification).toContain("npm test");
    expect(loadRunState(runDir).solo_review?.nudges).toBe(1);
  });

  it("keeps pending_source until the terminal outcome is saved", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    setFaultHook((step) => {
      if (step === "review:settled") throw new Error("crash");
    });
    await expect(
      runTeam({
        project,
        task,
        runDir,
        soloAgent: "fe-member",
        soloReviewer: "qa-member",
        invoker: async (i) => {
          if (i.agent.name === "fe-member") {
            write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
            return OK;
          }
          write(
            path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
            `---\nto: fe-member\ntype: reply\nsubject: looks good\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
          );
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow(/crash/);
    const mid = loadRunState(runDir);
    expect(mid.outcome).toBeUndefined();
    expect(mid.solo_review?.pending_source).toBeTruthy();
    expect(mid.solo_review?.transition?.outcome).toBe("completed");
    setFaultHook(undefined);
    const woken: string[] = [];
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        woken.push(i.agent.name);
        return OK;
      },
      log: () => {},
    });
    expect(woken).toEqual([]);
    expect(summary.outcome).toBe("completed");
    expect(summary.verification).toContain("npm test");
    expect(loadRunState(runDir).solo_review?.pending_source).toBeUndefined();
  });
});
