import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { deliver, listUnread } from "../src/mailbox.js";
import {
  attemptOutboxDir, beginAttempt, claimMessages, commitReadyBatch, finishAttempt, listAttempts,
  loadClaim, mailDir, recoverRunMail, setReadyFaultHook,
} from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { bindRunProject, loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
let runDir: string;
beforeEach(() => {
  env = makeEnv();
  runDir = path.join(env.project().paths.runs, "ready-gap");
});
afterEach(() => {
  setReadyFaultHook(undefined);
  env.cleanup();
});

function input(agent = "lead") {
  const project = bindRunProject(env.project(), runDir, "run");
  const msg = deliver(project, { from: "user", to: agent, type: "task", subject: "task", body: "do work" });
  const c = claimMessages(runDir, agent, [msg]);
  return { c, msg };
}

it("resumes the latest successful attempt in numeric order, exactly once", () => {
  const { c, msg } = input();
  for (let i = 1; i < 10; i++) finishAttempt(runDir, beginAttempt(runDir, c.id).id, "failed", { error: "retry" });
  const last = beginAttempt(runDir, c.id);
  expect(last.n).toBe(10);
  finishAttempt(runDir, last.id, "output_ready");
  const rec = recoverRunMail(runDir);
  expect(rec.ready).toMatchObject([{ id: c.id, status: "output_ready" }]);
  expect(rec.abandoned).toEqual([]);
  expect(loadClaim(runDir, c.id).status).toBe("output_ready");
  expect(fs.existsSync(msg.file)).toBe(true);
  expect(recoverRunMail(runDir)).toEqual(rec);
  commitReadyBatch(runDir, rec.ready, undefined, () => {});
  expect(recoverRunMail(runDir).ready).toEqual([]);
});

it.each(["agent", "error", "parked", "timeout_pending", "effect_scope", "parked file", "newer failed", "newer started", "newer folder", "second ready", "same agent", "mail"])(
  "leaves the entire batch unchanged on ambiguous ready evidence: %s", mode => {
    const first = input();
    finishAttempt(runDir, beginAttempt(runDir, first.c.id).id, "output_ready");
    const { c, msg } = input(mode === "same agent" ? "lead" : "fe-member");
    const a = finishAttempt(runDir, beginAttempt(runDir, c.id).id, "output_ready");
    if (mode === "mail") fs.writeFileSync(msg.file, "bad mail");
    else if (mode === "parked file") write(path.join(attemptOutboxDir(runDir, a.id), "draft.md"), "draft");
    else if (mode === "newer failed") finishAttempt(runDir, beginAttempt(runDir, c.id).id, "failed");
    else if (mode === "newer started") beginAttempt(runDir, c.id);
    else if (mode === "newer folder") fs.mkdirSync(path.join(mailDir(runDir), "attempts", c.id + "-a2"));
    else if (mode === "second ready") finishAttempt(runDir, beginAttempt(runDir, c.id).id, "output_ready");
    else if (mode !== "same agent") fs.writeFileSync(path.join(mailDir(runDir), "attempts", a.id + ".json"),
      JSON.stringify({ ...a, [mode]: mode === "parked" ? [] : mode === "timeout_pending" ? true : mode === "effect_scope" ? "not-started" : "wrong" }));
    const before = listAttempts(runDir);
    expect(() => recoverRunMail(runDir)).toThrow();
    expect(listAttempts(runDir)).toEqual(before);
    for (const claim of [first.c, c]) expect(loadClaim(runDir, claim.id)).toEqual(claim);
    expect(fs.existsSync(first.msg.file)).toBe(true);
  },
);

it("continues a partially persisted multi-agent recovery without consuming either input", () => {
  const batch = [input("fe-member"), input("qa-member")];
  for (const { c } of batch) finishAttempt(runDir, beginAttempt(runDir, c.id).id, "output_ready");
  setReadyFaultHook(step => { if (step === "recovery:ready") throw Error("pause recovery"); });
  expect(() => recoverRunMail(runDir)).toThrow("pause recovery");
  setReadyFaultHook(undefined);
  expect(batch.map(({ c }) => loadClaim(runDir, c.id).status).sort()).toEqual(["claimed", "output_ready"]);
  const rec = recoverRunMail(runDir);
  expect(rec.ready.map(c => c.id).sort()).toEqual(batch.map(({ c }) => c.id).sort());
  for (const { msg } of batch) expect(fs.existsSync(msg.file)).toBe(true);
  commitReadyBatch(runDir, rec.ready, undefined, () => {});
  expect(recoverRunMail(runDir).ready).toEqual([]);
});

it("does not promote an ordinary failed attempt", () => {
  const { c } = input();
  finishAttempt(runDir, beginAttempt(runDir, c.id).id, "failed", { error: "failed" });
  const rec = recoverRunMail(runDir);
  expect(rec.ready).toEqual([]);
  expect(rec.abandoned.map(x => x.id)).toEqual([c.id]);
});

it.each([false, true])("routes after the success write without a second invocation (external capability=%s)", async external => {
  const project = env.project();
  if (external) project.agents.lead!.allowMcp = ["mcp__fixture__deliver"];
  const task = prepareTask({ text: "work", cwd: env.root, runDir });
  const bound = bindRunProject(project, runDir, "run");
  let calls = 0;
  const invoker = async () => {
    calls++;
    write(path.join(outboxDir(bound, "lead"), "done.md"),
      "---\nto: lead\ntype: done\nsubject: finished\noutcome: completed\n---\n\n" + FULL_DONE);
    return { ok: true, exitCode: 0, timedOut: false, text: "" };
  };
  const common = { runDir, project, invoker, log: () => {} };
  setReadyFaultHook(step => { if (step === "attempt:ready") throw Error("interrupted before claim"); });
  await expect(runTeam({ ...common, task })).rejects.toThrow("interrupted before claim");
  setReadyFaultHook(undefined);
  const [a] = listAttempts(runDir);
  expect(a!.status).toBe("output_ready");
  expect(loadClaim(runDir, a!.claim_id).status).toBe("claimed");
  expect((await runTeam({ ...common, resume: loadRunState(runDir) })).endReason).toBe("done");
  expect(calls).toBe(1);
  expect(listUnread(bound, "lead")).toHaveLength(0);
  expect(loadClaim(runDir, a!.claim_id).status).toBe("committed");
  expect(listAttempts(runDir)).toHaveLength(1);
});

it("never redispatches a member when its reply was completed before interruption", async () => {
  const project = env.project();
  const task = prepareTask({ text: "work", cwd: env.root, runDir });
  const bound = bindRunProject(project, runDir, "run");
  const calls: string[] = [];
  const common = {
    runDir, project, log: () => {},
    invoker: async ({ agent }: { agent: { name: string } }) => {
      calls.push(agent.name);
      const type = agent.name !== "lead" ? "reply" : calls.length === 1 ? "task" : "done";
      const to = type === "task" ? "fe-member" : "lead";
      write(path.join(outboxDir(bound, agent.name), "result.md"),
        `---\nto: ${to}\ntype: ${type}\nsubject: work\n${type === "done" ? "outcome: completed\n" : ""}---\n\n` +
        (type === "done" ? FULL_DONE : withSections(type, "work")));
      return { ok: true, exitCode: 0, timedOut: false, text: "" };
    },
  };
  setReadyFaultHook(step => { if (step === "attempt:ready" && calls.length === 2) throw Error("member interruption"); });
  await expect(runTeam({ ...common, task })).rejects.toThrow("member interruption");
  setReadyFaultHook(undefined);
  const member = listAttempts(runDir).find(a => a.agent === "fe-member")!;
  expect(loadClaim(runDir, member.claim_id).status).toBe("claimed");
  const result = await runTeam({ ...common, resume: loadRunState(runDir) });
  expect(calls).toEqual(["lead", "fe-member", "lead"]);
  expect(result.endReason).toBe("done");
  expect(loadClaim(runDir, member.claim_id).status).toBe("committed");
  expect(listUnread(bound, "fe-member")).toHaveLength(0);
});

it("does not dispatch a successful local wake again even when it sent no mail", async () => {
  const project = env.project();
  const task = prepareTask({ text: "work", cwd: env.root, runDir });
  let calls = 0;
  const common = { project, runDir, log: () => {}, invoker: async () => {
    calls++;
    return { ok: true, exitCode: 0, timedOut: false, text: "" };
  } };
  setReadyFaultHook(step => { if (step === "attempt:ready") throw Error("before claim"); });
  await expect(runTeam({ ...common, task })).rejects.toThrow("before claim");
  setReadyFaultHook(undefined);
  await runTeam({ ...common, resume: loadRunState(runDir) });
  expect(calls).toBe(1);
  expect(loadClaim(runDir, listAttempts(runDir)[0]!.claim_id).status).toBe("committed");
});
