// #290 P1: what the agent reads by itself during a call, as far as the runtime reports it.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import { buildCodexInvocation } from "../src/adapters/codex.js";
import type { Invoker, WakeInput } from "../src/adapters/types.js";
import { readContextCalls } from "../src/context-calls.js";
import { lookupClassifier, lookupObserver } from "../src/context-lookups.js";
import { sha256Of } from "../src/context-manifest.js";
import { runTeam } from "../src/dispatcher.js";
import { retrieveMemoryDefault, setRetrieveMemoryForTest } from "../src/memory-retrieval.js";
import { commonFile, outboxDir } from "../src/policy.js";
import { skillRoots } from "../src/knowledge.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeEnv, plainMemorySnapshot, write, type TestEnv } from "./helpers.js";

const failing = vi.hoisted(() => ({ on: false }));
vi.mock("../src/context-calls.js", async (original) => {
  const real = await original<typeof import("../src/context-calls.js")>();
  return { ...real, wakeSources: (i: Parameters<typeof real.wakeSources>[0]) => {
    if (failing.on) throw new Error("collection broke");
    return real.wakeSources(i);
  } };
});

let env: TestEnv;
beforeEach(() => { env = makeEnv(); });
afterEach(() => {
  failing.on = false;
  setRetrieveMemoryForTest(undefined);
  env.cleanup();
});

function setup() {
  const project = env.project();
  const agent = project.agents["fe-member"]!;
  agent.memory.project = path.join(project.paths.agentsDir, "fe-member", "memory");
  const files = {
    own: path.join(agent.memory.project, "lint.md"),
    other: path.join(project.paths.agentsDir, "qa-member", "memory", "secret.md"),
    domain: path.join(env.home, "domains", "billing", "refunds.md"),
    unsubscribed: path.join(env.home, "domains", "payroll", "pay.md"),
    skill: path.join(project.paths.skillsDir, "audit", "SKILL.md"),
    denied: path.join(project.paths.skillsDir, "hidden", "SKILL.md"),
  };
  project.domains = [{ name: "billing", reviewers: [] }];
  for (const [name, f] of Object.entries(files)) write(f, name === "denied" ? "---\nlyceum: {projects: [elsewhere]}\n---\nhidden body\n" : `${name} text\n`);
  return { project, agent, files };
}
const codexLine = (type: string, command: string, output = "", exit: number | null = 0, id = "i1") =>
  JSON.stringify({ type, item: { id, type: "command_execution", command, aggregated_output: output, exit_code: exit, status: "completed" } });

/** Feed lines through the real Codex adapter. */
function codex(s: ReturnType<typeof setup>, lines: string[]) {
  const observer = lookupObserver(lookupClassifier({ project: s.project, agent: s.agent, extra: [], skillRoots: skillRoots(s.project) }));
  const stream = buildCodexInvocation({ project: s.project, agent: s.agent, workDir: path.join(env.root, "w"), systemPrompt: "s", userPrompt: "u", timeoutSec: 1, observeLookup: observer.observe }).stream!();
  for (const l of lines) stream.line(l);
  return observer.result();
}
const cat = (f: string, output = fs.readFileSync(f, "utf8")) => codexLine("item.completed", `/bin/zsh -lc 'cat ${f}'`, output);

