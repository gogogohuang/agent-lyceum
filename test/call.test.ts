import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/index.js";
import { callAgent, callProject, callsDir, resolveCallAgent } from "../src/call.js";
import { ConfigError } from "../src/config.js";
import { buildClaudeSettings } from "../src/adapters/claude.js";
import { buildCodexInvocation } from "../src/adapters/codex.js";
import { listRunLocks } from "../src/project-lock.js";
import { writePolicy } from "../src/policy.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const reply = (text: string): WakeResult => ({ ok: true, text, exitCode: 0, timedOut: false });
const CANCELLED: WakeResult = { ok: false, text: "", exitCode: null, timedOut: false, cancelled: true };
const FAIL: WakeResult = { ok: false, text: "", exitCode: 1, timedOut: false, error: "boom" };

const opts = (invoker: Invoker, over: Partial<Parameters<typeof callAgent>[0]> = {}) => ({
  home: env.home,
  agent: "fe-member",
  task: "what is in this repo?",
  dir: env.repo,
  invoker,
  say: () => {},
  ...over,
});

describe("resolveCallAgent", () => {
  it("resolves a global agent: global persona and global memory only, no mail, no ask", () => {
    env = makeEnv();
    const a = resolveCallAgent(env.home, "fe-member");
    expect(a.agentMd).toBe(path.join(env.config, "agents/fe-member/AGENT.md"));
    expect(a.memory).toEqual({ global: path.join(env.home, "memory/fe-member") });
    expect([a.canMessage, a.canAskUser, a.canEditAgentMd, a.resume]).toEqual([[], false, false, false]);
  });

  it("falls back to <home>/agents/<name>/memory when team.yaml sets no memory", () => {
    env = makeEnv();
    write(path.join(env.config, "agents/pm/AGENT.md"), "# pm\n");
    fs.appendFileSync(path.join(env.config, "preferences.yaml"), "  pm:\n    runtime: claude-code\n");
    expect(resolveCallAgent(env.home, "pm").memory).toEqual({ global: path.join(env.home, "memory/pm") });
  });

  it("lists the global agents when the name is not one of them", () => {
    env = makeEnv();
    expect(() => resolveCallAgent(env.home, "nobody")).toThrow(ConfigError);
    expect(() => resolveCallAgent(env.home, "nobody")).toThrow(/lead, fe-member, qa-member/);
  });

  it("refuses an agent without a runtime", () => {
    env = makeEnv();
    write(path.join(env.config, "agents/pm/AGENT.md"), "# pm\n");
    fs.appendFileSync(path.join(env.config, "preferences.yaml"), "  pm: {}\n");
    expect(() => resolveCallAgent(env.home, "pm")).toThrow(/no runtime/);
  });
});

describe("what a call may write", () => {
  it("is the working directory and the agent's own global memory and call agent dir, with no outbox, no shared/common and no global AGENT.md", () => {
    env = makeEnv();
    const agent = resolveCallAgent(env.home, "fe-member");
    const project = callProject(env.home, agent, env.repo, path.join(callsDir(env.home), "c1"));
    const pol = writePolicy(project, agent);
    expect(project.dir).toBe(env.repo);
    expect(pol.allowDirs).toEqual([
      path.join(env.home, "memory/fe-member"),
    ]);
    expect(pol.allowFiles).toEqual([]);
    expect(pol.deny).toContain(agent.agentMd);
    expect(pol.deny).toContain(path.join(env.config, "preferences.yaml"));
  });

  it("lets the sandbox write only the working directory, the agent's own memory and the call's own agent dir, never shared/common, the home or another agent's files", () => {
    env = makeEnv();
    const agent = resolveCallAgent(env.home, "fe-member");
    const project = callProject(env.home, agent, env.repo, path.join(callsDir(env.home), "c1"));
    const sandbox = buildClaudeSettings(project, agent).sandbox as { filesystem: { allowWrite: string[] } };
    expect(sandbox.filesystem.allowWrite).toEqual([
      env.repo,
      path.join(env.home, "memory/fe-member"),
    ]);
  });
});

