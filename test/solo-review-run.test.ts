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

/** A claimed reviewer wake writes into its own directory. A file planted before the wake stays at the outbox root. */
function qaMail(runDir: string, project: Parameters<typeof outboxDir>[0], name: string): string {
  const record = loadRunState(runDir).solo_review?.record;
  const root = outboxDir(project, "qa-member");
  return record?.bound === true && record.wake ? path.join(root, record.wake, name) : path.join(root, name);
}

function mailNamed(out: string, name: string): boolean {
  if (fs.existsSync(path.join(out, name))) return true;
  if (!fs.existsSync(out)) return false;
  return fs.readdirSync(out, { withFileTypes: true }).some((e) => e.isDirectory() && e.name !== "sent" && e.name !== "rejected" && !e.name.startsWith(".") && fs.existsSync(path.join(out, e.name, name)));
}

function archivedHas(runDir: string, text: string): boolean {
  const bound = bindRunProject(soloReviewProject(env.project(), "fe-member", "qa-member"), runDir, "run");
  const readDir = path.join(inboxDir(bound, "fe-member"), "read");
  if (!fs.existsSync(readDir)) return false;
  return fs.readdirSync(readDir).some((name) => fs.readFileSync(path.join(readDir, name), "utf8").includes(text));
}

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
        qaMail(runDir, i.project, "verdict.md"),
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
        qaMail(runDir, i.project, `verdict-${qa}.md`),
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
        qaMail(runDir, i.project, `verdict-${qa}.md`),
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
        qaMail(runDir, i.project, "verdict.md"),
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
          qaMail(runDir, i.project, "verdict.md"),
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
        qaMail(runDir, i.project, "verdict.md"),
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
            qaMail(runDir, i.project, `verdict-${qa}.md`),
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
          qaMail(runDir, i.project, "verdict.md"),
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
          qaMail(runDir, i.project, "verdict-2.md"),
          `---\nto: fe-member\ntype: reply\nsubject: fresh-pass\nverdict: pass\n---\n\n${withSections("reply", "fresh-segment-pass")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(firstPrompt).toContain("follow-up token alpha");
    expect(firstPrompt).toContain("<user_task");
    expect(firstPrompt).not.toContain("earlier-review-subject");
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("completed");
    expect(loadRunState(runDir).solo_review?.pending_source).toBeUndefined();
    expect(archivedHas(runDir, "fresh-segment-pass")).toBe(true);
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("fresh-segment-pass");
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
        if (policies.length === 1) write(qaMail(runDir, i.project, "bad.md"), "not frontmatter\n");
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
            qaMail(runDir, i.project, "verdict.md"),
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
            qaMail(runDir, i.project, "a-pass.md"),
            `---\nto: fe-member\ntype: reply\nsubject: first\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
          );
          write(
            qaMail(runDir, i.project, "b-fail.md"),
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
          qaMail(runDir, i.project, "verdict.md"),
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
          qaMail(runDir, i.project, `verdict-${qa}.md`),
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
          qaMail(runDir, i.project, `verdict-${qa}.md`),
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
          qaMail(runDir, i.project, "verdict-new.md"),
          `---\nto: fe-member\ntype: reply\nsubject: second-segment\nverdict: pass\n---\n\n${withSections("reply", "second-segment-pass")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(seenReset).toBe(true);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("completed");
    expect(loadRunState(runDir).solo_review?.pending_source).toBeUndefined();
    expect(archivedHas(runDir, "second-segment-pass")).toBe(true);
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("second-segment-pass");
    const branch = loadRunState(runDir).result_branch?.branch;
    const message = execFileSync("git", ["log", "-1", "--format=%B", branch ?? "HEAD"], { cwd: env.repo, encoding: "utf8" });
    expect(message).toContain("Reviewed-by: qa-member [pass]");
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
          qaMail(runDir, i.project, "verdict.md"),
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
            qaMail(runDir, i.project, "verdict.md"),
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
    expect(mid.solo_review?.record?.phase).toBe("judged");
    expect(mid.solo_review?.record?.verdict).toBe("pass");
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

  it("does not let a surplus pass settle the revised report", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let bound = project;
    setFaultHook((step) => {
      if (step !== "route:moved") return;
      const out = outboxDir(bound, "qa-member");
      const sent = path.join(out, "sent");
      if (!mailNamed(out, "pass.md") || !fs.existsSync(sent)) return;
      const moved = fs.readdirSync(sent).some((name) => fs.readFileSync(path.join(sent, name), "utf8").includes("verdict: changes_requested"));
      if (moved) throw new Error("crash");
    });
    await expect(
      runTeam({
        project,
        task,
        runDir,
        soloAgent: "fe-member",
        soloReviewer: "qa-member",
        invoker: async (i) => {
          bound = i.project;
          if (i.agent.name === "fe-member") {
            write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
            return OK;
          }
          write(
            qaMail(runDir, i.project, "changes.md"),
            `---\nto: fe-member\ntype: reply\nsubject: send back\nverdict: changes_requested\n---\n\n${withSections("reply", "please revise")}\n`,
          );
          write(
            qaMail(runDir, i.project, "pass.md"),
            `---\nto: fe-member\ntype: reply\nsubject: surplus\nverdict: pass\n---\n\n${withSections("reply", "surplus-pass")}\n`,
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
        if (i.agent.name === "fe-member") {
          write(path.join(outboxDir(i.project, "fe-member"), "done-2.md"), `---\ntype: done\nsubject: revised\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        write(
          qaMail(runDir, i.project, "fresh.md"),
          `---\nto: fe-member\ntype: reply\nsubject: fresh\nverdict: pass\n---\n\n${withSections("reply", "fresh-after-revise")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(woken).toEqual(["fe-member", "qa-member"]);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("completed");
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("fresh-after-revise");
    expect(loadRunState(runDir).reviews?.some((r) => r.subject === "surplus" && r.verdict === "pass")).toBe(false);
  });

  it("sends the owed reminder when the crash is after the claim and before the count", async () => {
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
          }
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow("crash");
    expect(loadRunState(runDir).solo_review?.nudges ?? 0).toBe(0);
    setFaultHook(undefined);
    const woken: string[] = [];
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        woken.push(i.agent.name);
        write(
          qaMail(runDir, i.project, "verdict.md"),
          `---\nto: fe-member\ntype: reply\nsubject: now\nverdict: pass\n---\n\n${withSections("reply", "after-reminder")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(woken).toEqual(["qa-member"]);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("completed");
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("after-reminder");
  });

  it("keeps the third send-back body and archives the reply after review:settled", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let qa = 0;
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
            write(path.join(outboxDir(i.project, "fe-member"), `done-${qa}.md`), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
            return OK;
          }
          qa += 1;
          write(
            qaMail(runDir, i.project, `verdict-${qa}.md`),
            `---\nto: fe-member\ntype: reply\nsubject: again ${qa}\nverdict: changes_requested\n---\n\n${withSections("reply", qa === 3 ? "third-feedback" : "earlier")}\n`,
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
    const report = fs.readFileSync(path.join(runDir, "result.md"), "utf8");
    expect(woken).toEqual([]);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("partial");
    expect(report).toContain("third-feedback");
    expect(loadRunState(runDir).solo_review?.pending_source).toBeUndefined();
    expect(archivedHas(runDir, "third-feedback")).toBe(true);
  });

  it("does not wake the reviewer for an invalid second done", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const order: string[] = [];
    let fe = 0;
    let qa = 0;
    const summary = await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        order.push(i.agent.name);
        if (i.agent.name === "fe-member") {
          fe += 1;
          const body = fe === 2 ? "## Result\nonly this heading\n" : FULL_DONE;
          write(path.join(outboxDir(i.project, "fe-member"), `done-${fe}.md`), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${body}`);
          return OK;
        }
        qa += 1;
        const verdict = qa === 1 ? "changes_requested" : "pass";
        write(
          qaMail(runDir, i.project, `verdict-${qa}.md`),
          `---\nto: fe-member\ntype: reply\nsubject: round ${qa}\nverdict: ${verdict}\n---\n\n${withSections("reply", verdict === "pass" ? "valid-second" : "revise")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(order).toEqual(["fe-member", "qa-member", "fe-member", "fe-member", "qa-member"]);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("completed");
    expect(loadRunState(runDir).reviews?.map((r) => r.verdict)).toEqual(["changes_requested", "pass"]);
  });

  it("reopens from nonzero send-backs and nudges", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let fe = 0;
    let qa = 0;
    await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          fe += 1;
          if (i.workspace) write(path.join(i.workspace.dir, `seg-${fe}.txt`), "x\n");
          write(path.join(outboxDir(i.project, "fe-member"), `done-${fe}.md`), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        qa += 1;
        if (qa === 1) return OK;
        const verdict = qa === 2 ? "changes_requested" : "pass";
        write(
          qaMail(runDir, i.project, `verdict-${qa}.md`),
          `---\nto: fe-member\ntype: reply\nsubject: first ${qa}\nverdict: ${verdict}\n---\n\n${withSections("reply", verdict)}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    const seeded = loadRunState(runDir).solo_review;
    expect(seeded?.send_backs).toBeGreaterThan(0);
    expect(seeded?.nudges).toBeGreaterThan(0);
    let seenReset = false;
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      followup: { text: "follow-up token gamma" },
      invoker: async (i) => {
        if (i.agent.name === "fe-member" && !seenReset) {
          const review = loadRunState(runDir).solo_review;
          expect(review?.send_backs).toBe(0);
          expect(review?.nudges).toBe(0);
          expect(review?.record).toBeUndefined();
          seenReset = true;
        }
        if (i.agent.name === "fe-member") {
          if (i.workspace) write(path.join(i.workspace.dir, "gamma.txt"), "y\n");
          write(path.join(outboxDir(i.project, "fe-member"), "done-gamma.md"), `---\ntype: done\nsubject: again\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        write(
          qaMail(runDir, i.project, "verdict-gamma.md"),
          `---\nto: fe-member\ntype: reply\nsubject: gamma\nverdict: pass\n---\n\n${withSections("reply", "gamma-pass")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(seenReset).toBe(true);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("completed");
    expect(loadRunState(runDir).solo_review?.pending_source).toBeUndefined();
    expect(archivedHas(runDir, "gamma-pass")).toBe(true);
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("gamma-pass");
  });

  it("loads a v5 review without a record and does not duplicate the row", async () => {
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
            qaMail(runDir, i.project, "verdict.md"),
            `---\nto: fe-member\ntype: reply\nsubject: looks good\nverdict: pass\n---\n\n${withSections("reply", "legacy-pass")}\n`,
          );
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow("crash");
    setFaultHook(undefined);
    const mid = loadRunState(runDir);
    if (mid.solo_review) {
      delete mid.solo_review.record;
      delete mid.solo_review.transition;
      delete mid.solo_review.consumed_reply;
    }
    mid.reviews = (mid.reviews ?? []).map(({ id: _id, consumed: _consumed, ...row }) => row);
    const { saveRunState } = await import("../src/run-store.js");
    saveRunState(runDir, mid);
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async () => OK,
      log: () => {},
    });
    const state = loadRunState(runDir);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("completed");
    expect(state.reviews).toEqual([expect.objectContaining({ reviewer: "qa-member", verdict: "pass", subject: "looks good" })]);
    expect(state.reviews).toHaveLength(1);
    expect(state.solo_review?.pending_source).toBeUndefined();
  });

  it("leaves team review rows without a solo id", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-team");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let lead = 0;
    await runTeam({
      project,
      task,
      runDir,
      invoker: async (i) => {
        if (i.agent.name === "lead") {
          lead += 1;
          if (lead === 1) {
            write(
              path.join(outboxDir(i.project, "lead"), "ask.md"),
              `---\nto: fe-member\ntype: task\nsubject: look\n---\n\n${withSections("task", "look")}\n`,
            );
            return OK;
          }
          write(path.join(outboxDir(i.project, "lead"), "done.md"), `---\ntype: done\nsubject: shipped\noutcome: partial\n---\n\n## Result\nshipped\n\n## Not done\nnone\n`);
          return OK;
        }
        write(
          path.join(outboxDir(i.project, "fe-member"), "verdict.md"),
          `---\nto: lead\ntype: reply\nsubject: team-pass\nverdict: pass\n---\n\n${withSections("reply", "team")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    const reviews = loadRunState(runDir).reviews ?? [];
    expect(reviews.some((r) => r.verdict === "pass")).toBe(true);
    expect(reviews.every((r) => r.id === undefined && r.consumed === undefined)).toBe(true);
  });

  it("does not adopt a late previous-wake reply before the revised reviewer is invoked", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let author = 0;
    let armed = false;
    setFaultHook((step) => {
      if (armed && step === "route:intent") throw new Error("revision record saved, task not delivered");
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
            author += 1;
            write(path.join(outboxDir(i.project, "fe-member"), `author-${author}.md`), `---\ntype: done\nsubject: revision ${author}\noutcome: completed\n---\n\n${FULL_DONE}`);
            if (author === 2) armed = true;
            return OK;
          }
          write(
            qaMail(runDir, i.project, "change.md"),
            `---\nto: fe-member\ntype: reply\nsubject: revise\nverdict: changes_requested\n---\n\n${withSections("reply", "revise")}\n`,
          );
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow("revision record saved, task not delivered");
    setFaultHook(undefined);
    expect(loadRunState(runDir).solo_review?.record?.phase).toBe("pending");
    const bound = bindRunProject(soloReviewProject(env.project(), "fe-member", "qa-member"), runDir, "run");
    expect(listUnread(bound, "qa-member")).toHaveLength(0);
    write(
      path.join(outboxDir(bound, "qa-member"), "late.md"),
      `---\nto: fe-member\ntype: reply\nsubject: old-wake-late-pass\nverdict: pass\n---\n\n${withSections("reply", "old-wake-late-pass")}\n`,
    );
    const woken: string[] = [];
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        woken.push(i.agent.name);
        write(
          qaMail(runDir, i.project, "fresh.md"),
          `---\nto: fe-member\ntype: reply\nsubject: fresh-review-fail\nverdict: fail\n---\n\n${withSections("reply", "fresh-review-fail")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(woken).toEqual(["qa-member"]);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("partial");
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("fresh-review-fail");
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).not.toContain("old-wake-late-pass");
    expect(loadRunState(runDir).reviews?.some((r) => r.subject === "old-wake-late-pass")).toBe(false);
  });

  it("allocates a distinct wake id for the reminder and the revised report", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const ids: string[] = [];
    let qa = 0;
    let author = 0;
    const summary = await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          author += 1;
          write(path.join(outboxDir(i.project, "fe-member"), `author-${author}.md`), `---\ntype: done\nsubject: revision ${author}\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        ids.push(loadRunState(runDir).solo_review?.record?.wake ?? "");
        qa += 1;
        if (qa === 2) {
          write(
            qaMail(runDir, i.project, "reply.md"),
            `---\nto: fe-member\ntype: reply\nsubject: revise\nverdict: changes_requested\n---\n\n${withSections("reply", "revise")}\n`,
          );
        }
        if (qa === 3) {
          write(
            qaMail(runDir, i.project, "reply.md"),
            `---\nto: fe-member\ntype: reply\nsubject: accepted-revision\nverdict: pass\n---\n\n${withSections("reply", "accepted-revision")}\n`,
          );
        }
        return OK;
      },
      log: () => {},
    });
    expect(summary.outcome).toBe("completed");
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("accepted-revision");
  });

  it("recovers the owed reminder from a ready reviewer claim at wake:ready", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let wakes = 0;
    let struck = false;
    setFaultHook((step) => {
      if (!struck && step === "wake:ready" && wakes === 1) {
        struck = true;
        throw new Error("no verdict checkpoint");
      }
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
            write(path.join(outboxDir(i.project, "fe-member"), "author.md"), `---\ntype: done\nsubject: initial\noutcome: completed\n---\n\n${FULL_DONE}`);
          } else wakes += 1;
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow("no verdict checkpoint");
    setFaultHook(undefined);
    expect(loadRunState(runDir).solo_review?.record?.owed ?? 0).toBe(0);
    const woken: string[] = [];
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        woken.push(i.agent.name);
        write(
          qaMail(runDir, i.project, "pass.md"),
          `---\nto: fe-member\ntype: reply\nsubject: reminder-pass\nverdict: pass\n---\n\n${withSections("reply", "reminder-pass")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    expect(woken).toEqual(["qa-member"]);
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("completed");
    expect(loadRunState(runDir).solo_review?.pending_source).toBeUndefined();
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("reminder-pass");
  });

  it("ends done partial when the third no-verdict claim is marked and the reminder budget is spent", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let wakes = 0;
    let struck = false;
    await expect(
      runTeam({
        project,
        task,
        runDir,
        soloAgent: "fe-member",
        soloReviewer: "qa-member",
        invoker: async (i) => {
          if (i.agent.name === "fe-member") {
            write(path.join(outboxDir(i.project, "fe-member"), "author.md"), `---\ntype: done\nsubject: initial\noutcome: completed\n---\n\n${FULL_DONE}`);
          } else if (++wakes === 3) {
            setFaultHook((step) => {
              if (!struck && step === "claim:marked") {
                struck = true;
                throw new Error("no verdict checkpoint");
              }
            });
          }
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow("no verdict checkpoint");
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
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("partial");
    expect(loadRunState(runDir).solo_review?.pending_source).toBeUndefined();
    expect(loadRunState(runDir).solo_review?.record?.phase).toBe("settled");
  });

  it("replays a judged no-verdict exhaustion without waking anyone", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let armed = false;
    setFaultHook((step) => {
      if (armed && step === "review:settled") throw new Error("no verdict settlement crash");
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
            write(path.join(outboxDir(i.project, "fe-member"), "author.md"), `---\ntype: done\nsubject: initial\noutcome: completed\n---\n\n${FULL_DONE}`);
          } else armed = true;
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow("no verdict settlement crash");
    setFaultHook(undefined);
    expect(loadRunState(runDir).solo_review?.record?.phase).toBe("judged");
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async () => {
        throw new Error("unexpected wake");
      },
      log: () => {},
    });
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("partial");
    expect(loadRunState(runDir).solo_review?.pending_source).toBeUndefined();
    expect(loadRunState(runDir).solo_review?.record?.phase).toBe("settled");
  });

  it("keeps the reminder cap across a revised report", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let qa = 0;
    let author = 0;
    const summary = await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          author += 1;
          write(path.join(outboxDir(i.project, "fe-member"), `author-${author}.md`), `---\ntype: done\nsubject: revision ${author}\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        qa += 1;
        if (qa === 3) {
          write(
            qaMail(runDir, i.project, "change.md"),
            `---\nto: fe-member\ntype: reply\nsubject: revise\nverdict: changes_requested\n---\n\n${withSections("reply", "revise")}\n`,
          );
        }
        if (qa === 5) {
          write(
            qaMail(runDir, i.project, "pass.md"),
            `---\nto: fe-member\ntype: reply\nsubject: after-extra-reminder\nverdict: pass\n---\n\n${withSections("reply", "after-extra-reminder")}\n`,
          );
        }
        return OK;
      },
      log: () => {},
    });
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("partial");
    expect(qa).toBe(4);
    expect(loadRunState(runDir).solo_review?.nudges).toBe(2);
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).not.toContain("after-extra-reminder");
  });

  it("appends a fresh verdict instead of backfilling a bare row from the previous segment", async () => {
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
          write(path.join(outboxDir(i.project, "fe-member"), "first.md"), `---\ntype: done\nsubject: first\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        write(
          qaMail(runDir, i.project, "first.md"),
          `---\nto: fe-member\ntype: reply\nsubject: same-subject\nverdict: pass\n---\n\n${withSections("reply", "same-subject")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    const raw = JSON.parse(fs.readFileSync(path.join(runDir, "state.json"), "utf8")) as {
      solo_review?: { record?: unknown };
      reviews?: { id?: string; consumed?: boolean; at?: string }[];
    };
    delete raw.solo_review?.record;
    for (const row of raw.reviews ?? []) {
      delete row.id;
      delete row.consumed;
    }
    const previousAt = raw.reviews?.[0]?.at;
    fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(raw));
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      followup: { text: "second segment" },
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          write(path.join(outboxDir(i.project, "fe-member"), "second.md"), `---\ntype: done\nsubject: second\noutcome: completed\n---\n\n${FULL_DONE}`);
          return OK;
        }
        write(
          qaMail(runDir, i.project, "second.md"),
          `---\nto: fe-member\ntype: reply\nsubject: same-subject\nverdict: pass\n---\n\n${withSections("reply", "same-subject")}\n`,
        );
        return OK;
      },
      log: () => {},
    });
    const reviews = loadRunState(runDir).reviews ?? [];
    const segment = loadRunState(runDir).reopened?.at(-1)?.at ?? "";
    expect(summary.outcome).toBe("completed");
    expect(reviews).toHaveLength(2);
    expect(reviews[0]?.id).toBeUndefined();
    expect(reviews[0]?.at).toBe(previousAt);
    expect(reviews[1]?.id).toBeTruthy();
    expect(reviews[1]?.at >= segment).toBe(true);
  });

  it("publishes the fail reply body in both report copies after review:settled", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    let armed = false;
    setFaultHook((step) => {
      if (armed && step === "review:settled") throw new Error("fail settlement crash");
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
            write(path.join(outboxDir(i.project, "fe-member"), "author.md"), `---\ntype: done\nsubject: initial\noutcome: completed\n---\n\n${FULL_DONE}`);
            return OK;
          }
          armed = true;
          write(
            qaMail(runDir, i.project, "fail.md"),
            `---\nto: fe-member\ntype: reply\nsubject: no\nverdict: fail\n---\n\n${withSections("reply", "specific-fail-feedback")}\n`,
          );
          return OK;
        },
        log: () => {},
      }),
    ).rejects.toThrow("fail settlement crash");
    setFaultHook(undefined);
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async () => {
        throw new Error("unexpected wake");
      },
      log: () => {},
    });
    const result = fs.readFileSync(path.join(runDir, "result.md"), "utf8");
    const copy = fs.readFileSync(path.join(runDir, "done-1.md"), "utf8");
    expect(summary.endReason).toBe("done");
    expect(summary.outcome).toBe("partial");
    expect(result).toContain("specific-fail-feedback");
    expect(copy).toBe(result);
    expect(archivedHas(runDir, "specific-fail-feedback")).toBe(true);
  });

  it("leaves a no-reviewer follow-up without a user_task wrapper", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-plain");
    const task = prepareTask({ text: "original-plain-task-token", cwd: env.root, runDir });
    await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      invoker: async (i) => {
        write(path.join(outboxDir(i.project, "fe-member"), "first.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
        return OK;
      },
      log: () => {},
    });
    let prompt = "";
    const summary = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      followup: { text: "new-plain-task-token" },
      invoker: async (i) => {
        prompt = i.userPrompt;
        write(path.join(outboxDir(i.project, "fe-member"), "second.md"), `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`);
        return OK;
      },
      log: () => {},
    });
    expect(summary.outcome).toBe("completed");
    expect(prompt).toContain("new-plain-task-token");
    expect(prompt).not.toContain("<user_task");
    expect(prompt).toContain("## Goal\nnew-plain-task-token");
  });
});
