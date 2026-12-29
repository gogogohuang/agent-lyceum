import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, findProjectForCwd, flattenResolved, resolveProject, resolveProjectWithSources } from "../src/config.js";
import { inferRuntime } from "../src/schema.js";
import { validateProject } from "../src/validate.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

describe("config merge", () => {
  it("applies role defaults and inherits global fields", () => {
    env = makeEnv();
    const p = env.project();
    expect(Object.keys(p.agents)).toEqual(["lead", "fe-member", "qa-member"]);
    expect(p.agents.lead.resume).toBe(true);
    expect(p.agents["fe-member"].resume).toBe(false);
    expect(p.agents["fe-member"].canMessage).toEqual(["lead"]);
    expect(p.agents.lead.canMessage).toBe("all");
    expect(p.agents["fe-member"].runtime).toBe("claude-code");
    expect(p.agents["fe-member"].sources.runtime).toBe("global");
    expect(p.agents["fe-member"].agentMd).toBe(path.join(env.config, "agents/fe-member/AGENT.md"));
  });

  it("project values override global, arrays are replaced, memory keys merge", () => {
    env = makeEnv();
    env.editProjectYaml((t) =>
      t.replace(
        "  fe-member:\n    can_message: [lead]",
        "  fe-member:\n    runtime: codex\n    can_message: [lead, qa-member]\n    memory: { project: agents/fe-member/memory }",
      ),
    );
    const fe = env.project().agents["fe-member"];
    expect(fe.runtime).toBe("codex");
    expect(fe.sources.runtime).toBe("project");
    expect(fe.canMessage).toEqual(["lead", "qa-member"]);
    expect(fe.memory.global).toBe(path.join(env.home, "memory/fe-member"));
    expect(fe.memory.project).toBe(path.join(env.home, "projects/demo/memory/fe-member"));
  });

  it("defaults project memory when none is configured and prefers a project-level AGENT.md", () => {
    env = makeEnv();
    fs.writeFileSync(
      path.join(env.config, "preferences.yaml"),
      "agents:\n  lead: { runtime: claude-code }\n  fe-member: { runtime: claude-code }\n  qa-member: { runtime: claude-code }\n",
    );
    const projAgent = path.join(env.config, "projects/demo/agents/qa-member/AGENT.md");
    fs.mkdirSync(path.dirname(projAgent), { recursive: true });
    fs.writeFileSync(projAgent, "# qa override");
    const p = env.project();
    expect(p.agents["qa-member"].agentMd).toBe(projAgent);
    expect(p.agents["qa-member"].memory.project).toBe(path.join(env.home, "projects/demo/memory/qa-member"));
    expect(p.agents.lead.agentMd).toBe(path.join(env.config, "agents/lead/AGENT.md"));
  });

  it("rejects unknown fields with a readable error", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t + "\nbogus: 1\n");
    expect(() => resolveProject(env.home, "demo")).toThrow(/bogus|Unrecognized/);
  });

  it("finds the project by cwd using the longest matching dir", () => {
    env = makeEnv();
    const sub = path.join(env.repo, "src", "web");
    fs.mkdirSync(sub, { recursive: true });
    expect(findProjectForCwd(env.home, sub)).toBe("demo");
    expect(findProjectForCwd(env.home, env.root)).toBeUndefined();
  });
});

describe("runtime inference from model", () => {
  it("recognizes Claude and OpenAI/Codex model names", () => {
    for (const m of ["opus", "sonnet", "haiku", "claude-opus-5-5", "claude-sonnet-5-5[1m]"]) expect(inferRuntime(m)).toBe("claude-code");
    for (const m of ["gpt-5", "gpt-5-codex", "o3", "codex-mini-latest"]) expect(inferRuntime(m)).toBe("codex");
    expect(inferRuntime("mystery")).toBeUndefined();
    expect(inferRuntime(undefined)).toBeUndefined();
  });

  it("a project model overrides the inherited global runtime; an explicit runtime still wins", () => {
    env = makeEnv();
    env.editProjectYaml((t) =>
      t.replace("  fe-member:\n    can_message: [lead]", "  fe-member:\n    model: gpt-5\n    can_message: [lead]"),
    );
    const fe = env.project().agents["fe-member"];
    expect(fe.runtime).toBe("codex");
    expect(fe.sources.runtime).toBe("model");

    env.editProjectYaml((t) => t.replace("    model: gpt-5\n", "    model: gpt-5\n    runtime: claude-code\n"));
    expect(env.project().agents["fe-member"].runtime).toBe("claude-code");
  });
});

