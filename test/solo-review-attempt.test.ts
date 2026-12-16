import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { deliver, listUnread } from "../src/mailbox.js";
import { attemptOutboxDir, beginAttempt, claimMessages, finishAttempt, listAttempts } from "../src/message-store.js";
import { outboxDir, readOnlyPolicy } from "../src/policy.js";
import { bindRunProject, loadRunState } from "../src/run-store.js";
import { revertStaleReviewerDirs, snapshotReviewerDirs, winningAttempt } from "../src/solo-review-io.js";
import { soloReviewProject } from "../src/solo.js";
import { prepareTask } from "../src/task.js";
import { initGitRepo, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
const FAIL: WakeResult = { ok: false, text: "", exitCode: 1, timedOut: false, error: "boom" };
const verdict = (v: string) => `---\nto: fe-member\ntype: reply\nsubject: review\nverdict: ${v}\n---\n\n${withSections("reply", v)}\n`;

function bound(runId = "run-r") {
  env = makeEnv();
  const base = soloReviewProject(env.project(), "fe-member", "qa-member");
  const runDir = path.join(base.paths.runs, runId);
  fs.mkdirSync(runDir, { recursive: true });
  return { p: bindRunProject(base, runDir, "run"), runDir };
}

function claimFor(p: ReturnType<typeof bound>["p"], runDir: string) {
  deliver(p, { from: "dispatcher", to: "qa-member", type: "task", subject: "review", body: withSections("task", "review"), read_only: true });
  return claimMessages(runDir, "qa-member", listUnread(p, "qa-member"));
}

describe("reviewer attempt directories", () => {
  it("outbox of a reviewer attempt is its own directory", () => {
    const { p } = bound();
    expect(outboxDir(p, "qa-member", "c1-a2").endsWith(path.join("attempts", "c1-a2", "outbox"))).toBe(true);
    expect(outboxDir(p, "fe-member", "c1-a2")).toBe(outboxDir(p, "fe-member"));
    expect(outboxDir(p, "qa-member")).toBe(path.join(p.paths.outboxRoot, "qa-member"));
  });

  it("only the successful attempt wins", () => {
    const { p, runDir } = bound();
    const claim = claimFor(p, runDir);
    const a1 = beginAttempt(runDir, claim.id);
    finishAttempt(runDir, a1.id, "failed", { error: "boom" });
    expect(winningAttempt(runDir, claim.id)).toBeUndefined();
    const a2 = beginAttempt(runDir, claim.id);
    finishAttempt(runDir, a2.id, "output_ready");
    expect(winningAttempt(runDir, claim.id)?.id).toBe(a2.id);
    finishAttempt(runDir, a1.id, "output_ready");
    expect(() => winningAttempt(runDir, claim.id)).toThrow(/more than one/);
  });

  it("puts back every attempt directory but the kept one", () => {
    const { p, runDir } = bound();
    const claim = claimFor(p, runDir);
    const a1 = beginAttempt(runDir, claim.id);
    const a2 = beginAttempt(runDir, claim.id);
    const old = path.join(attemptOutboxDir(runDir, a1.id), "old.md");
    const gone = path.join(attemptOutboxDir(runDir, a1.id), "gone.md");
    write(old, "before");
    write(gone, "was here");
    const before = snapshotReviewerDirs(runDir);
    write(old, "after");
    fs.rmSync(gone);
    const added = path.join(attemptOutboxDir(runDir, a1.id), "late.md");
    write(added, verdict("pass"));
    const kept = path.join(attemptOutboxDir(runDir, a2.id), "verdict.md");
    write(kept, verdict("fail"));
    const touched = revertStaleReviewerDirs(runDir, a2.id, before);
    expect(touched.sort()).toEqual([added, gone, old].sort());
    expect(fs.readFileSync(old, "utf8")).toBe("before");
    expect(fs.readFileSync(gone, "utf8")).toBe("was here");
    expect(fs.existsSync(added)).toBe(false);
    expect(fs.readFileSync(kept, "utf8")).toBe(verdict("fail"));
    expect(revertStaleReviewerDirs(runDir, a2.id, before)).toEqual([]);
  });

  it("policy allows writing only this attempt's outbox", () => {
    const { p, runDir } = bound();
    const claim = claimFor(p, runDir);
    const a1 = beginAttempt(runDir, claim.id);
    const reviewer = p.agents["qa-member"]!;
    const pol = readOnlyPolicy(p, reviewer, { attemptId: a1.id });
    expect(pol.allowDirs).toContain(attemptOutboxDir(runDir, a1.id));
    expect(pol.allowDirs).not.toContain(outboxDir(p, "qa-member"));
    expect(pol.deny).toContain(outboxDir(p, "qa-member"));
    // The attempt records stay out of reach: nobody but the dispatcher decides which attempt won.
    expect(pol.deny).toContain(path.join(runDir, "mail", "attempts", `${a1.id}.json`));
    expect(pol.deny.some((d) => attemptOutboxDir(runDir, a1.id).startsWith(d + path.sep) || d === attemptOutboxDir(runDir, a1.id))).toBe(false);
    // Nothing changes for anyone else, or without an attempt.
    expect(readOnlyPolicy(p, p.agents["fe-member"]!, { attemptId: a1.id })).toEqual(readOnlyPolicy(p, p.agents["fe-member"]!));
    expect(readOnlyPolicy(p, reviewer).allowDirs).toContain(outboxDir(p, "qa-member"));
  });

  it("a late write by a failed attempt cannot become the verdict", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = soloReviewProject(env.project(), "fe-member", "qa-member");
    const runDir = path.join(project.paths.runs, "run-late");
    const task = prepareTask({ text: "build the login page", cwd: env.root, runDir });
    const reviewerCalls: WakeInput[] = [];
    let a1Dir = "";
    const lateFile = () => path.join(a1Dir, "late-pass.md");
    const ownOutbox = (i: WakeInput) => {
      const m = /`([^`]*attempts[^`]*outbox)`/.exec(i.systemPrompt);
      if (!m) throw new Error("the reviewer prompt names no attempt outbox");
      return m[1]!;
    };
    const invoker: Invoker = async (i) => {
      if (i.agent.name === "fe-member") {
        // Stands in for the dispatcher's review task (Task 6 sends it).
        deliver(i.project, { from: "dispatcher", to: "qa-member", type: "task", subject: "review", body: withSections("task", "review"), read_only: true });
        return OK;
      }
      reviewerCalls.push(i);
      const out = ownOutbox(i);
      fs.mkdirSync(out, { recursive: true });
      if (reviewerCalls.length === 1) {
        a1Dir = out;
        write(path.join(out, "draft.md"), verdict("changes_requested"));
        return FAIL;
      }
      write(path.join(out, "verdict.md"), verdict("fail"));
      // The first attempt's process outlives it: it writes `pass` into its own folder after the second attempt returned.
      const done = Promise.resolve(OK);
      void done.then(() => write(lateFile(), verdict("pass")));
      return done;
    };
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", invoker, log: () => {}, sleep: async () => {} });

    expect(s.outcome).toBe("partial");
    expect(reviewerCalls).toHaveLength(2);
    const reviewer = listAttempts(runDir).filter((a) => a.agent === "qa-member");
    // The winner was committed with its claim when the wake was settled.
    expect(reviewer.map((a) => a.status)).toEqual(["failed", "committed"]);
    const [a1, a2] = [reviewer[0]!, reviewer[1]!];
    expect(a1Dir).toBe(attemptOutboxDir(runDir, a1.id));
    // Each attempt was told, and allowed, to write only its own folder.
    const second = reviewerCalls[1]!;
    expect(ownOutbox(second)).toBe(attemptOutboxDir(runDir, a2.id));
    expect(second.systemPrompt).not.toContain(path.join(runDir, "mail", "outbox", "qa-member"));
    expect(second.policy?.allowDirs).toContain(attemptOutboxDir(runDir, a2.id));
    expect(second.policy?.allowDirs).not.toContain(attemptOutboxDir(runDir, a1.id));
    // The late write and the failed attempt's draft are gone; the winning folder is untouched.
    expect(fs.existsSync(lateFile())).toBe(false);
    expect(fs.existsSync(path.join(a1Dir, "draft.md"))).toBe(false);
    expect(fs.readFileSync(path.join(attemptOutboxDir(runDir, a2.id), "verdict.md"), "utf8")).toBe(verdict("fail"));
    expect(winningAttempt(runDir, a2.claim_id)?.id).toBe(a2.id);
    const state = loadRunState(runDir);
    expect((state.reviews ?? []).some((r) => r.verdict === "pass")).toBe(false);
    expect(state.notes?.some((n) => n.includes(a1.id))).toBe(true);
  });

  it("a fe-member wake in a reviewer run keeps the shared outbox and no attempt policy", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = soloReviewProject(env.project(), "fe-member", "qa-member");
    const runDir = path.join(project.paths.runs, "run-impl");
    const task = prepareTask({ text: "build the login page", cwd: env.root, runDir });
    let seen: WakeInput | undefined;
    await runTeam({
      project, task, runDir, soloAgent: "fe-member", log: () => {},
      invoker: async (i) => {
        seen = i;
        return OK;
      },
    });
    expect(seen?.systemPrompt).toContain(path.join(runDir, "mail", "outbox", "fe-member"));
    expect(seen?.systemPrompt).not.toContain(path.join("mail", "attempts"));
    expect(seen?.policy).toBeUndefined();
  });
});
