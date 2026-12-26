// #290 P1: what the agent reads by itself during a call, as far as the runtime reports it.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import { buildCodexInvocation } from "../src/adapters/codex.js";
import type { Invoker, WakeInput } from "../src/adapters/types.js";
import { readContextCalls, type Lookups } from "../src/context-calls.js";
import { lookupClassifier, lookupObserver } from "../src/context-lookups.js";
import { sha256Of } from "../src/context-manifest.js";
import { runTeam } from "../src/dispatcher.js";
import { retrieveMemoryDefault, setRetrieveMemoryForTest } from "../src/memory-retrieval.js";
import { commonFile, outboxDir } from "../src/policy.js";
import { skillRoots } from "../src/knowledge.js";
import { MAX_LINE_BYTES, runInvocation } from "../src/process-runner.js";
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
  agent.memory.project = path.join(project.paths.root, "memory", "fe-member");
  const files = {
    own: path.join(agent.memory.project, "lint.md"),
    other: path.join(project.paths.root, "memory", "qa-member", "secret.md"),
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

const TURN = JSON.stringify({ type: "turn.started" });
const START = [JSON.stringify({ type: "thread.started", thread_id: "t-1" }), TURN];
const DONE = JSON.stringify({ type: "turn.completed", usage: {} });
const whole = (lines: string[]) => [...START, ...lines, DONE];
const input = (s: ReturnType<typeof setup>, observeLookup: WakeInput["observeLookup"]): WakeInput =>
  ({ project: s.project, agent: s.agent, workDir: path.join(env.root, "w"), systemPrompt: "s", userPrompt: "u", timeoutSec: 60, observeLookup });
/** Feed exactly these lines through the real Codex adapter. `code`: how the process ended; "unseen": its end was never reported. */
function raw(s: ReturnType<typeof setup>, lines: string[], code: number | null | "unseen" = 0) {
  const observer = lookupObserver(lookupClassifier({ project: s.project, agent: s.agent, extra: [], skillRoots: skillRoots(s.project) }));
  const stream = buildCodexInvocation(input(s, observer.observe)).stream!();
  for (const l of lines) stream.line(l);
  if (code !== "unseen") stream.finish({ code, stdoutTail: "", stderrTail: "" });
  return observer.result();
}
const codex = (s: ReturnType<typeof setup>, lines: string[]) => raw(s, whole(lines));
const read = (r: Lookups) => r.events.flatMap((e) => e.sources);
const states = (r: Lookups) => r.events.map((e) => e.state);
const cat = (f: string, output = fs.readFileSync(f, "utf8")) => codexLine("item.completed", `/bin/zsh -lc 'cat ${f}'`, output);

describe("codex", () => {
  it("does not transfer skill access through links or extend portable access to references", () => {
    const { project, agent, files } = setup();
    const dir = project.paths.skillsDir;
    const ref = path.join(dir, "audit", "references", "guide.md");
    const denied = path.join(dir, "hidden", "guide.md");
    const alias = path.join(dir, "audit", "guide.md");
    const linked = path.join(dir, "hidden", "references");
    write(ref, "guide");
    write(denied, "private");
    fs.symlinkSync(files.skill, alias);
    fs.symlinkSync(path.dirname(ref), linked, "dir");
    const classify = (portableNames?: string[]) => lookupClassifier({
      project, agent, extra: [], skillRoots: [{ dir, scope: "global", portableNames }],
    });
    const local = classify();
    expect(local(ref)).toMatchObject({ authorized: true });
    expect(local(denied)).toMatchObject({ authorized: false });
    expect(local(path.join(linked, "guide.md"))).toMatchObject({ authorized: false });
    const portable = classify(["audit"]);
    expect(portable(files.skill)).toMatchObject({ authorized: true });
    expect(portable(ref)).toMatchObject({ authorized: false });
    expect(portable(alias)).toMatchObject({ authorized: false });
  });
  it("checks the shadowed copy's own policy for later reference reads", () => {
    const { project, agent } = setup();
    const dir = path.join(env.root, "shared-skills");
    const ref = path.join(dir, "audit", "guide.md");
    write(path.join(dir, "audit", "SKILL.md"), "---\nlyceum: {projects: [elsewhere]}\n---\nprivate");
    write(ref, "private");
    const classify = lookupClassifier({ project, agent, extra: [], skillRoots: [
      { dir: project.paths.skillsDir, scope: "project" }, { dir, scope: "global" },
    ] });
    expect(classify(ref)).toMatchObject({ authorized: false });
  });
  it("names the source, version and scope of a file it read whole, and whether it may", () => {
    const s = setup();
    const r = codex(s, Object.values(s.files).map((f) => cat(f)));
    expect(r).toMatchObject({ coverage: "reported", gaps: [] });
    expect(states(r)).toEqual(Array(6).fill("resolved"));
    const full = (id: string, kind: string, scope: string, text: string, authorized: boolean) => ({ id, kind, scope, version: sha256Of(text), returned: "full", authorized });
    expect(read(r)).toEqual([
      full("memret:project:lint.md", "memory", "project", "own text", true),
      expect.objectContaining({ id: expect.stringMatching(/^home:.*memory\/qa-member\/secret\.md$/), authorized: false, returned: "full" }),
      full("domain:billing:refunds", "memory", "domain", "domain text", true),
      full("domain:payroll:pay", "memory", "domain", "unsubscribed text", false),
      full("skill:audit", "skill", "project", "skill text", true),
      expect.objectContaining({ id: "skill:hidden", authorized: false, returned: "full" }),
    ]);
    expect(JSON.stringify(r)).not.toContain("own text");
  });
  it("records what it was shown when the file has changed since the last wake", () => {
    const s = setup();
    write(s.files.own, "own text, second version\n");
    expect(read(codex(s, [cat(s.files.own)]))[0]!.version).toBe(sha256Of("own text, second version"));
  });
  it.each<[string, (s: ReturnType<typeof setup>) => string]>([
    ["only part of the file came out", (s) => cat(s.files.own, "own")],
    ["the command failed", (s) => codexLine("item.completed", `/bin/zsh -lc 'cat ${s.files.own}'`, "denied", 1)],
  ])("does not claim a version when %s", (_name, line) => {
    const s = setup();
    expect(codex(s, [line(s)]).events).toMatchObject([{ state: "unresolved", sources: [{ id: "memret:project:lint.md", version: null, returned: "unknown" }] }]);
  });
  it.each([
    "npm test", "cd ~ && cat notes.md", "cat $FILE", "rg quartz .", "cat lint.md", "python3 read.py",
  ])("counts %j as unresolved: it could have read anything", (command) => {
    expect(codex(setup(), [codexLine("item.completed", `/bin/zsh -lc '${command}'`, "x")]).events).toMatchObject([{ state: "unresolved", sources: [] }]);
  });
  it("keeps a call unresolved when a known read is only one part of the command", () => {
    const s = setup();
    const r = codex(s, [codexLine("item.completed", `/bin/zsh -lc 'cat ${s.files.own} && node x.js'`, "own text\n")]);
    expect(r.events).toMatchObject([{ state: "unresolved", sources: [{ id: "memret:project:lint.md", returned: "full" }] }]);
  });
  it("does not resolve a tool server call or a command that never finished", () => {
    const s = setup();
    const mcp = JSON.stringify({ type: "item.completed", item: { id: "m", type: "mcp_tool_call", server: "x", tool: "read" } });
    expect(states(codex(s, [mcp, codexLine("item.started", "/bin/zsh -lc 'cat x'", "", null, "i9")]))).toEqual(["unresolved", "unfinished"]);
    expect(states(codex(s, [codexLine("item.started", "x"), cat(s.files.own)]))).toEqual(["resolved"]);
  });
  it("says so when there was nothing", () => {
    expect(codex(setup(), [])).toEqual({ coverage: "reported", gaps: [], events: [] });
  });
  it("keeps every lookup apart, in order, tied to its item, thread and turn, and never claims the next model request had it", () => {
    const s = setup();
    const item = (type: string, id: string, out = "") => codexLine(type, `/bin/zsh -lc 'cat ${s.files.own}'`, out, 0, id);
    const r = raw(s, [
      ...START, item("item.started", "a"), item("item.started", "b"), item("item.completed", "b", "own text\n"), item("item.completed", "a", "own"), DONE,
      TURN, item("item.completed", "a", "own text\n"), DONE, // an id used again is another call
    ]);
    expect(r.coverage).toBe("reported");
    expect(r.events.map((e) => [e.item, e.thread, e.turn, e.started, e.completed, e.state, e.next_request])).toEqual([
      ["a", "t-1", 1, 1, 4, "unresolved", "unknown"],
      ["b", "t-1", 1, 2, 3, "resolved", "unknown"],
      ["a", "t-1", 2, null, 5, "resolved", "unknown"],
    ]);
    expect(read(r)).toHaveLength(3); // one file, three lookups
  });
  it("records a tool call that reads nothing: the model is asked again after it", () => {
    const edit = JSON.stringify({ type: "item.completed", item: { id: "f", type: "file_change", changes: [] } });
    expect(codex(setup(), [edit]).events).toEqual([expect.objectContaining({ tool: "file_change", state: "resolved", sources: [] })]);
  });
  it.each<[string, string[], number | null | "unseen", Lookups["coverage"]]>([
    ["nothing was printed", [], 0, "opaque"],
    ["there was only unreadable output", ["Codex says hi"], 0, "opaque"],
    ["the event format is unknown", [JSON.stringify({ event: "x" }), JSON.stringify({ type: "tool.v2" })], 0, "opaque"],
    ["a line cannot be parsed", whole(['{"type":"item.comp']), 0, "partial"],
    ["one event is of an unknown kind", whole([JSON.stringify({ type: "tool.v2" })]), 0, "partial"],
    ["an item has no kind", whole([JSON.stringify({ type: "item.completed", item: { id: "x" } })]), 0, "partial"],
    ["the turn never ended", START, 0, "partial"],
    ["the turn failed", [...START, JSON.stringify({ type: "turn.failed", error: {} })], 1, "partial"],
    ["the process was killed", whole([]), null, "partial"],
    ["its end was not seen (timeout, cancel)", whole([]), "unseen", "partial"],
  ])("does not claim to have seen every lookup when %s", (_name, lines, code, coverage) => {
    const r = raw(setup(), lines, code);
    expect(r.coverage).toBe(coverage);
    expect(r.gaps.length).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain("says hi");
  });
  it("treats a line too long to keep as a gap", async () => {
    const observer = lookupObserver(() => null);
    const inv = buildCodexInvocation(input(setup(), observer.observe));
    const script = `const o = (x) => process.stdout.write(x + "\\n"); ${JSON.stringify(START)}.forEach(o); o("x".repeat(${MAX_LINE_BYTES + 1024 * 1024})); o(${JSON.stringify(DONE)});`;
    await runInvocation({ ...inv, cmd: process.execPath, args: ["-e", script], cwd: env.root }, { timeoutSec: 60, logDir: path.join(env.root, "logs") });
    expect(observer.result()).toMatchObject({ coverage: "partial", gaps: [expect.stringContaining("too long")] });
  }, 60_000);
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
  it("puts each Codex lookup in the call's record, and reports an unauthorized one once", async () => {
    const { row, log } = await run((i, s) => {
      const stream = buildCodexInvocation(i).stream!();
      for (const l of whole([cat(s.files.own), cat(s.files.other), cat(s.files.other)])) stream.line(l);
      stream.finish({ code: 0, stdoutTail: "", stderrTail: "" });
    });
    expect(row.runtime_lookups).toMatchObject({ coverage: "reported", events: [
      { sources: [{ id: "memret:project:lint.md", authorized: true }] }, { sources: [{ authorized: false }] }, { sources: [{ authorized: false }] },
    ] });
    expect(row).toMatchObject({ verdict: "fail", failed: [{ stage: "lookup" }] });
    expect(row.failed).toHaveLength(1);
    expect(log).toContainEqual(expect.objectContaining({ event: "context-unauthorized-lookup" }));
  });
  it("says opaque for a runtime that does not report its reads", async () => {
    const { row } = await run((i) => { buildClaudeInvocation(i).stream!(); });
    expect(row.runtime_lookups).toEqual({ coverage: "opaque", gaps: ["the runtime reported no events"], events: [] });
  });
  it("records that the sources could not be collected instead of a pass", async () => {
    failing.on = true;
    const { row } = await run((i) => { buildClaudeInvocation(i); });
    expect(row).toMatchObject({ verdict: "unknown", incomplete: "the sources could not be collected: collection broke",
      sources: [{ id: "handoff:recovery", kind: "handoff", required: true, sent: "full" }] });
  });
});

it("AC36 never opens a denied reference to check a failed command", () => {
  const file = path.join(setup().project.paths.skillsDir, "hidden", "guide.md");
  write(file, "private fixture");
  const observer = lookupObserver(() => ({ id: "skill:hidden:guide.md", kind: "skill", scope: "project", authorized: false }));
  const open = vi.spyOn(fs, "openSync");
  try {
    observer.observe({ type: "completed", id: "lookup", tool: "command_execution", command: "cat " + file, output: "", exit: 1 });
    expect(open.mock.calls.some(([p]) => p === file)).toBe(false);
    expect(observer.result().events[0]?.sources).toMatchObject([{ authorized: false, returned: "unknown", version: null }]);
  } finally {
    open.mockRestore();
  }
});