describe("codex", () => {
  it("names the source, version and scope of a file it read whole, and whether it may", () => {
    const s = setup();
    const r = codex(s, Object.values(s.files).map((f) => cat(f)));
    expect(r).toMatchObject({ coverage: "reported", calls: 6, unresolved: 0 });
    const full = (id: string, kind: string, scope: string, text: string, authorized: boolean) => ({ id, kind, scope, version: sha256Of(text), delivery: "full", authorized });
    expect(r.sources).toEqual([
      full("memret:project:lint.md", "memory", "project", "own text", true),
      expect.objectContaining({ id: expect.stringMatching(/^home:.*qa-member\/memory\/secret\.md$/), authorized: false, delivery: "full" }),
      full("domain:billing:refunds", "memory", "domain", "domain text", true),
      full("domain:payroll:pay", "memory", "domain", "unsubscribed text", false),
      full("skill:audit", "skill", "project", "skill text", true),
      expect.objectContaining({ id: "skill:hidden", authorized: false, delivery: "full" }),
    ]);
    expect(JSON.stringify(r)).not.toContain("own text");
  });
  it("records what it was shown when the file has changed since the last wake", () => {
    const s = setup();
    write(s.files.own, "own text, second version\n");
    expect(codex(s, [cat(s.files.own)]).sources[0]!.version).toBe(sha256Of("own text, second version"));
  });
  it.each<[string, (s: ReturnType<typeof setup>) => string]>([
    ["only part of the file came out", (s) => cat(s.files.own, "own")],
    ["the command failed", (s) => codexLine("item.completed", `/bin/zsh -lc 'cat ${s.files.own}'`, "denied", 1)],
  ])("does not claim a version when %s", (_name, line) => {
    const s = setup();
    expect(codex(s, [line(s)])).toMatchObject({ unresolved: 1, sources: [{ id: "memret:project:lint.md", version: null, delivery: "unknown" }] });
  });
  it.each([
    "npm test", "cd ~ && cat notes.md", "cat $FILE", "rg quartz .", "cat lint.md", "python3 read.py",
  ])("counts %j as unresolved: it could have read anything", (command) => {
    expect(codex(setup(), [codexLine("item.completed", `/bin/zsh -lc '${command}'`, "x")])).toMatchObject({ calls: 1, unresolved: 1, sources: [] });
  });
  it("keeps a call unresolved when a known read is only one part of the command", () => {
    const s = setup();
    const r = codex(s, [codexLine("item.completed", `/bin/zsh -lc 'cat ${s.files.own} && node x.js'`, "own text\n")]);
    expect(r).toMatchObject({ unresolved: 1, sources: [{ id: "memret:project:lint.md", delivery: "full" }] });
  });
  it("counts a tool server call, and a command that never finished, as unresolved", () => {
    const s = setup();
    const mcp = JSON.stringify({ type: "item.completed", item: { id: "m", type: "mcp_tool_call", server: "x", tool: "read" } });
    expect(codex(s, [mcp, codexLine("item.started", "/bin/zsh -lc 'cat x'", "", null, "i9")])).toMatchObject({ calls: 2, unresolved: 2 });
    expect(codex(s, [codexLine("item.started", "x"), cat(s.files.own)])).toMatchObject({ calls: 1, unresolved: 0 });
  });
  it("says so when there was nothing", () => {
    expect(codex(setup(), [])).toEqual({ coverage: "reported", calls: 0, unresolved: 0, sources: [] });
  });
});

describe("through a run", () => {
  async function run(use: (i: WakeInput, s: ReturnType<typeof setup>) => void) {
    setRetrieveMemoryForTest((q, a, st, _d, extra, scopes) => retrieveMemoryDefault(q, a, st, { snapshot: plainMemorySnapshot }, extra, scopes));
    const s = setup();
    s.project.pipeline = { enabled: true, maxReviewRounds: 2 };
    write(commonFile(s.project), "Always run the checks.\n");
    const runDir = path.join(s.project.paths.runs, "run-lookups");
    const invoker: Invoker = async (i) => {
      use(i, s);
      write(path.join(outboxDir(i.project, "fe-member"), "d.md"), `---\ntype: done\nsubject: d\noutcome: completed\n---\n\n${FULL_DONE}`);
      return { ok: true, text: "ok", exitCode: 0, timedOut: false };
    };
    await runTeam({ project: s.project, runDir, soloAgent: "fe-member", invoker, log: () => {}, task: prepareTask({ text: "quartz task", cwd: env.root, runDir }) });
    const log = fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return { row: readContextCalls(runDir).rows[0]!, log };
  }
  it("puts a Codex lookup in the call's record, and reports an unauthorized one", async () => {
    const { row, log } = await run((i, s) => {
      const stream = buildCodexInvocation(i).stream!();
      stream.line(cat(s.files.own));
      stream.line(cat(s.files.other));
    });
    expect(row.runtime_lookups).toMatchObject({ coverage: "reported", calls: 2, unresolved: 0, sources: [{ id: "memret:project:lint.md", authorized: true }, { authorized: false }] });
    expect(row).toMatchObject({ verdict: "fail", failed: [{ stage: "lookup" }] });
    expect(log).toContainEqual(expect.objectContaining({ event: "context-unauthorized-lookup" }));
  });
  it("says opaque for a runtime that does not report its reads", async () => {
    const { row } = await run((i) => { buildClaudeInvocation(i).stream!(); });
    expect(row.runtime_lookups).toEqual({ coverage: "opaque", calls: 0, unresolved: 0, sources: [] });
  });
  it("records that the sources could not be collected instead of a pass", async () => {
    failing.on = true;
    const { row } = await run((i) => { buildClaudeInvocation(i); });
    expect(row).toMatchObject({ verdict: "unknown", incomplete: "the sources could not be collected: collection broke", sources: [] });
  });
});
