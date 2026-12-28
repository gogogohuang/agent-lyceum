import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/index.js";
import { callAgent, callProject, resolveCallAgent } from "../src/call.js";
import { readOnlyPolicy, setOsSandboxForTest } from "../src/policy.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => {
  setOsSandboxForTest(undefined);
  env?.cleanup();
});

const reply = (text: string, extra: Partial<WakeResult> = {}): WakeResult => ({ ok: true, text, exitCode: 0, timedOut: false, ...extra });
const FAIL = (error: string): WakeResult => ({ ok: false, text: "", exitCode: 1, timedOut: false, error, kind: "quota" });

const opts = (invoker: Invoker, over: Partial<Parameters<typeof callAgent>[0]> = {}) => ({
  home: env.home,
  agent: "fe-member",
  task: "what is in this repo?",
  dir: env.repo,
  invoker,
  say: () => {},
  sleep: async () => {},
  ...over,
});

/** What the invoker received, with the machine-specific roots replaced, so it can be compared with a file. */
function seenBy(i: WakeInput, callDir: string): string {
  const swap = (s: string) => {
    let out = s.split(callDir).join("<CALL_DIR>");
    for (const root of [fs.realpathSync(env.root), env.root]) out = out.split(path.join(root, "repo")).join("<REPO>").split(path.join(root, "home")).join("<HOME>");
    return out.replace(/\b\d{8}T\d{6}Z?-[0-9a-f]+\b/g, "<ID>");
  };
  const view = {
    keys: Object.keys(i).sort(),
    agent: { name: i.agent.name, runtime: i.agent.runtime, model: i.agent.model ?? null },
    projectDir: i.project.dir,
    solo: i.project.solo,
    workDir: i.workDir,
    logDir: i.logDir ?? null,
    timeoutSec: i.timeoutSec,
    signal: i.signal ? "set" : "unset",
    sessionId: i.sessionId ?? null,
    workspace: i.workspace ?? null,
    policy: i.policy ?? null,
    systemPrompt: i.systemPrompt,
    userPrompt: i.userPrompt,
  };
  return swap(JSON.stringify(view, null, 2)) + "\n";
}

describe("a call without readOnly", () => {
  it("hands the invoker exactly what it got before readOnly existed (snapshot taken before the change)", async () => {
    env = makeEnv();
    let seen: WakeInput | undefined;
    const r = await callAgent(
      opts(async (i) => {
        seen = i;
        return reply("ok");
      }),
    );
    await expect(seenBy(seen!, r.callDir)).toMatchFileSnapshot("fixtures/call-plain-wakeinput.json");
  });
});

describe("callAgent used", () => {
  const chain = (...entries: string[]) => {
    const f = path.join(env.config, "preferences.yaml");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("  fe-member:", `  fe-member:\n    fallback: [${entries.join(", ")}]`));
  };

  it("is the configured runtime when there is no chain, and has no model when none is set", async () => {
    env = makeEnv();
    const r = await callAgent(opts(async () => reply("ok")));
    expect(r.used).toEqual({ runtime: "claude-code" });
    expect(r.tried).toBeUndefined();
  });

  it("is the backup that succeeded, and tried lists the failed primary", async () => {
    env = makeEnv();
    chain("{ runtime: codex, model: gpt-5 }");
    const r = await callAgent(opts(async (i) => (i.agent.runtime === "claude-code" ? FAIL("quota out") : reply("from codex"))));
    expect(r.ok).toBe(true);
    expect(r.used).toEqual({ runtime: "codex", model: "gpt-5" });
    expect(r.tried).toHaveLength(1);
    expect(r.tried![0]).toMatchObject({ runtime: "claude-code", kind: "quota" });
  });

  it("is the primary when it succeeds even though a chain is configured", async () => {
    env = makeEnv();
    chain("{ runtime: codex, model: gpt-5 }");
    const r = await callAgent(opts(async () => reply("ok")));
    expect(r.used).toEqual({ runtime: "claude-code" });
  });

  it("is absent when every attempt failed", async () => {
    env = makeEnv();
    chain("{ runtime: codex, model: gpt-5 }");
    const r = await callAgent(opts(async () => FAIL("nope")));
    expect(r.ok).toBe(false);
    expect(r.used).toBeUndefined();
  });
});

describe("callAgent usage", () => {
  it("carries the tokens the runtime reported, leaving out what it did not", async () => {
    env = makeEnv();
    const r = await callAgent(opts(async () => reply("ok", { inputTokens: 12, outputTokens: 5, cacheReadTokens: 100 })));
    expect(r.usage).toEqual({ inputTokens: 12, outputTokens: 5, cacheReadTokens: 100 });
  });

  it("is absent when the runtime reported nothing, or only its all-zero placeholder", async () => {
    env = makeEnv();
    expect("usage" in (await callAgent(opts(async () => reply("ok"))))).toBe(false);
    env.cleanup();
    env = makeEnv();
    expect("usage" in (await callAgent(opts(async () => reply("ok", { inputTokens: 0, outputTokens: 0, usageUnreported: true }))))).toBe(false);
  });
});

