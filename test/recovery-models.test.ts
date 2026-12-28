import { captureRunModels, withRecoveredModels } from "../src/recovery-models.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveCallAgent } from "../src/call.js";
import { loadGlobal, resolveProject } from "../src/config.js";
import { checkRecovery, startRecovery } from "../src/recovery.js";
import { policyDigest } from "../src/recovery-wake.js";
import { newRunState } from "../src/run-store.js";
import { TRUSTED } from "../src/schema.js";
import { pinnedProject } from "../src/solo-delivery.js";
import { initGitRepo, write } from "./helpers.js";
import { runTeam } from "../src/dispatcher.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { outboxDir } from "../src/policy.js";
import type { Invoker } from "../src/adapters/types.js";
vi.mock("../src/semantic-invoker.js", () => import("./semantic-fixture.js"));

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), ".recovery-test-")));
  vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(root, "config"));
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

function fixture(legacy = false) {
  const home = path.join(root, "data");
  const config = path.join(root, "config");
  const reg = path.join(home,"projects/demo/registration.json");
  const dir = path.join(home,"projects/demo/runs/synthetic");
  const access = path.join(home, "access.json");
  const settings = { agents: {
    developer: { model: "gpt-6.3-astra" }, coordinator: { model: "gpt-6.3-astra" },
    reviewer: { model: "claude-opus-5-6" }, inspector: { model: "claude-opus-5-6" },
  }};
  write(path.join(config, "preferences.yaml"), JSON.stringify(settings));
  write(access, JSON.stringify({ version: 1, runtime_access: TRUSTED }));
  const registration = { version: 1, dir: path.join(root,"repo"), developer: "codex", reviewer: "claude-code", commands: [{ name: "test", run: "npm test" }] };
  write(reg, JSON.stringify(registration));
  write(path.join(dir, "task.md"), "Synthetic design");
  const current = () => resolveProject(home, "demo");
  const original = current();
  const state = newRunState({ run_id: "synthetic" });
  state.solo_agent = "developer";
  state.solo_pin = { runtime: "codex", model: "gpt-6.3-astra" };
  const policy = policyDigest(original,"developer");
  state.recovery = startRecovery(dir, policy, legacy ? undefined : captureRunModels(original,"developer"));
  fs.renameSync(config, path.join(root,"old"));
  return { home, dir, config, state, current, original, policy, reg, registration, access, settings };
}

it("resumes a model-only preset without its Config and keeps the original reviewer", () => {
  const { home, dir, config, state, current } = fixture();
  withRecoveredModels(current(),dir,state, project => {
  const p = pinnedProject(project, state);
  checkRecovery(dir, state, policyDigest(p,"developer"));
  expect(p.agents.developer!.model).toBe("gpt-6.3-astra");
  expect(resolveCallAgent(home,"reviewer","demo").model).toBe("claude-opus-5-6");
  });
  expect(resolveCallAgent(home,"reviewer","demo").model).toBeUndefined();
  expect(fs.existsSync(config)).toBe(false);
});

it("preserves a legacy conflict instead of inferring a reviewer", () => {
  const { dir, state, current } = fixture(true);
  expect(() => withRecoveredModels(current(),dir,state,p => checkRecovery(dir,state,policyDigest(p,"developer")))).toThrow(/policy conflict/);
});

it.each(["developer","reviewer","command","permission","assignment","task","pin"])("rejects changed %s before a callback", what => {
  const {dir,state,current,registration,reg} = fixture();
  if (what === "reviewer") registration.reviewer = "codex";
  if (what === "developer") registration.developer = "claude-code";
  if (what === "command") registration.commands[0]!.run = "different";
  if (what === "task") write(path.join(dir,"task.md"),"changed");
  if (what === "pin") state.solo_pin!.model="other";
  write(reg,JSON.stringify(registration));
  const p=current();
  if (what === "permission") p.agents.developer!.allowWeb="fetch";
  if (what === "assignment") p.pipeline.reviewer="inspector";
  const callback = vi.fn();
  expect(() => withRecoveredModels(p,dir,state,callback)).toThrow();
  expect(callback).not.toHaveBeenCalled();
});