describe("resolved configuration with sources", () => {
  const where = (e: TestEnv, key: string) => resolveProjectWithSources(e.home, "demo").sources[key];

  it("says where each value came from: project file, global library, a default, or inferred from the model", () => {
    env = makeEnv();
    env.editProjectYaml((t) =>
      t.replace("max_rounds: 0 ", "max_rounds: 12 ").replace("  fe-member:\n    can_message: [lead]", "  fe-member:\n    model: gpt-5\n    can_message: [lead, qa-member]"),
    );
    const projectFile = path.join(env.config, "projects/demo/project.yaml");
    const globalFile = path.join(env.config, "preferences.yaml");
    expect(where(env, "dispatcher.max_rounds")).toEqual({ file: projectFile, key: "dispatcher.max_rounds" });
    expect(where(env, "dispatcher.retry")).toEqual({ file: projectFile, key: "dispatcher.retry" }); // the template writes it out
    expect(where(env, "agents.lead.runtime")).toEqual({ file: globalFile, key: "agents.lead.runtime" });
    expect(where(env, "agents.fe-member.can_message")).toEqual({ file: projectFile, key: "agents.fe-member.can_message" });
    expect(where(env, "agents.fe-member.runtime")).toEqual({ inferred_from: { file: projectFile, key: "agents.fe-member.model" } });
    expect(where(env, "agents.qa-member.resume")).toEqual({ default: true });
    expect(where(env, "dir")).toEqual({ file: projectFile, key: "dir" });
  });

  it("falls back to defaults for dispatcher fields the project does not set", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace(/^ {2}retry:.*\n/m, ""));
    expect(where(env, "dispatcher.retry")).toEqual({ default: true });
  });

  it("project values replace global ones, arrays are replaced rather than merged, and the winner is the one reported", () => {
    env = makeEnv();
    fs.writeFileSync(
      path.join(env.config, "preferences.yaml"),
      "agents:\n  lead: { runtime: claude-code }\n  fe-member: { runtime: claude-code, can_message: [qa-member, lead] }\n  qa-member: { runtime: claude-code }\n",
    );
    const r = resolveProjectWithSources(env.home, "demo");
    expect(r.project.agents["fe-member"].canMessage).toEqual(["lead"]);
    expect((r.sources["agents.fe-member.can_message"] as { file: string }).file).toContain("project.yaml");
  });

  it("keeps memory in Data regardless of role settings", () => {
    env = makeEnv();
    const r = resolveProjectWithSources(env.home, "demo");
    expect(r.project.agents.lead.memory.global).toBe(path.join(env.home, "memory/lead"));
    expect(r.sources["agents.lead.memory.global"]).toEqual({ default: true });
    env.editProjectYaml((t) => t.replace("  fe-member:\n    can_message: [lead]", "  fe-member:\n    memory: { project: mem/fe }\n    can_message: [lead]"));
    const r2 = resolveProjectWithSources(env.home, "demo");
    expect(r2.project.agents["fe-member"].memory.project).toBe(path.join(env.home, "projects/demo/memory/fe-member"));
    expect(r2.sources["agents.fe-member.memory.project"]).toEqual({ default:true });
  });

  it("flattens the resolved values under the same keys as the sources", () => {
    env = makeEnv();
    const r = resolveProjectWithSources(env.home, "demo");
    const values = flattenResolved(r.project);
    expect(values["agents.lead.runtime"]).toBe("claude-code");
    expect(values["dispatcher.retry"]).toBe(2);
    expect(values["team.lead"]).toBe("lead");
    for (const key of Object.keys(r.sources)) expect(key in values).toBe(true);
  });
});

describe("ship: false and sources", () => {
  const check = (env: TestEnv) => {
    const r = resolveProjectWithSources(env.home, "demo");
    const values = flattenResolved(r.project);
    for (const key of Object.keys(r.sources)) expect(key in values).toBe(true);
    return { r, values };
  };

  it("records no ship source for ship: false", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  fe-member:\n", "  fe-member:\n    ship: false\n"));
    const { values } = check(env);
    expect(values["agents.fe-member.ship"]).toBeUndefined();
  });

  it("ship: false in the project overrides a global ship: true without a dangling source", () => {
    env = makeEnv();
    fs.writeFileSync(
      path.join(env.config, "preferences.yaml"),
      "agents:\n  lead: { runtime: claude-code }\n  fe-member: { runtime: claude-code, ship: true }\n  qa-member: { runtime: claude-code }\n",
    );
    env.editProjectYaml((t) => t.replace("  fe-member:\n", "  fe-member:\n    ship: false\n"));
    const { r } = check(env);
    expect(r.project.agents["fe-member"].ship).toBeUndefined();
    expect("ship" in r.project.agents["fe-member"].sources).toBe(false);
  });

  it("keeps the source when ship: true yields a value", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  fe-member:\n", "  fe-member:\n    ship: true\n"));
    const { values } = check(env);
    expect(values["agents.fe-member.ship"]).toBeDefined();
  });
});