describe("callAgent readOnly", () => {
  const plain = async (over: Partial<Parameters<typeof callAgent>[0]> = {}) => {
    const seen: WakeInput[] = [];
    const r = await callAgent(
      opts(async (i) => {
        seen.push(i);
        return reply("ok");
      }, over),
    );
    return { seen, r };
  };

  it("gives the invoker a policy under which nothing is writable: not the directory, not memory, not the call's own dirs", async () => {
    env = makeEnv();
    const { seen, r } = await plain({ readOnly: true });
    const pol = seen[0]!.policy!;
    expect(pol).toBeDefined();
    expect(pol.allowDirs).toEqual([]);
    expect(pol.allowFiles).toEqual([]);
    expect(pol.readDirs).toContain(env.repo);
    expect(pol.readDirs).toContain(path.join(env.home, "memory/fe-member"));
    const agent = resolveCallAgent(env.home, "fe-member");
    expect(pol.deny).toContain(agent.agentMd);
    expect(r.ok).toBe(true);
  });

  it("is never wider than readOnlyPolicy: its readable and denied sets are the same", async () => {
    env = makeEnv();
    const { seen, r } = await plain({ readOnly: true });
    const agent = resolveCallAgent(env.home, "fe-member");
    const base = readOnlyPolicy(callProject(env.home, agent, env.repo, r.callDir), agent);
    const pol = seen[0]!.policy!;
    expect(pol.deny).toEqual(base.deny);
    expect(pol.readDirs).toEqual([...new Set([...base.readDirs, ...base.allowDirs])]);
  });

  it("writes no proposal even when the call names a project", async () => {
    env = makeEnv();
    const { seen } = await plain({ readOnly: true, project: "demo" });
    expect(seen[0]!.policy!.allowDirs).toEqual([]);
    expect(seen[0]!.policy!.allowFiles).toEqual([]);
  });

  it("tells the agent it is read-only and where the directory is; the system prompt differs only in the memory rule", async () => {
    env = makeEnv();
    const { seen, r } = await plain({ readOnly: true });
    expect(seen[0]!.userPrompt).toContain(env.repo);
    expect(seen[0]!.userPrompt).toMatch(/read-only/i);
    const base = await plain({});
    const norm = (i: WakeInput, dir: string) => i.systemPrompt.split(dir).join("<CALL_DIR>");
    const keep = "Keep a `MEMORY.md` index in each memory directory (one line per entry, pointing at a file). Its contents are shown in your prompt on every wake-up.\nUse memory only for durable lessons that stay true across tasks; never record task-specific details there.";
    expect(norm(base.seen[0]!, base.r.callDir)).toContain(keep);
    expect(norm(seen[0]!, r.callDir)).toBe(norm(base.seen[0]!, base.r.callDir).replace(keep, "This call is read-only: you may read these memory directories, but write nothing there."));
  });

  it("never tells a read-only agent to write or keep MEMORY.md, in either prompt", async () => {
    env = makeEnv();
    const { seen } = await plain({ readOnly: true });
    for (const p of [seen[0]!.systemPrompt, seen[0]!.userPrompt]) {
      expect(p).not.toMatch(/Keep a `MEMORY\.md`/);
      expect(p).not.toMatch(/create one when/);
    }
    expect(seen[0]!.userPrompt).toContain("(no MEMORY.md)");
  });

  it("keeps the same policy on a backup attempt and reports the backup as used", async () => {
    env = makeEnv();
    const f = path.join(env.config, "preferences.yaml");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("  fe-member:", "  fe-member:\n    fallback: [{ runtime: codex, model: gpt-5 }]"));
    const seen: WakeInput[] = [];
    const r = await callAgent(
      opts(
        async (i) => {
          seen.push(i);
          return seen.length === 1 ? FAIL("quota") : reply("ok");
        },
        { readOnly: true },
      ),
    );
    expect(seen.map((i) => i.agent.runtime)).toEqual(["claude-code", "codex"]);
    expect(seen[1]!.policy).toEqual(seen[0]!.policy);
    expect(r.used).toEqual({ runtime: "codex", model: "gpt-5" });
  });

  it("reports sandbox on when the OS sandbox is there, off when it is not", async () => {
    env = makeEnv();
    setOsSandboxForTest(true);
    expect((await plain({ readOnly: true })).r.sandbox).toBe("on");
    env.cleanup();
    env = makeEnv();
    setOsSandboxForTest(false);
    expect((await plain({ readOnly: true })).r.sandbox).toBe("off");
  });

  it("reports sandbox off when the runtime that answered is cursor, even with an OS sandbox", async () => {
    env = makeEnv();
    setOsSandboxForTest(true);
    const f = path.join(env.config, "preferences.yaml");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("  fe-member:", "  fe-member:\n    fallback: [{ runtime: cursor }]"));
    const r = await callAgent(opts(async (i) => (i.agent.runtime === "cursor" ? reply("ok") : FAIL("quota")), { readOnly: true }));
    expect(r.used).toEqual({ runtime: "cursor" });
    expect(r.sandbox).toBe("off");
  });

  it("reports no sandbox field when no attempt succeeded", async () => {
    env = makeEnv();
    setOsSandboxForTest(true);
    const r = await callAgent(opts(async () => FAIL("quota"), { readOnly: true }));
    expect(r.ok).toBe(false);
    expect("sandbox" in r).toBe(false);
  });

  it("reports no sandbox field without readOnly", async () => {
    env = makeEnv();
    expect("sandbox" in (await plain()).r).toBe(false);
  });
});
