import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readAskReply, writeAskReply } from "../src/ask-reply.js";
import { choicePath, readChoice } from "../src/instance-choice.js";
import { setOsSandboxForTest } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { newWorld, rateLimited, resume, run, send, type Script, type World } from "./instances-harness.js";

vi.setConfig({ testTimeout: 30000 });
let world: World;
afterEach(() => world?.env.cleanup());
const script: Script = w => {
  if (w.agent === "lead" && w.n === 1) {
    for (const subject of ["one", "two"]) send(w.i, "fe-member", subject, "task", "parallel: true\n");
  }
  if (w.agent !== "lead") {
    const { runtime, model, effort, allowWeb, canEditAgentMd } = w.i.agent;
    world.notes[w.agent] = { runtime, model, effort, allowWeb, canEditAgentMd };
  }
  return undefined;
};

function answer(values: string[]) {
  const reply = readAskReply(world.runDir)!;
  expect(reply.questions.map(q => q.id.split("-").pop())).toEqual(["runtime", "model", "effort"]);
  reply.questions.forEach((q, i) => { q.answer = { by: "user", value: values[i]! }; });
  writeAskReply(world.runDir, reply);
}

it("waits before opening, rejects missing or mismatched answers, then remembers all three fields", async () => {
  world = newWorld(undefined, false);
  const config = choicePath(world.project);
  expect((await run(world, script)).endReason).toBe("waiting");
  expect(loadRunState(world.runDir).instances?.roles["fe-member"]).toEqual(["fe-member"]);
  await expect(resume(world, script)).rejects.toThrow(/waiting/);
  for (const values of [["codex", "sonnet", "high"], ["codex", "gpt-5", "max"], ["cancel", "gpt-5", "high"]]) {
    answer(values);
    await expect(resume(world, script)).rejects.toThrow();
    expect(fs.existsSync(config)).toBe(false);
    expect(world.calls["fe-member--2"]).toBeUndefined();
  }
  answer(["codex", "gpt-5", "high"]);
  await resume(world, script);
  const selected = { runtime: "codex", model: "gpt-5", effort: "high" };
  expect(readChoice(world.project)).toEqual(selected);
  expect(world.notes["fe-member"]).toMatchObject({ runtime: "claude-code", model: undefined });
  expect(world.notes["fe-member--2"]).toEqual({ ...selected, allowWeb: "none", canEditAgentMd: false });
  for (const id of ["reuse", "changed"]) {
    if (id === "changed") {
      selected.effort = "low";
      fs.writeFileSync(config, JSON.stringify(selected));
    }
    world.runDir = path.join(world.project.paths.runs, id);
    world.calls = {};
    world.notes = {};
    expect((await run(world, script)).endReason).not.toBe("waiting");
    expect(world.notes["fe-member--2"]).toMatchObject(selected);
  }
});

it("does not ask or create settings when the cap is one", async () => {
  world = newWorld(p => { p.dispatcher.max_instances = 1; }, false);
  expect((await run(world, script)).endReason).not.toBe("waiting");
  expect(world.calls["fe-member"]).toBe(2);
  expect(world.calls["fe-member--2"]).toBeUndefined();
  expect(readChoice(world.project)).toBeUndefined();
});

it("rejects malformed stored settings without opening the slot or replacing the file", async () => {
  world = newWorld(undefined, false);
  const file = choicePath(world.project);
  const invalid = JSON.stringify({ runtime: "codex", model: "gpt-5", effort: "max" });
  fs.writeFileSync(file, invalid);
  await expect(run(world, script)).rejects.toThrow(/reasoning effort/);
  expect(world.calls["fe-member--2"]).toBeUndefined();
  expect(fs.readFileSync(file, "utf8")).toBe(invalid);
});

it("cancellation before resume does not save even a complete answer", async () => {
  world = newWorld(undefined, false);
  expect((await run(world, script)).endReason).toBe("waiting");
  answer(["claude-code", "sonnet", "max"]);
  await expect(resume(world, script, { signal: AbortSignal.abort() })).rejects.toThrow(/interrupted/);
  expect(readChoice(world.project)).toBeUndefined();
  expect(world.calls["fe-member--2"]).toBeUndefined();
});

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  setOsSandboxForTest(undefined);
});

for (const source of ["claude-code", "codex"] as const) {
  it(`rejects broader permissions from ${source} and accepts a corrected choice`, async () => {
    setOsSandboxForTest(true);
    Object.defineProperty(process, "platform", { value: "linux" });
    const domains = source === "claude-code";
    world = newWorld(p => {
      const role = p.agents["fe-member"]!;
      role.runtime = source;
      role.sandbox = { write: [], network: domains ? ["example.org"] : [], localBinding: false, unixSockets: domains ? [] : ["/tmp/example.sock"] };
    }, false);
    expect((await run(world, script)).endReason).toBe("waiting");
    const codex = ["codex", "gpt-5", "high"];
    const claude = ["claude-code", "sonnet", "high"];
    answer(domains ? codex : claude);
    await expect(resume(world, script)).rejects.toThrow(domains ? /network: domains -> all/ : /unix_sockets: off -> on/);
    expect(readChoice(world.project)).toBeUndefined();
    expect(world.calls["fe-member--2"]).toBeUndefined();
    answer(domains ? claude : codex);
    await resume(world, script);
    expect(world.notes["fe-member--2"]).toMatchObject({ runtime: source });
  });
}

it("keeps a role-authorized socket fallback when the selected Codex primary cannot use sockets", async () => {
  setOsSandboxForTest(true);
  world = newWorld((p, env) => {
    const role = p.agents["fe-member"]!;
    role.sandbox = { write: [], network: [], localBinding: false, unixSockets: [path.join(env.root, "sock")] };
    role.fallback = [{ runtime: "claude-code", model: "sonnet" }];
  }, false);
  expect((await run(world, script)).endReason).toBe("waiting");
  answer(["codex", "gpt-5", "high"]);
  await resume(world, (w, ctx) => w.agent === "fe-member--2" && w.n === 1 ? { ...rateLimited, noExternalEffects: true } : script(w, ctx));
  expect(world.calls["fe-member--2"], world.lines.join(" ")).toBe(2);
  expect(world.notes["fe-member--2"]).toMatchObject({ runtime: "claude-code", model: "sonnet" });
});

it("checks a manually changed project setting against the original role before launch", async () => {
  setOsSandboxForTest(true);
  world = newWorld((p, env) => {
    const role = p.agents["fe-member"]!;
    role.runtime = "codex";
    role.sandbox = { write: [], network: [], localBinding: false, unixSockets: [path.join(env.root, "sock")] };
  });
  await expect(run(world, script)).rejects.toThrow(/unix_sockets: off -> on/);
  expect(world.calls["fe-member--2"]).toBeUndefined();
});