describe("can_ask_user", () => {
  it("defaults to true for the lead and false for everyone else", () => {
    env = makeEnv();
    const p = env.project();
    expect(p.agents.lead?.canAskUser).toBe(true);
    expect(p.agents["fe-member"]?.canAskUser).toBe(false);
  });

  it("can be switched on for a member in project.yaml and shows in config --resolved", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  fe-member:\n    can_message: [lead]", "  fe-member:\n    can_message: [lead]\n    can_ask_user: true"));
    const p = env.project();
    expect(p.agents["fe-member"]?.canAskUser).toBe(true);
    expect(flattenResolved(p)["agents.fe-member.can_ask_user"]).toBe(true);
  });
});

describe("dispatcher.wake_timeout_sec", () => {
  const load = (line: string) => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  wake_timeout_sec: 600\n", line));
    return env.project();
  };

  it.each([
    ["an explicit 0 (no limit)", "  wake_timeout_sec: 0\n", 0],
    ["a positive integer", "  wake_timeout_sec: 45\n", 45],
    ["600 when unset", "", 600],
  ])("resolves %s", (_name, line, want) => {
    const p = load(line);
    expect(p.dispatcher.wake_timeout_sec).toBe(want);
    expect(flattenResolved(p)["dispatcher.wake_timeout_sec"]).toBe(want);
  });

  it.each(["-1", "0.5", "1.5", '"0"', "null", "false"])("rejects %s", (value) => {
    expect(() => load(`  wake_timeout_sec: ${value}\n`)).toThrow(/wake_timeout_sec/);
  });
});

describe("removed settings", () => {
  it("ignores removed settings with one warning per file", () => {
    env = makeEnv();
    const globalFile = path.join(env.config, "preferences.yaml");
    fs.appendFileSync(globalFile, "");
    fs.writeFileSync(globalFile, fs.readFileSync(globalFile, "utf8").replace("  fe-member:", "  fe-member:\n    owns: ['a/**']"));
    env.editProjectYaml((t) =>
      t
        .replace("  wake_timeout_sec: 600", "  wake_timeout_sec: 600\n  max_parallel: 2\n  max_concurrent_runs: 3\n  workspace_mode: shared")
        .replace("  fe-member:\n", '  fe-member:\n    owns: ["src/**"]\n'),
    );
    const p = env.project();
    expect(p.dispatcher).not.toHaveProperty("max_parallel");
    expect(p.dispatcher).not.toHaveProperty("max_concurrent_runs");
    expect(p.dispatcher).not.toHaveProperty("workspace_mode");
    expect(p.agents["fe-member"]).not.toHaveProperty("owns");
    const warns = validateProject({ ...p, dispatcher: { ...p.dispatcher, strict: true } }).issues.filter((i) => /removed setting/.test(i.message));
    expect(warns.every((w) => w.level === "warn")).toBe(true);
    expect(warns.map((w) => w.message)).toEqual([
      `${globalFile}: ignoring removed setting(s) agents.fe-member.owns. Concurrency needs no configuration now: in a git repo with a commit every run and every agent gets its own worktree. Delete these lines.`,
      `${p.paths.config}: ignoring removed setting(s) dispatcher.max_parallel, dispatcher.max_concurrent_runs, dispatcher.workspace_mode, agents.fe-member.owns. Concurrency needs no configuration now: in a git repo with a commit every run and every agent gets its own worktree. Delete these lines.`,
    ]);
  });

  it("still rejects an unknown key", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  wake_timeout_sec: 600", "  wake_timeout_sec: 600\n  max_paralel: 2"));
    expect(() => env.project()).toThrow(ConfigError);
    env.cleanup();
    env = makeEnv();
    const globalFile = path.join(env.config, "preferences.yaml");
    fs.writeFileSync(globalFile, fs.readFileSync(globalFile, "utf8").replace("  fe-member:", "  fe-member:\n    foo: 1"));
    expect(() => env.project()).toThrow(ConfigError);
  });
});