it("never carries runtime authorization from a model snapshot", () => {
  const {dir,state,current,home,access} = fixture();
  fs.unlinkSync(access);
  withRecoveredModels(current(),dir,state,() => expect(loadGlobal(home).runtime_access).toBeUndefined());
});

it("does not overlay an existing changed Config", () => {
  const {dir,state,current,settings,config} = fixture();
  settings.agents.reviewer.model = "changed";
  write(path.join(config,"preferences.yaml"),JSON.stringify(settings));
  expect(() => withRecoveredModels(current(),dir,state,p => checkRecovery(dir,state,policyDigest(p,"developer")))).toThrow(/policy conflict/);
});

it("keeps model selections within this project and asynchronous review context", async () => {
  const { home, dir, current, state } = fixture();
  const p = current();
  await withRecoveredModels(p, dir, state, async effective => {
    await Promise.resolve();
    expect(loadGlobal(home).agents).toEqual({});
    expect(loadGlobal(home, "another").agents).toEqual({});
    expect(resolveCallAgent(home,"reviewer","demo").model).toBe("claude-opus-5-6");
    withRecoveredModels(effective, dir, state, nested => {
      expect(nested.agents.developer!.model).toBe("gpt-6.3-astra");
    });
  });
  expect(resolveCallAgent(home,"reviewer","demo").model).toBeUndefined();
});

it("stops if Config reappears during recovery", () => {
  const { home, dir, current, state, config } = fixture();
  withRecoveredModels(current(),dir,state,() => {
    fs.mkdirSync(config);
    expect(() => resolveCallAgent(home,"reviewer","demo")).toThrow(/Config changed/);
  });
});

it("does not save a profile with extra capabilities or an unverified reviewer", () => {
  const { current, config, settings } = fixture();
  write(path.join(config, "preferences.yaml"), JSON.stringify({agents:{...settings.agents, developer:{...settings.agents.developer,allow_web:"fetch"}}}));
  expect(captureRunModels(current(), "developer")).toBeUndefined();
  write(path.join(config, "preferences.yaml"), JSON.stringify({ agents: { developer: settings.agents.developer } }));
  expect(captureRunModels(current(), "developer")).toBeUndefined();
});

it("runs a synthetic follow-up with the selected implementer and reviewer after Config removal", async () => {
  const { home, current, config } = fixture();
  vi.stubEnv("HOME", root);
  fs.renameSync(path.join(root, "old"), config);
  const project = current();
  initGitRepo(project.dir, { "package.json": JSON.stringify({ scripts: { test: "node -e 0" } }) });
  const runDir = path.join(project.paths.runs, "design");
  const task = prepareTask({ text: "Describe the interface", cwd: root, runDir });
  const calls: string[][] = [];
  const invoker: Invoker = async i => {
    calls.push([i.agent.model!, resolveCallAgent(home, "reviewer", "demo").model!]);
    write(path.join(outboxDir(i.project, i.agent.name), "result.md"),
      "---\ntype: done\nsubject: result\noutcome: completed\n---\n\n## Result\nDesign ready.\n\n## Files\nNone\n\n## Verification\nChecked\n\n## Decisions\nNone\n\n## Not done\nNone\n");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  const opts = { runDir, invoker, log: () => {} };
  expect((await runTeam({ ...opts, project, task, soloAgent: "developer" })).endReason).toBe("done");
  fs.renameSync(config, path.join(root, "old"));
  const resume = loadRunState(runDir);
  const followup = { text: "Confirm the interface" };
  expect((await runTeam({ ...opts, project: current(), resume, followup })).endReason).toBe("done");
  expect(loadRunState(runDir).reopened).toHaveLength(1);
  expect(calls).toEqual(Array(2).fill(["gpt-6.3-astra", "claude-opus-5-6"]));
  expect(fs.existsSync(config)).toBe(false);
});
