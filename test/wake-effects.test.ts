import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { listUnread } from "../src/mailbox.js";
import { listAttempts, setFaultHook } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { bindRunProject, loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => { setFaultHook(undefined); env?.cleanup(); });
const failure: WakeResult = { ok: false, timedOut: false, text: "", exitCode: 1, error: "lost result" };
const success = { ok: true, timedOut: false, text: "", exitCode: 0 };
function setup() {
  env = makeEnv();
  const project = env.project();
  project.agents.lead!.allowMcp = ["mcp__fixture__deliver"];
  const runDir = path.join(project.paths.runs, "run-effects");
  const task = prepareTask({ text: "work", cwd: env.root, runDir });
  const common = { runDir, log: () => {}, sleep: async () => {} };
  return {
    runDir, project,
    start: (invoker: Invoker) => runTeam({ ...common, project, invoker, task }),
    resume: (invoker: Invoker) => runTeam({ ...common, project: env.project(), invoker, resume: loadRunState(runDir) }),
  };
}
const done: Invoker = async input => {
  write(path.join(outboxDir(input.project, "lead"), "result.md"),
    "---\nto: lead\ntype: done\nsubject: finished\noutcome: completed\n---\n\n" + FULL_DONE);
  return success;
};

it.each(["crash", "cancel", "failure", "throw", "quota"])("holds the same input after an external effect and %s, even after configuration changes", async mode => {
  const { start, resume, runDir, project } = setup();
  project.agents.lead!.fallback = [{ runtime: "codex", model: "backup" }];
  let effects = 0;
  let before: unknown;
  const invoke: Invoker = async () => {
    effects++;
    before = listAttempts(runDir)[0];
    if (mode === "throw") throw Error("lost response");
    if (mode === "quota") return { ...failure, kind: "quota" };
    return { ...failure, cancelled: mode === "cancel" };
  };
  if (mode === "crash") {
    setFaultHook(step => { if (step === "park:before-finish") throw Error("simulated interruption"); });
    await expect(start(invoke)).rejects.toThrow("simulated interruption");
    setFaultHook(undefined);
  } else await start(invoke);
  expect(before).toMatchObject({ effect_scope: "unconfirmed", status: "started" });
  expect(effects).toBe(1);
  for (let n = 0; n < 2; n++) {
    expect((await resume(invoke)).failure?.error).toMatch(/reconcile/);
    expect(effects).toBe(1);
    expect(listUnread(bindRunProject(env.project(), runDir, "run"), "lead")).toHaveLength(1);
  }
});

it("consumes durable completed mail without invoking the external agent twice", async () => {
  const { start, resume, runDir } = setup();
  let calls = 0;
  const invoke: Invoker = async i => { calls++; return done(i); };
  setFaultHook(step => { if (step === "wake:ready") throw Error("after publication"); });
  await expect(start(invoke)).rejects.toThrow("after publication");
  setFaultHook(undefined);
  expect((await resume(invoke)).endReason).toBe("done");
  expect(calls).toBe(1);
  expect(listAttempts(runDir)).toHaveLength(1);
});

it("allows a safe retry after an explicit no-effect receipt", async () => {
  const { start } = setup();
  let calls = 0;
  const result = await start(async i => ++calls === 1 ? { ...failure, noExternalEffects: true } : done(i));
  expect(result.endReason).toBe("done");
  expect(calls).toBe(2);
});

it("recovers a local interruption even after an external grant was added", async () => {
  const { start, project, runDir } = setup();
  delete project.agents.lead!.allowMcp;
  setFaultHook(step => { if (step === "park:before-finish") throw Error("local interruption"); });
  await expect(start(async () => failure)).rejects.toThrow("local interruption");
  setFaultHook(undefined);
  project.agents.lead!.allowMcp = ["mcp__fixture__deliver"];
  const result = await runTeam({ project, runDir, invoker: done, resume: loadRunState(runDir), log: () => {} });
  expect(result.endReason).toBe("done");
});

it("holds contradictory tool evidence even if a custom runtime claimed a safe retry", async () => {
  const { start, resume, project } = setup();
  delete project.agents.lead!.allowMcp;
  let calls = 0;
  const invoke: Invoker = async input => {
    calls++;
    input.observeTool?.({ type: "item.completed", tool: "mcp_tool_call" });
    return { ...failure, noExternalEffects: true };
  };
  expect((await start(invoke)).failure?.error).toMatch(/reconcile/);
  expect((await resume(invoke)).failure?.error).toMatch(/reconcile/);
  expect(calls).toBe(1);
});

it("pauses after publication and resumes only the next message", async () => {
  const { start, resume, runDir } = setup();
  const { spawnSync } = await import("node:child_process");
  function cli(...args: string[]) {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--home", env.home,
      ...args, "-p", "demo", "--json"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }
  const first = await start(async () => {
    for (let n = 0; n < 2; n++) expect(cli("pause", "run-effects").status).toBe("pause_requested");
    expect(JSON.stringify(cli("status", "--task-id", "run-effects"))).toContain('"pause_requested":true');
    return success;
  });
  expect(first.endReason).toBe("paused");
  expect(loadRunState(runDir).end_reason).toBe("paused");
  expect(listAttempts(runDir)).toHaveLength(1);
  expect(cli("pause", "run-effects").status).toBe("paused");
  expect((await resume(async i => {
    expect(i.userPrompt).toContain("No done message sent");
    return done(i);
  })).endReason).toBe("done");
  expect(listAttempts(runDir)).toHaveLength(2);
}, 30000);

it("keeps completion when a pause races the final report", async () => {
  const { start, runDir } = setup();
  const { requestPause } = await import("../src/run-pause.js");
  let active!: ReturnType<typeof loadRunState>;
  expect((await start(async i => {
    active = loadRunState(runDir);
    requestPause(runDir, active);
    return done(i);
  })).endReason).toBe("done");
  expect(loadRunState(runDir)).not.toHaveProperty("pause_epoch");
  expect(requestPause(runDir, active)).toBe("done");
  expect(requestPause(runDir, loadRunState(runDir))).toBe("done");
});

it("pauses before retrying a failed call with a trusted receipt", async () => {
  const { start, resume, runDir } = setup();
  const { requestPause } = await import("../src/run-pause.js");
  const result = await start(async () => {
    requestPause(runDir, loadRunState(runDir));
    return { ...failure, noExternalEffects: true };
  });
  expect(result.endReason).toBe("paused");
  expect(listAttempts(runDir)).toHaveLength(1);
  expect((await resume(done)).endReason).toBe("done");
});

it("rejects a delayed duplicate pause from the previous execution of the same run", async () => {
  const { start, resume, runDir } = setup();
  const { requestPause, pauseRequested } = await import("../src/run-pause.js");
  let previous!: ReturnType<typeof loadRunState>;
  const first = await start(async () => {
    previous = loadRunState(runDir);
    requestPause(runDir, previous);
    return success;
  });
  expect(first.endReason).toBe("paused");

  const resumed = await resume(async input => {
    const current = loadRunState(runDir);
    expect(current.run_id).toBe(previous.run_id);
    expect(current.pause_epoch).not.toBe(previous.pause_epoch);
    expect(() => requestPause(runDir, previous)).toThrow(/Run changed/);
    expect(pauseRequested(runDir, current)).toBe(false);
    return done(input);
  });
  expect(resumed.endReason).toBe("done");
  expect(listAttempts(runDir)).toHaveLength(2);
});