describe("fallback resolution", () => {
  const withProject = (agentLine: string, dispatcherLine = "") => (t: string) => {
    let out = t;
    if (dispatcherLine) out = out.replace(/dispatcher:[^\n]*\n/, `dispatcher:\n  fallback: ${dispatcherLine}\n`);
    return out.replace("  fe-member:\n    can_message: [lead]", `  fe-member:\n${agentLine}    can_message: [lead]`);
  };

  it("is empty with source default when nothing is configured", () => {
    env = makeEnv();
    const fe = env.project().agents["fe-member"];
    expect(fe.fallback).toEqual([]);
    expect(fe.sources.fallback).toBe("default");
    expect(env.project().dispatcher.fallback_cooldown_sec).toBe(300);
  });

  it("uses dispatcher.fallback for agents that set none, and fills runtime from the model", () => {
    env = makeEnv();
    env.editProjectYaml(withProject("", "[{ model: sonnet }, { runtime: codex, model: gpt-5, effort: high }]"));
    const fe = env.project().agents["fe-member"];
    expect(fe.fallback).toEqual([
      { runtime: "claude-code", model: "sonnet" },
      { runtime: "codex", model: "gpt-5", effort: "high" },
    ]);
    expect(fe.sources.fallback).toBe("project");
  });

  it("lets an agent's fallback replace dispatcher.fallback, and [] turns it off", () => {
    env = makeEnv();
    env.editProjectYaml(withProject("    fallback: [{ model: haiku }]\n", "[{ model: sonnet }]"));
    expect(env.project().agents["fe-member"].fallback).toEqual([{ runtime: "claude-code", model: "haiku" }]);
    expect(env.project().agents["qa-member"].fallback).toEqual([{ runtime: "claude-code", model: "sonnet" }]);
    env.editProjectYaml((t) => t.replace("    fallback: [{ model: haiku }]\n", "    fallback: []\n"));
    expect(env.project().agents["fe-member"].fallback).toEqual([]);
  });

  it("lets the project agent's fallback override the global one", () => {
    env = makeEnv();
    const g = fs.readFileSync(path.join(env.config, "preferences.yaml"), "utf8").replace("  fe-member:", "  fe-member:\n    fallback: [{ model: haiku }]");
    fs.writeFileSync(path.join(env.config, "preferences.yaml"), g);
    const fe = () => env.project().agents["fe-member"];
    expect(fe().fallback).toEqual([{ runtime: "claude-code", model: "haiku" }]);
    expect(fe().sources.fallback).toBe("global");
    env.editProjectYaml(withProject("    fallback: [{ runtime: codex, model: gpt-5 }]\n"));
    expect(fe().fallback).toEqual([{ runtime: "codex", model: "gpt-5" }]);
    expect(fe().sources.fallback).toBe("project");
  });

  it("keeps the agent's runtime when the model does not reveal one", () => {
    env = makeEnv();
    env.editProjectYaml(withProject("    runtime: codex\n    fallback: [{ model: my-custom-model }, { effort: high }]\n"));
    const fe = env.project().agents["fe-member"];
    expect(fe.fallback[0]).toEqual({ runtime: "codex", model: "my-custom-model" });
  });

  it("reports the source of fallback in resolveProjectWithSources", () => {
    env = makeEnv();
    env.editProjectYaml(withProject("", "[{ model: sonnet }]"));
    const { sources } = resolveProjectWithSources(env.home, "demo");
    expect(sources["agents.fe-member.fallback"]).toEqual({ file: path.join(env.config, "projects/demo/project.yaml"), key: "dispatcher.fallback" });
  });

  it("leaves doctor --resolved output unchanged without fallback, and adds it only when set", () => {
    env = makeEnv();
    const flat = flattenResolved(env.project());
    expect(Object.keys(flat).filter((k) => k.includes("fallback"))).toEqual([]);
    env.editProjectYaml(withProject("    fallback: [{ model: haiku }]\n"));
    const withFb = flattenResolved(env.project());
    expect(withFb["agents.fe-member.fallback"]).toEqual([{ runtime: "claude-code", model: "haiku" }]);
    expect(withFb["agents.qa-member.fallback"]).toBeUndefined();
    expect(withFb["dispatcher.fallback_cooldown_sec"]).toBe(300);
  });
});