describe("callAgent", () => {
  it("wakes the agent once in the directory and keeps the task, the log dir and the answer", async () => {
    env = makeEnv();
    let seen: WakeInput | undefined;
    const r = await callAgent(opts(async (i) => {
      seen = i;
      return reply("it is a demo repo");
    }));
    expect(r).toMatchObject({ ok: true, cancelled: false, text: "it is a demo repo", reverted: [] });
    expect(seen!.project.dir).toBe(env.repo);
    expect(seen!.systemPrompt).toMatch(/working alone/);
    expect(seen!.systemPrompt).not.toMatch(/type: done/);
    expect(seen!.userPrompt).toMatch(/what is in this repo\?/);
    expect(fs.readFileSync(path.join(r.callDir, "task.md"), "utf8")).toBe("what is in this repo?");
    expect(fs.readFileSync(path.join(r.callDir, "result.md"), "utf8")).toMatch(/it is a demo repo/);
    expect(path.dirname(r.callDir)).toBe(callsDir(env.home));
    expect(listRunLocks(env.project().paths.root)).toEqual([]);
  });

  it("creates the global memory directory the agent is told about", async () => {
    env = makeEnv();
    await callAgent(opts(async () => reply("ok")));
    expect(fs.statSync(path.join(env.home, "memory/fe-member")).isDirectory()).toBe(true);
  });

  it("reports a failed wake-up and writes the error to result.md", async () => {
    env = makeEnv();
    const r = await callAgent(opts(async () => FAIL));
    expect(r).toMatchObject({ ok: false, cancelled: false, error: "boom" });
    expect(fs.readFileSync(path.join(r.callDir, "result.md"), "utf8")).toMatch(/boom/);
  });

  it("reports a cancelled call as cancelled, not failed", async () => {
    env = makeEnv();
    const ac = new AbortController();
    const r = await callAgent(opts((i) => new Promise((resolve) => {
      setTimeout(() => ac.abort(), 10);
      i.signal!.addEventListener("abort", () => resolve(CANCELLED));
    }), { signal: ac.signal }));
    expect(r).toMatchObject({ ok: false, cancelled: true });
  });

  it("puts back an AGENT.md the agent changed and says so", async () => {
    env = makeEnv();
    const md = path.join(env.config, "agents/fe-member/AGENT.md");
    const before = fs.readFileSync(md, "utf8");
    const r = await callAgent(opts(async () => {
      fs.writeFileSync(md, "# hijacked\n");
      return reply("done");
    }));
    expect(fs.readFileSync(md, "utf8")).toBe(before);
    expect(r.reverted).toEqual([md]);
  });

  it("refuses a working directory that is the home, inside it or above it, before writing anything", async () => {
    env = makeEnv();
    let called = false;
    const inv: Invoker = async () => {
      called = true;
      return reply("x");
    };
    for (const dir of [env.home, path.join(env.home, "projects"), env.root]) {
      await expect(callAgent(opts(inv, { dir }))).rejects.toThrow(/neither inside nor above/);
    }
    await expect(callAgent(opts(inv, { dir: env.home }))).rejects.toThrow(env.home);
    expect(called).toBe(false);
    expect(fs.existsSync(callsDir(env.home))).toBe(false);
  });

  it("refuses a missing directory, an empty task and an unknown agent before writing anything", async () => {
    env = makeEnv();
    const never: Invoker = async () => {
      throw new Error("must not be woken");
    };
    await expect(callAgent(opts(never, { dir: path.join(env.root, "nope") }))).rejects.toThrow(/Working directory not found/);
    await expect(callAgent(opts(never, { task: "  " }))).rejects.toThrow(/No task/);
    await expect(callAgent(opts(never, { agent: "nobody" }))).rejects.toThrow(ConfigError);
    expect(fs.existsSync(callsDir(env.home))).toBe(false);
  });
});