describe("dispatcher.max_instances (spec 23.4)", () => {
  const withKey = (v: string) => (t: string) => t.replace("dispatcher:\n", `dispatcher:\n  max_instances: ${v}\n`);

  it("is optional: a project.yaml without it loads as before and `doctor --resolved` does not list it", () => {
    env = makeEnv();
    const r = resolveProjectWithSources(env.home, "demo");
    expect(r.project.dispatcher).not.toHaveProperty("max_instances");
    expect(r.project.dispatcher).toEqual(expect.objectContaining({ max_rounds: 0, retry: 2 }));
    expect(Object.keys(r.sources).filter((k) => k.includes("max_instances"))).toEqual([]);
    expect(Object.keys(flattenResolved(r.project)).filter((k) => k.includes("max_instances"))).toEqual([]);
  });

  it("accepts 1..8 and reports the key with its file when written", () => {
    for (const v of ["1", "2", "8"]) {
      env = makeEnv();
      env.editProjectYaml(withKey(v));
      const r = resolveProjectWithSources(env.home, "demo");
      expect(r.project.dispatcher.max_instances).toBe(Number(v));
      expect(r.sources["dispatcher.max_instances"]).toEqual({ file: path.join(env.config, "projects/demo/project.yaml"), key: "dispatcher.max_instances" });
      expect(flattenResolved(r.project)["dispatcher.max_instances"]).toBe(Number(v));
      env.cleanup();
    }
  });

  it("rejects 0, 9, a fraction and a string, naming the key and the file", () => {
    for (const v of ["0", "9", "2.5", '"2"', "-1"]) {
      env = makeEnv();
      env.editProjectYaml(withKey(v));
      expect(() => env.project(), v).toThrow(/dispatcher\.max_instances/);
      expect(() => env.project(), v).toThrow(/project\.yaml/);
      env.cleanup();
    }
  });
});

describe("verify.bind_task", () => {
  it("keeps verify settings when bind_task is true and commands are empty", () => {
    env = makeEnv();
    env.editProjectYaml((t) => `${t}\nverify:\n  bind_task: true\n  commands: []\n`);
    const project = env.project();
    expect(project.verify?.bind_task).toBe(true);
    expect(project.verify?.commands).toEqual([]);
    expect(project.verify?.cross_runtime).toBe(true);
  });

  it("keeps verify settings when cross_runtime is false and commands are empty", () => {
    env = makeEnv();
    env.editProjectYaml((t) => `${t}\nverify:\n  cross_runtime: false\n  commands: []\n`);
    const project = env.project();
    expect(project.verify?.cross_runtime).toBe(false);
    expect(project.verify?.commands).toEqual([]);
  });
});

describe("dispatcher.max_awake", () => {
  const withKey = (v: string) => (t: string) => t.replace("dispatcher:\n", `dispatcher:\n  max_awake: ${v}\n`);

  it("is optional: a project.yaml without it loads as before and doctor --resolved does not list it", () => {
    env = makeEnv();
    const r = resolveProjectWithSources(env.home, "demo");
    expect(r.project.dispatcher).not.toHaveProperty("max_awake");
    expect(Object.keys(r.sources).filter((k) => k.includes("max_awake"))).toEqual([]);
    expect(Object.keys(flattenResolved(r.project)).filter((k) => k.includes("max_awake"))).toEqual([]);
  });

  it("accepts 8 and 16 and reports the key with its file when written", () => {
    for (const v of ["8", "16"]) {
      env = makeEnv();
      env.editProjectYaml(withKey(v));
      const r = resolveProjectWithSources(env.home, "demo");
      expect(r.project.dispatcher.max_awake).toBe(Number(v));
      expect(r.sources["dispatcher.max_awake"]).toEqual({ file: path.join(env.config, "projects/demo/project.yaml"), key: "dispatcher.max_awake" });
      expect(flattenResolved(r.project)["dispatcher.max_awake"]).toBe(Number(v));
      env.cleanup();
    }
  });

  it("rejects 0 and 17, naming dispatcher.max_awake", () => {
    for (const v of ["0", "17"]) {
      env = makeEnv();
      env.editProjectYaml(withKey(v));
      expect(() => env.project(), v).toThrow(/dispatcher\.max_awake/);
      env.cleanup();
    }
  });
});

it("defaults without a dispatcher and keeps verification independent", () => {
  env = makeEnv();
  env.editProjectYaml(t => t.replace(/dispatcher:\n[\s\S]*?\nagents:/, "agents:") +
    "\nverify:\n  commands: [{ name: check, run: 'true' }, { name: unit, run: 'true', timeout_sec: 90 }]\n");
  const p = env.project();
  expect(p.runWakeTimeoutSec).toBe(1800);
  expect(p.dispatcher.wake_timeout_sec).toBe(600);
  expect(p.verify?.commands.map(c => c.timeout_sec)).toEqual([0, 90]);
  env.editProjectYaml(t => t + "dispatcher: { wake_timeout_sec: 0 }\n");
  expect(env.project().verify?.commands.map(c => c.timeout_sec)).toEqual([0, 90]);
});