describe("callAgent with a fallback chain", () => {
  const chain = (...entries: string[]) => {
    const f = path.join(env.config, "preferences.yaml");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("  fe-member:", `  fe-member:\n    fallback: [${entries.join(", ")}]`));
  };
  const fail = (kind: WakeResult["kind"], error = `${kind} error`): WakeResult => ({ ok: false, text: "", exitCode: 1, timedOut: false, error, kind });
  const noSleep = async () => {};
  const run = (invoker: Invoker, over: Partial<Parameters<typeof callAgent>[0]> = {}) => callAgent(opts(invoker, { sleep: noSleep, ...over }));

  it("switches to the backup on rate_limit and writes a normal result.md", async () => {
    env = makeEnv();
    chain("{ model: haiku }");
    const seen: Array<{ model?: string; runtime?: string }> = [];
    const said: string[] = [];
    const r = await run(async (i) => {
      seen.push({ runtime: i.agent.runtime, model: i.agent.model });
      return seen.length === 1 ? fail("rate_limit") : reply("from backup");
    }, { say: (l) => said.push(l) });
    expect(r).toMatchObject({ ok: true, text: "from backup" });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ runtime: "claude-code", model: "haiku" });
    expect(fs.readFileSync(path.join(r.callDir, "result.md"), "utf8")).toBe("from backup\n");
    expect(said).toContain("  fe-member falling back to claude-code/haiku (rate_limit)");
  });

  it("runs a codex backup of a claude-code agent with allow_web unset with web search disabled", async () => {
    env = makeEnv();
    chain("{ runtime: codex, model: gpt-5 }");
    const args: string[][] = [];
    const r = await run(async (i) => {
      if (i.agent.runtime !== "codex") return fail("rate_limit");
      args.push(buildCodexInvocation(i).args);
      return reply("from codex");
    });
    expect(r.ok).toBe(true);
    expect(args).toHaveLength(1);
    expect(args[0]).toContain('web_search="disabled"');
  });

  it("gives each backup its own log directory, keeping the primary's log/ as it was", async () => {
    env = makeEnv();
    chain("{ model: haiku }", "{ model: sonnet }");
    const dirs: string[] = [];
    const r = await run(async (i) => {
      dirs.push(i.logDir!);
      return dirs.length < 3 ? fail("rate_limit") : reply("ok");
    });
    expect(r.ok).toBe(true);
    expect(dirs).toEqual([path.join(r.callDir, "log"), path.join(r.callDir, "log", "fallback-1"), path.join(r.callDir, "log", "fallback-2")]);
  });

  it("keeps a single log/ without a chain", async () => {
    env = makeEnv();
    const dirs: string[] = [];
    const r = await run(async (i) => {
      dirs.push(i.logDir!);
      return reply("ok");
    });
    expect(dirs).toEqual([path.join(r.callDir, "log")]);
  });

  it("switches on a timeout without retrying the same model", async () => {
    env = makeEnv();
    chain("{ model: haiku }");
    const models: Array<string | undefined> = [];
    const r = await run(async (i) => {
      models.push(i.agent.model);
      return models.length === 1 ? fail("timeout") : reply("ok");
    });
    expect(r.ok).toBe(true);
    expect(models).toHaveLength(2);
    expect(models[1]).toBe("haiku");
  });

  it("does not switch on auth or unknown", async () => {
    for (const kind of ["auth", "unknown"] as const) {
      env = makeEnv();
      chain("{ model: haiku }");
      let calls = 0;
      const r = await run(async () => {
        calls++;
        return fail(kind, "nope");
      });
      expect(calls).toBe(1);
      expect(r).toMatchObject({ ok: false, error: "nope" });
      env.cleanup();
    }
  });

  it("lists every tried model in result.md when all fail, and keeps the last error", async () => {
    env = makeEnv();
    chain("{ model: haiku }");
    let n = 0;
    const r = await run(async () => fail(++n === 1 ? "rate_limit" : "timeout", `err${n}`));
    expect(r).toMatchObject({ ok: false, error: "err2" });
    const md = fs.readFileSync(path.join(r.callDir, "result.md"), "utf8");
    expect(md.startsWith("# Call failed\n\nerr2\n")).toBe(true);
    expect(md).toMatch(/claude-code.*rate_limit.*err1/);
    expect(md).toMatch(/claude-code\/haiku.*timeout.*err2/);
    expect(md.indexOf("err1")).toBeLessThan(md.lastIndexOf("err2"));
  });

  it("is unchanged without a chain: one invocation, the exact failure text", async () => {
    env = makeEnv();
    let calls = 0;
    const said: string[] = [];
    const r = await run(async () => {
      calls++;
      return fail("rate_limit", "boom");
    }, { say: (l) => said.push(l) });
    expect(calls).toBe(1);
    expect(fs.readFileSync(path.join(r.callDir, "result.md"), "utf8")).toBe("# Call failed\n\nboom\n");
    expect(said.filter((l) => /falling back/.test(l))).toEqual([]);
  });

  it("turns a thrown invoker into a failed attempt and still switches nothing on unknown", async () => {
    env = makeEnv();
    chain("{ model: haiku }");
    const r = await run(async () => {
      throw new Error("kaboom");
    });
    expect(r).toMatchObject({ ok: false, error: "kaboom" });
  });

  it("stops on cancel without switching", async () => {
    env = makeEnv();
    chain("{ model: haiku }");
    const ac = new AbortController();
    let calls = 0;
    const r = await run((i) => new Promise((resolve) => {
      calls++;
      setTimeout(() => ac.abort(), 10);
      i.signal!.addEventListener("abort", () => resolve(CANCELLED));
    }), { signal: ac.signal });
    expect(calls).toBe(1);
    expect(r).toMatchObject({ ok: false, cancelled: true });
    expect(fs.readFileSync(path.join(r.callDir, "result.md"), "utf8")).toMatch(/^# Call cancelled/);
  });
});

describe("one call per agent at a time", () => {
  it("rejects a second call to the same agent while the first runs, and allows another agent", async () => {
    env = makeEnv();
    let release!: () => void;
    const first = callAgent(opts((_i) => new Promise((resolve) => {
      release = () => resolve(reply("first"));
    })));
    await new Promise((r) => setTimeout(r, 50));
    await expect(callAgent(opts(async () => reply("second")))).rejects.toThrow(/already being called/);
    const other = await callAgent(opts(async () => reply("other"), { agent: "qa-member" }));
    expect(other.ok).toBe(true);
    release();
    expect((await first).text).toBe("first");
    // the lock is gone afterwards
    expect((await callAgent(opts(async () => reply("third")))).text).toBe("third");
  });

  it("takes over a lock whose process is gone", async () => {
    env = makeEnv();
    write(path.join(callsDir(env.home), ".lock-fe-member"), JSON.stringify({ pid: 2 ** 31 - 2, call_id: "old" }));
    expect((await callAgent(opts(async () => reply("ok")))).ok).toBe(true);
  });

  it("treats an unreadable lock file as stale", async () => {
    env = makeEnv();
    write(path.join(callsDir(env.home), ".lock-fe-member"), "not json");
    expect((await callAgent(opts(async () => reply("ok")))).ok).toBe(true);
  });
});

it.each([undefined, 0, 45, 600, 1800])("call -p uses the project timeout %s while standalone stays at 600", async value => {
  env = makeEnv();
  env.editProjectYaml(t => t.replace("  wake_timeout_sec: 600\n", value === undefined ? "" : `  wake_timeout_sec: ${value}\n`));
  const seen: number[] = [];
  const invoke: Invoker = async i => {
    seen.push(i.timeoutSec);
    return reply("ok");
  };
  await callAgent(opts(invoke, { project: "demo" }));
  await callAgent(opts(invoke));
  expect(seen).toEqual([value ?? 600, 600]);
});
