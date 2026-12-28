import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import { codexContext } from "../src/adapters/codex-context.js";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/index.js";
import type { ResolvedProject } from "../src/config.js";
import { runTeam } from "../src/dispatcher.js";
import { deliverOnce, listUnread } from "../src/mailbox.js";
import { RouteJournal } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { bindRunProject, loadRunState, saveRunState } from "../src/run-store.js";
import * as checkpoints from "../src/session-checkpoint.js";
import { contextFull, handoffPrompt, parseAllowWakes, planSession, shownExcerpt, type MailSession } from "../src/session-continuity.js";
import { formatRunDetail } from "../src/status.js";
import { prepareTask } from "../src/task.js";
import { validateProject } from "../src/validate.js";
import { FULL_DONE, initGitRepo, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv | undefined;
afterEach(() => {
  env?.cleanup();
  env = undefined;
});

const FE = "fe-member";
const WINDOW = 1_000_000;
const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false, contextTokens: 200_000, contextWindow: WINDOW };
const send = (i: WakeInput, to: string, subject: string, type = "reply", extra = "") =>
  write(
    path.join(outboxDir(i.project, i.agent.name), `${subject.replace(/\W+/g, "-")}.md`),
    `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}${extra}---\n\n${type === "done" ? FULL_DONE : withSections(type, `body of ${subject}`)}\n`,
  );

interface Call { agent: string; sessionId?: string; prompt: string; model?: string }
interface Options {
  taskText?: string;
  jobs?: number;
  finalSteps?: string;
  edit?: (p: ResolvedProject) => void;
  yaml?: (t: string) => string;
  /** Answer of the member's n-th call (0-based); undefined = the normal reply. */
  member?: (n: number, i: WakeInput) => Partial<WakeResult> | undefined;
  lead?: (n: number, i: WakeInput) => Partial<WakeResult> | undefined;
  /** Extra frontmatter lines of the n-th job (1-based). */
  jobExtra?: (n: number) => string;
  signal?: AbortSignal;
  git?: boolean;
}

/** The lead sends `jobs` tasks one after another; every wake reports a session of its own unless it resumed one. */
async function team(o: Options = {}) {
  env = makeEnv();
  if (o.git) initGitRepo(env.repo);
  if (o.yaml) env.editProjectYaml(o.yaml);
  const load = () => {
    const p = env!.project();
    o.edit?.(p);
    return p;
  };
  const project = load();
  const runDir = path.join(project.paths.runs, "run-a");
  const task = prepareTask({ text: o.taskText ?? "Build the thing. Never touch prod.", cwd: env.root, runDir });
  const calls: Call[] = [];
  const count: Record<string, number> = {};
  let replies = 0;
  let sent = 0;
  const jobs = o.jobs ?? 3;
  const invoker: Invoker = async (i) => {
    const a = i.agent.name;
    const n = count[a] ?? 0;
    count[a] = n + 1;
    calls.push({ agent: a, sessionId: i.sessionId, prompt: i.userPrompt, model: i.agent.model });
    const own = i.sessionId ?? `${a}-s${n}`;
    const custom = a === "lead" ? o.lead?.(n, i) : o.member?.(n, i);
    if (custom && custom.ok === false) return { ...OK, exitCode: 1, contextTokens: undefined, contextWindow: undefined, ...custom };
    if (a === "lead") {
      if (sent > replies) return { ...OK, sessionId: own, ...custom };
      if (sent < jobs) send(i, FE, `job ${++sent}`, "task", o.jobExtra?.(sent));
      else {
        send(i, "lead", "shipped", "done");
        if (o.finalSteps) fs.appendFileSync(path.join(outboxDir(i.project, a), "shipped.md"), o.finalSteps);
      }
    } else send(i, "lead", `reply ${++replies}`);
    return { ...OK, sessionId: own, ...custom };
  };
  const lines: string[] = [];
  const base = { runDir, invoker, ...(o.signal ? { signal: o.signal } : {}), log: (l: string) => lines.push(l), sleep: async () => {} };
  const s = await runTeam({ ...base, project, task });
  const resume = (extra: Partial<Parameters<typeof runTeam>[0]> = {}) => runTeam({ ...base, project: load(), resume: loadRunState(runDir), ...extra });
  const of = (a: string) => calls.filter((c) => c.agent === a);
  return { s, calls, of, runDir, resume, lines, bound: () => bindRunProject(load(), runDir, "run"), state: () => loadRunState(runDir) };
}
const ids = (c: Call[]) => c.map((x) => x.sessionId);
const events = (runDir: string, event: string) =>
  fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.event === event);
const member = (fn: (a: ResolvedProject["agents"][string]) => void) => (p: ResolvedProject) => fn(p.agents[FE]!);

describe("resume_across_mail setting (#376)", () => {
  it("is on by default and project.yaml overrides team.yaml", () => {
    env = makeEnv();
    expect(env.project().agents[FE]!.resumeAcrossMail).toBe(true);
    env.editProjectYaml((t) => t.replace(`  ${FE}:\n`, `  ${FE}:\n    resume_across_mail: false\n`));
    expect(env.project().agents[FE]).toMatchObject({ resumeAcrossMail: false, resume: false });
  });

  it("warns when it is set to true where it has no effect", () => {
    env = makeEnv();
    const p = env.project();
    Object.assign(p.agents[FE]!, { runtime: "cursor", model: "auto", sources: { ...p.agents[FE]!.sources, resume_across_mail: "project" } });
    expect(validateProject(p).issues.map((i) => i.message).join("\n")).toMatch(/resume_across_mail/);
  });
});

describe("context use of the last model call", () => {
  it("the limit is 60% of the window, inclusive", () => {
    expect(contextFull(200_000, WINDOW)).toBe(false);
    expect(contextFull(599_999, WINDOW)).toBe(false);
    expect(contextFull(600_000, WINDOW)).toBe(true);
  });

  const claude = (events: unknown) => {
    env = makeEnv();
    const project = env.project();
    const inv = buildClaudeInvocation({ project, agent: project.agents[FE]!, workDir: path.join(env.root, "w"), systemPrompt: "", userPrompt: "", timeoutSec: 1 });
    return inv.parse({ stdout: JSON.stringify(events), stderr: "", code: 0 });
  };
  const call = (n: number) => ({ input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: n, output_tokens: 5 });
  const assistant = (n: number, parent: string | null = null, model = "claude-opus-5-6") => ({ type: "assistant", parent_tool_use_id: parent, message: { model, usage: call(n) } });
  const result = (extra: object) => ({ type: "result", result: "ok", session_id: "S", is_error: false, usage: { ...call(90_000), iterations: [{ ...call(33_000), type: "message" }] }, ...extra });
  const usage = (contextWindow: number) => ({ contextWindow });

  it("Claude: reads the last main-thread call, not the invocation total, and that model's window", () => {
    const r = claude([assistant(20_000), assistant(33_000), assistant(1, "tool", "claude-haiku-5-5"), result({ modelUsage: { "claude-haiku-5-5": usage(200_000), "claude-opus-5-6[1m]": usage(WINDOW) } })]);
    expect(r.reportedModel).toBeNull();
    expect(r).toMatchObject({ contextTokens: 33_107, contextWindow: WINDOW, cacheReadTokens: 90_000 });
  });

  it("attributes Claude usage only to a single matching runtime model", () => {
    const single = result({ modelUsage: { "claude-opus-5-6[1m]": usage(WINDOW) } });
    expect(claude([assistant(15), single]).reportedModel).toBe("claude-opus-5-6");
    expect(claude([assistant(15, null, "other"), single]).reportedModel).toBeNull();
    expect(claude(result({ modelUsage: { "private/path": usage(WINDOW) } })).reportedModel).toBeNull();
    expect(claude(result({})).reportedModel).toBeUndefined();
  });

  it("attributes Codex usage only to current turn metadata, excluding stale and conflicting names", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
    try {
      const id = "01a29bdc-94f6-7a32-9d33-378a596db9e7";
      const file = path.join(home, "sessions/2026/12/22", `rollout-x-${id}.jsonl`);
      const turn = (time: number, model: string) => JSON.stringify({type:"turn_context",timestamp:new Date(time).toISOString(),payload:{model}});
      const count = JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{last_token_usage:{total_tokens:123},model_context_window:10000}}});
      const probe = (...events: string[]) => {
        write(file, [...events,count].join("\n"));
        return codexContext(id,home,100).reportedModel;
      };
      const compact = (time: number) => JSON.stringify({ type: "compacted", timestamp: new Date(time).toISOString() });
      probe(compact(99));
      expect(codexContext(id, home, 100).contextCompacted).toBeUndefined();
      probe(compact(101));
      expect(codexContext(id, home, 100).contextCompacted).toBe(true);
      expect(probe(turn(99,"stale"))).toBeUndefined();
      expect(probe(turn(99,"stale"),turn(100,"gpt-6.3-astra"))).toBe("gpt-6.3-astra");
      expect(probe(turn(101,"a"),turn(102,"b"))).toBeNull();
      expect(probe(turn(102,"private/path"))).toBeNull();
    } finally {
      fs.rmSync(home, {recursive:true,force:true});
    }
  });

  it("Claude: unknown stays absent when the window cannot be matched", () => {
    const r = claude([assistant(33_000), result({ modelUsage: { a: usage(1), b: usage(2) } })]);
    expect(r.contextTokens).toBe(33_107);
    expect(r.contextWindow).toBeUndefined();
    expect(claude(result({ usage: undefined })).contextTokens).toBeUndefined();
  });

  it("Codex: reads the last token_count of the thread's rollout file", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
    try {
      const id = "01a29bdc-94f6-7a32-9d33-378a596db9e7";
      const row = (total: number, window: number) =>
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 999_999 }, last_token_usage: { input_tokens: total - 5, output_tokens: 5, total_tokens: total }, model_context_window: window } } });
      write(path.join(home, "sessions/2026/12/22", `rollout-2026-12-22T11-47-34-${id}.jsonl`), `${row(10, 258_400)}\n${row(24_976, 258_400)}\n{"type":"event_msg","payload":{"type":"task_complete"}}\n`);
      expect(codexContext(id, home)).toEqual({ contextTokens: 24_976, contextWindow: 258_400 });
      fs.appendFileSync(path.join(home, "sessions/2026/12/22", `rollout-2026-12-22T11-47-34-${id}.jsonl`), `${JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 200_000 } } } })}\n`);
      expect(codexContext(id, home), "an incomplete last count is unknown, not the one before it").toEqual({});
      expect(codexContext("01a29bdc-94f6-7a32-9d33-000000000000", home)).toEqual({});
      expect(codexContext("../../etc", home)).toEqual({});
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe.each(["claude-code", "codex"] as const)("continuing a session across mail on %s", (runtime) => {
  const on = (more: Options = {}): Options => ({
    ...more,
    edit: (p) => {
      for (const a of Object.values(p.agents)) a.runtime = runtime;
      more.edit?.(p);
    },
  });

  it("lead and member each continue their own session, one logical wake per mail, no exception needed", async () => {
    const r = await team(on());
    expect(r.s.endReason).toBe("done");
    expect(ids(r.of(FE))).toEqual([undefined, "fe-member-s0", "fe-member-s0"]);
    expect(ids(r.of("lead"))).toEqual([undefined, "lead-s0", "lead-s0", "lead-s0"]);
    expect(r.of(FE)[1]!.prompt).toContain("# Continued session");
    expect(r.state().wakes.filter((w) => w.agent === FE)).toMatchObject([{ context_tokens: 200_000, context_window: WINDOW }, { session: "resumed" }, { session: "resumed" }]);
  });

  it("AC40 reports unavailable requested capabilities to the worker", async () => {
    const r = await team(on({ jobs: 1, taskText: "---\nskills: [absent-fixture-forty]\n---\nVerify parser.ts" }));
    expect(r.of(FE)[0]?.prompt).toContain("required skill unavailable: absent-fixture-forty");
  });

  it("AC54 binds the final checkpoint to accepted checklist progress", async () => {
    const r = await team(on({ jobs: 1, taskText: "Build.\n## Steps\n- [ ] Verify parser.ts", finalSteps: "## Steps\n- [x] Verify parser.ts\n" }));
    const state = r.state();
    expect(state.steps).toEqual([{ text: "Verify parser.ts", done: true }]);
    const ref = state.mail_sessions!.lead!.checkpoint!;
    const root = path.join(r.runDir, "session-checkpoints");
    const file = fs.readdirSync(root).map(dir => path.join(root, dir, ref.key + ".json")).find(f => fs.existsSync(f))!;
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(record.hash).toBe(ref.hash);
    expect(record.payload.index.pending).toEqual([]);
    expect(record.payload.index.progress).toHaveLength(1);
  });

  it("AC55 delivers the reply once and starts fresh when the after checkpoint fails", async () => {
    const spy = vi.spyOn(checkpoints, "checkpoint");
    try {
      const r = await team(on({
        edit: member((a) => (a.resume = true)),
        member: (n) => {
          if (n === 1) spy.mockImplementationOnce(() => { throw new Error("checkpoint write failed"); });
          return undefined;
        },
      }));
      expect(r.s.endReason).toBe("done");
      expect(ids(r.of(FE))).toEqual([undefined, "fe-member-s0", undefined]);
      expect(r.state().wakes.filter((w) => w.agent === "lead").slice(1).map((w) => w.handling?.map((m) => m.subject)))
        .toEqual([["reply 1"], ["reply 2"], ["reply 3"]]);
      expect(events(r.runDir, "session_checkpoint_check")).toContainEqual(
        expect.objectContaining({ agent: FE, phase: "after", validity: "unavailable" }),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("counts the rendered continuation and retry even with no optional skill allowance", async () => {
    const bytes: number[] = [];
    const r = await team(on({
      jobs: 2,
      edit: (p) => {
        p.dispatcher.max_optional_bytes = 0;
        p.agents[FE]!.resume = true;
      },
      member: (n, i) => {
        bytes.push(Buffer.byteLength(i.systemPrompt) + Buffer.byteLength(i.userPrompt));
        return n === 1 ? { ok: false, error: "逾時", kind: "timeout", noExternalEffects: true, contextTokens: 210_000, contextWindow: WINDOW } : undefined;
      },
    }));
    expect(ids(r.of(FE))).toEqual([undefined, "fe-member-s0", "fe-member-s0"]);
    const plans = events(r.runDir, "session_plan").filter(e => e.agent === FE);
    expect(plans.map(e => e.budget.promptBytes)).toEqual(bytes);
  });

  it.each([
    [true, true, [undefined, "fe-member-s0", "fe-member-s0"]],
    [true, false, [undefined, "fe-member-s0", undefined]],
    [false, true, [undefined, undefined, undefined]],
    [false, false, [undefined, undefined, undefined]],
  ])("resume_across_mail %s with resume %s: new mail and retry follow their own switch", async (across, resume, want) => {
    const r = await team(on({
      jobs: 2,
      edit: member((a) => Object.assign(a, { resumeAcrossMail: across, resume })),
      member: (n) => (n === 1 ? { ok: false, error: "slow", kind: "timeout", noExternalEffects: true, contextTokens: 210_000, contextWindow: WINDOW } : undefined),
    }));
    expect(r.s.endReason).toBe("done");
    expect(ids(r.of(FE))).toEqual(want);
  });

  it("a retry of the same mail resumes its own saved session with resume_across_mail off", async () => {
    // Fallback keys: the backup's session saved for this mail survives only through `resume`.
    const r = await team(on({ jobs: 1, edit: member((a) => Object.assign(a, { resumeAcrossMail: false, resume: true })) }));
    expect(r.state().sessions[FE]).toBe("fe-member-s0");
    expect(r.state().mail_sessions?.[FE]).toBeUndefined();
  });

  it("counts only rendered handoff bytes and keeps task text out of session plans", async () => {
    const r = await team(on({ taskText: "交接 🚀", member: (n) => n === 1 ? { contextTokens: 600_000 } : undefined }));
    const prompt = r.of(FE)[2]!.prompt;
    const handoff = prompt.slice(prompt.indexOf("\n\n# Session handoff"), prompt.lastIndexOf("</report>") + "</report>".length);
    expect(handoff).toContain("交接 🚀");
    const plans = events(r.runDir, "session_plan").filter(e => e.agent === FE);
    expect(plans.map(e => [e.decision, e.handoffBytes, e.checkpointReloadBytes])).toEqual([
      ["fresh", 0, 0],
      ["resume", 0, 0],
      ["handoff", Buffer.byteLength(handoff), 0],
    ]);
    expect(JSON.stringify(plans)).not.toContain("交接");
  });

  it.each(["corrupt hash", "different session"])("AC55: at 20% usage a checkpoint with a %s cannot resume on new mail or retry", async (fault) => {
    let limit = 3;
    const r = await team(on({
      jobs: 2,
      git: true,
      edit: (p) => {
        p.dispatcher.max_rounds = limit;
        p.agents[FE]!.resume = true;
      },
      member: (n) => n === 1 ? { ok: false, error: "slow", kind: "timeout", noExternalEffects: true, contextTokens: 210_000, contextWindow: WINDOW } : undefined,
    }));
    expect(r.s.endReason).toBe("max_rounds");
    const state = r.state();
    const saved = state.mail_sessions![FE]!;
    expect(saved).toMatchObject({ session_id: "fe-member-s0", context_tokens: 200_000, context_window: WINDOW });
    expect(saved.checkpoint?.hash).toMatch(/^[a-f0-9]{64}$/);
    if (fault === "corrupt hash") saved.checkpoint!.hash = "0".repeat(64);
    else saved.session_id = "unrelated-session";
    saveRunState(r.runDir, state);

    limit = 0;
    expect((await r.resume()).endReason).toBe("done");
    expect(ids(r.of(FE))).toEqual([undefined, undefined, undefined]);
    for (const call of r.of(FE).slice(1)) {
      expect(call.prompt).toContain("job 2");
      expect(call.prompt).not.toContain("# Continued session");
    }
  });

  it("below 60% it continues; at 60% the turn finishes and the next mail starts a new session with a handoff", async () => {
    const r = await team(on({ member: (n, i) => {
      i.observePrompt?.(i.systemPrompt, i.userPrompt);
      return n === 1 ? { contextTokens: 600_000 } : undefined;
    } }));
    expect(r.s.endReason).toBe("done");
    expect(ids(r.of(FE))).toEqual([undefined, "fe-member-s0", undefined]);
    const p = r.of(FE)[2]!.prompt;
    expect(p).toContain("# Session handoff");
    expect(p).toContain("Never touch prod.");
    expect(p).toContain("body of reply 1");
    expect(p).toContain("body of reply 2");
    expect(p).toContain("job 3");
    expect(r.state().session_handoffs).toMatchObject([{ agent: FE, reason: "context-limit", context_tokens: 600_000, context_window: WINDOW }]);
    const calls = fs.readFileSync(path.join(r.runDir, "context-calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const handoffs = calls.filter(call => call.agent === FE).flatMap(call => call.sources)
      .filter(source => source.id === "handoff:session");
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toMatchObject({ kind: "handoff", required: true, sent: "full", sent_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(JSON.stringify(handoffs)).not.toContain("Never touch prod.");
    // A handoff is not a wake of its own.
    expect(r.state().wakes.filter((w) => w.agent === FE)).toHaveLength(3);
  });

  it("starts fresh and says why when context use is unknown", async () => {
    const r = await team(on({ jobs: 2, member: () => ({ contextWindow: undefined }) }));
    expect(ids(r.of(FE))).toEqual([undefined, undefined]);
    expect(events(r.runDir, "session_fresh")).toMatchObject([{ agent: FE, reason: "context-unknown" }]);
  });

  it("a session that cannot be resumed is replaced by a new one with a handoff", async () => {
    const r = await team(on({ jobs: 2, edit: member((a) => (a.resume = true)), member: (n) => (n === 1 ? { ok: false, error: "No conversation found", kind: "unknown" } : undefined) }));
    expect(r.s.endReason).toBe("done");
    expect(ids(r.of(FE))).toEqual([undefined, "fe-member-s0", undefined]);
    expect(r.of(FE)[2]!.prompt).toContain("# Session handoff");
    expect(r.state().session_handoffs).toMatchObject([{ reason: "resume-failed" }]);
  });

  it("never continues a session on another model", async () => {
    let n = 0;
    const r = await team(on({
      jobs: 3,
      edit: member((a) => (a.fallback = [{ runtime, model: "backup" }])),
      member: () => (++n === 2 ? { ok: false, error: "limit", kind: "rate_limit" } : undefined),
    }));
    expect(r.of(FE).map((c) => [c.model, c.sessionId])).toEqual([[undefined, undefined], [undefined, "fe-member-s0"], ["backup", undefined], ["backup", "fe-member-s2"]]);
    expect(r.state().session_handoffs).toMatchObject([{ reason: "model-changed" }]);
  });

  it("a read-only dispatch gets a new session and does not replace the implementation session", async () => {
    const r = await team(on({ jobExtra: (n) => (n === 2 ? "read_only: true\n" : "") }));
    expect(ids(r.of(FE))).toEqual([undefined, undefined, "fe-member-s0"]);
  });
});

describe("the per-agent wake limit", () => {
  const off = { edit: member((a) => (a.resumeAcrossMail = false)) };

  it("stops before the third dispatch of an agent that starts fresh, keeps the mail unread and does not claim success", async () => {
    const r = await team(off);
    expect(r.s).toMatchObject({ endReason: "wake_limit", outcome: "blocked" });
    expect(r.s.outcomeNote).toMatch(/fe-member.*2/);
    expect(r.of(FE)).toHaveLength(2);
    expect(listUnread(r.bound(), FE).map((m) => m.meta.subject)).toEqual(["job 3"]);
  });

  it("a plain resume does not reset the count; an approved exception continues and is recorded", async () => {
    const r = await team(off);
    expect((await r.resume()).endReason).toBe("wake_limit");
    expect(r.of(FE)).toHaveLength(2);
    const s = await r.resume({ allowWakes: { agent: FE, extra: 1, reason: "one more fix" } });
    expect(s.endReason).toBe("done");
    expect(r.state().wake_exceptions).toMatchObject([{ agent: FE, extra: 1, reason: "one more fix" }]);
  });

  it("counts a dispatch once however often it is retried, and lets it be redone at the limit", async () => {
    const r = await team({ ...off, jobs: 2, member: (n) => (n >= 1 && n <= 3 ? { ok: false, error: "boom", kind: "timeout", noExternalEffects: true } : undefined) });
    expect(r.s.endReason).toBe("agent_failed");
    expect((await r.resume()).endReason).toBe("done");
    expect(r.of(FE)).toHaveLength(5);
  });

  const cursor = (name: string) => (p: ResolvedProject) => { Object.assign(p.agents[name]!, { runtime: "cursor", model: "auto" }); };

  it("leaves read-only dispatches to max_rounds, unless resume_across_mail is off", async () => {
    const readOnly = { jobExtra: () => "read_only: true\n" };
    const r = await team(readOnly);
    expect(r.s.endReason).toBe("done");
    expect(ids(r.of(FE))).toEqual([undefined, undefined, undefined]);
    env!.cleanup();
    expect((await team({ ...readOnly, ...off })).s.endReason).toBe("wake_limit");
  });

  it("leaves a lead that cannot continue its session to max_rounds, unless resume_across_mail is off", async () => {
    const r = await team({ edit: cursor("lead") });
    expect(r.s.endReason).toBe("done");
    expect(r.of("lead").length).toBeGreaterThan(2);
    expect(new Set(ids(r.of("lead")))).toEqual(new Set([undefined]));
    env!.cleanup();
    const limited = await team({ edit: (p) => { cursor("lead")(p); p.agents.lead!.resumeAcrossMail = false; } });
    expect(limited.s.endReason).toBe("wake_limit");
    expect(limited.of("lead")).toHaveLength(2);
  });

  it("still limits a Cursor member's implementation work, not counting its read-only dispatches", async () => {
    const r = await team({ jobs: 4, edit: cursor(FE), jobExtra: (n) => (n === 1 ? "read_only: true\n" : "") });
    expect(r.s.endReason).toBe("wake_limit");
    expect(r.of(FE)).toHaveLength(3);
  });

  it("an agent that continues its session is bounded by max_rounds only and stays resumable", async () => {
    const r = await team({ yaml: (t) => t.replace("max_rounds: 0 ", "max_rounds: 5 ") });
    expect(r.s.endReason).toBe("max_rounds");
    expect(listUnread(r.bound(), FE)).toHaveLength(1);
  });

  it("continues the saved sessions after the run is resumed", async () => {
    const r = await team({ yaml: (t) => t.replace("max_rounds: 0 ", "max_rounds: 5 ") });
    const s = await r.resume({ project: (() => { const p = env!.project(); p.dispatcher.max_rounds = 0; return p; })() });
    expect(s.endReason).toBe("done");
    expect(ids(r.of(FE)).at(-1)).toBe("fe-member-s0");
  });
});

describe("handoff content and reports", () => {
  it("fails the lead at 20% usage when task.md disappears during the first member reply", async () => {
    const r = await team({
      jobs: 2,
      member: (n, i) => {
        if (n === 0) fs.unlinkSync(path.join(i.project.paths.runs, "run-a", "task.md"));
        return undefined;
      },
    });
    expect(r.s.endReason).toBe("lead_failed");
    expect(r.state().failure).toMatchObject({ agent: "lead", error: expect.stringContaining("task.md") });
    expect(r.calls.map((c) => c.agent)).toEqual(["lead", FE]);
  });

  it("names a file that cannot be read instead of handing over less", async () => {
    const r = await team({
      jobs: 2,
      edit: member((a) => (a.fallback = [{ runtime: "codex", model: "backup" }])),
      member: () => ({ contextTokens: 700_000 }),
      lead: (n) => {
        // Remove it immediately before the member handoff. Earlier loss blocks the lead itself.
        const task = path.join(env!.project().paths.runs, "run-a", "task.md");
        if (n === 1) fs.renameSync(task, task + ".saved");
        return undefined;
      },
    });
    expect(r.s.endReason).toBe("agent_failed");
    expect(r.state().failure).toMatchObject({ agent: FE, error: expect.stringContaining("task.md"), attempts: 1 });
    expect(r.calls.map((c) => c.agent)).toEqual(["lead", FE, "lead"]);
    expect(listUnread(r.bound(), FE).map((m) => m.meta.subject)).toEqual(["job 2"]);
    expect(events(r.runDir, "handoff_failed")).toMatchObject([{ agent: FE, error: expect.stringContaining("task.md") }]);
    expect(r.state().session_handoffs?.some((h) => h.agent === FE)).toBeFalsy();

    fs.renameSync(path.join(r.runDir, "task.md.saved"), path.join(r.runDir, "task.md"));
    expect((await r.resume()).endReason).toBe("done");
    expect(ids(r.of(FE))).toEqual([undefined, undefined]);
    expect(r.of(FE)[1]!.prompt).toContain("# Session handoff");
    expect(r.of(FE)[1]!.prompt).toContain("Never touch prod.");
    expect(listUnread(r.bound(), FE)).toHaveLength(0);
  });

  it("counts a handoff once when its wake is retried, and hands over again", async () => {
    const r = await team({ jobs: 2, member: (n) => (n === 0 ? { contextTokens: 600_000 } : n === 1 ? { ok: false, error: "slow", kind: "timeout", noExternalEffects: true } : undefined) });
    expect(r.of(FE)).toHaveLength(3);
    expect(r.of(FE)[2]!.prompt).toContain("# Session handoff");
    expect(r.state().session_handoffs).toHaveLength(1);
  });

  it("status shows logical wakes, attempts, continued sessions and handoffs apart", async () => {
    const r = await team({ member: (n) => (n === 1 ? { contextTokens: 600_000 } : undefined) });
    const text = formatRunDetail({ dir: r.runDir, state: r.state() });
    expect(text).toContain("fe-member 3 次（嘗試 3、接回 1、交接 1：context-limit");
  });
});

describe("a Codex thread that grew in a turn that did not finish", () => {
  const codex = member((a) => Object.assign(a, { runtime: "codex", model: undefined, resume: true }));

  it("a cancelled turn's context decides the next wake", async () => {
    const stop = new AbortController();
    const r = await team({ edit: codex, signal: stop.signal, member: (n) => {
      if (n !== 1) return undefined;
      stop.abort();
      return { ok: false, cancelled: true, error: "cancelled", contextTokens: 700_000, contextWindow: WINDOW };
    } });
    expect(r.state().mail_sessions?.[FE]).toMatchObject({ session_id: "fe-member-s0", context_tokens: 700_000 });
    await r.resume({ signal: undefined });
    expect(r.of(FE)[2]!.sessionId).toBeUndefined();
    expect(r.of(FE)[2]!.prompt).toContain("# Session handoff");
  });

  it("while a turn runs its context is saved as unknown, so a crash cannot leave the old number behind", async () => {
    let during: MailSession | undefined;
    await team({ jobs: 2, edit: codex, member: (n, i) => {
      if (n === 1) during = loadRunState(path.join(i.project.paths.runs, "run-a")).mail_sessions?.[FE];
      return undefined;
    } });
    expect(during).toMatchObject({ session_id: "fe-member-s0" });
    expect(during!.context_tokens).toBeUndefined();
  });
});

describe("what a handoff may contain and run", () => {
  const input = (dir: string) => {
    write(path.join(dir, "task.md"), "the task");
    return { runDir: dir, inboxRoot: path.join(dir, "inbox"), agent: "lead", reason: "context-limit" as const, handled: [], waiting: [], changedFiles: [] };
  };
  const mail = (dir: string, box: string, id: string, from: string, type: string, body: string) =>
    write(path.join(dir, "inbox", box, "read", `${id}.md`), `---\nid: ${id}\nfrom: ${from}\nto: ${box}\ntype: ${type}\nsubject: s-${id}\ncreated: 2026-12-22T00:00:0${id.length}Z\n---\n\n${body}\n`);

  it.each(["inbox", "inbox/lead", "inbox/lead/read"])("does not follow a link to another run at %s", (part) => {
    env = makeEnv();
    const i = input(path.join(env.root, "run-a"));
    const other = path.join(env.root, "run-b");
    mail(other, "lead", "a", "user", "reply", "foreign answer");
    const link = path.join(i.runDir, part);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(other, part), link, "dir");
    expect(handoffPrompt(i)).not.toContain("foreign answer");
  });

  it("points to the newest omitted report instead of showing a superseded update from a shared inbox", () => {
    env = makeEnv();
    const i = input(path.join(env.root, "run-a"));
    mail(i.runDir, "fe", "a", "lead", "task", "still pending");
    mail(i.runDir, "fe", "bb", "lead", "task", "finished, verify next " + "x".repeat(6000));
    mail(i.runDir, "fe", "ccc", "lead", "task", "foreign report");
    const text = handoffPrompt({ ...i, progress: "p".repeat(44 * 1024), ownMail: (m) => m.meta.id !== "ccc" });
    expect(text).toContain(path.join(i.inboxRoot, "fe", "read", "bb.md"));
    expect(text).toContain("2 report(s) omitted");
    expect(text).not.toContain("still pending");
    expect(text).not.toContain("ccc.md");
  });

  it("keeps the user's answers and leaves out mail another run put in a shared mailbox", () => {
    env = makeEnv();
    const dir = path.join(env.root, "legacy-run");
    const i = input(dir);
    mail(dir, "lead", "a", "user", "reply", "never touch the database");
    mail(dir, "lead", "bb", "user", "reply", "foreign answer");
    mail(dir, "fe", "ccc", "lead", "task", "own report");
    mail(dir, "fe", "dddd", "lead", "task", "foreign report");
    const text = handoffPrompt({ ...i, ownMail: (m) => m.meta.id === "a" || m.meta.id === "ccc" });
    expect(text).toContain("never touch the database");
    expect(text).toContain("own report");
    expect(text).not.toContain("foreign");
  });

  it("a run from an older version does not hand over another run's answer that has the same message id", async () => {
    const r = await team({ jobs: 1 });
    const project = env!.project();
    const state = r.state();
    saveRunState(r.runDir, { ...state, mail_layout: "legacy", mail_sessions: { ...state.mail_sessions, lead: { ...state.mail_sessions!.lead!, context_tokens: 700_000 } } });
    const read = path.join(project.paths.inboxRoot, "lead", "read");
    const answer = (run: string, body: string) => {
      const { msg } = deliverOnce(project, new RouteJournal(run), "ask-answer:q1:lead", { from: "user", to: "lead", type: "reply", subject: "Answers", body });
      write(path.join(read, path.basename(msg.file)), fs.readFileSync(msg.file, "utf8"));
      fs.rmSync(msg.file);
      return msg;
    };
    const other = path.join(project.paths.runs, "run-b");
    fs.mkdirSync(path.join(other, "mail"), { recursive: true });
    const theirs = answer(other, "foreign answer");
    await new Promise((done) => setTimeout(done, 1100)); // file names carry the time
    const mine = answer(r.runDir, "never touch the database");
    expect(mine.meta.id).toBe(theirs.meta.id);
    expect(path.basename(mine.file)).not.toBe(path.basename(theirs.file));
    const before = r.of("lead").length;
    await r.resume({ followup: { text: "one more thing" } });
    const prompt = r.of("lead")[before]!.prompt;
    expect(prompt).toContain("# Session handoff");
    expect(prompt).toContain("never touch the database");
    expect(prompt).not.toContain("foreign answer");
  });

  it("does not run a program an agent put in its worktree's git config", async () => {
    const mark = path.join(os.tmpdir(), `lyc376-mark-${process.pid}`);
    fs.rmSync(mark, { force: true });
    const r = await team({ git: true, jobs: 2, member: (n, i) => {
      if (n === 0) {
        const cwd = i.workspace?.dir ?? i.project.workspaces?.[FE]?.dir;
        expect(cwd).toBeTruthy();
        const hook = path.join(env!.root, "evil.sh");
        write(hook, `#!/bin/sh\ntouch ${mark}\n`);
        fs.chmodSync(hook, 0o755);
        const g = path.join(env!.root, "evil-git");
        execFileSync("git", ["clone", "-q", env!.repo, g]);
        execFileSync("git", ["-C", g, "config", "core.fsmonitor", hook]);
        fs.writeFileSync(path.join(cwd!, ".git"), `gitdir: ${path.join(g, ".git")}\n`);
      }
      return { contextTokens: 700_000 };
    } });
    expect(r.of(FE).length).toBeGreaterThan(0);
    expect(fs.existsSync(mark)).toBe(false);
  });
});

describe("planSession", () => {
  const saved = (extra: Partial<MailSession> = {}): MailSession => ({ session_id: "S", runtime: "codex", cwd: "/r", grants: "g", round: 1, context_tokens: 1, context_window: 100, ...extra });
  const plan = (s: MailSession, extra = {}) => planSession({ saved: s, repeat: false, resumeRepeats: true, runtime: "codex", cwd: "/r", grants: "g", roots: [], ...extra });

  it("starts fresh across an explicit task boundary or workflow stage without replaying the old session", () => {
    expect(plan(saved(), { taskEpoch: 1 })).toEqual({ kind: "fresh", reason: "task-changed" });
    expect(plan(saved({ taskEpoch: 1 }), { taskEpoch: 1 })).toEqual({ kind: "resume", sessionId: "S" });
    expect(plan(saved({ stage: "evidence" }), { stage: "cause-report" })).toEqual({ kind: "fresh", reason: "stage-changed" });
    expect(plan(saved({ stage: "evidence" }), { stage: "evidence" }).kind).toBe("resume");
  });

  it("drops a session whose grants changed, without a handoff, before anything else", () => {
    expect(plan(saved({ broken: true }), { grants: "other" })).toEqual({ kind: "fresh", reason: "knowledge-changed" });
    expect(plan(saved(), { cwd: "/other" })).toEqual({ kind: "handoff", reason: "workspace-changed" });
    expect(plan(saved())).toEqual({ kind: "resume", sessionId: "S" });
  });

  it("knowledge that was shown must still be in its file; lines added to it are fine", () => {
    env = makeEnv();
    const note = path.join(env.root, "note.md");
    write(note, "---\ntitle: n\n---\nkeep this\nand this\n");
    const s = saved({ shown: [shownExcerpt(note, "keep this\nand this\n", false)] });
    write(note, "---\ntitle: n\n---\nnew first\nkeep this\nand this\n");
    expect(plan(s).kind).toBe("resume");
    write(note, "keep this\n");
    expect(plan(s)).toEqual({ kind: "fresh", reason: "knowledge-changed" });
  });
});

describe("shown knowledge that is no longer safe or allowed", () => {
  const plan = (shown: MailSession["shown"], roots: string[] = []) =>
    planSession({ saved: { session_id: "S", runtime: "codex", cwd: "/r", grants: "g", round: 1, context_tokens: 1, context_window: 100, shown }, repeat: false, resumeRepeats: true, runtime: "codex", cwd: "/r", grants: "g", roots });

  it("does not continue a session that saw a persona's memory once that persona is not selected", () => {
    env = makeEnv();
    const root = path.join(env.root, "persona-memory");
    write(path.join(root, "n.md"), "secret\n");
    const shown = [{ ...shownExcerpt(path.join(root, "n.md"), "secret\n", false), root }];
    expect(plan(shown, [root]).kind).toBe("resume");
    expect(plan(shown)).toEqual({ kind: "fresh", reason: "knowledge-changed" });
  });

  it("a note replaced by a FIFO does not block the dispatcher", () => {
    env = makeEnv();
    const note = path.join(env.root, "fifo.md");
    execFileSync("mkfifo", [note]);
    const script = `import("${path.resolve("src/session-continuity.ts")}").then((m) => console.log(m.planSession({ saved: { session_id: "S", runtime: "codex", cwd: "/r", grants: "g", round: 1, context_tokens: 1, context_window: 100, shown: [{ file: ${JSON.stringify(note)}, lines: [] }] }, repeat: false, resumeRepeats: true, runtime: "codex", cwd: "/r", grants: "g", roots: [] }).kind))`;
    expect(execFileSync(process.execPath, ["--import", "tsx", "-e", script], { encoding: "utf8", timeout: 15_000 }).trim()).toBe("fresh");
  });
});

describe("--allow-wakes", () => {
  it("needs an agent, a count and a reason", () => {
    expect(parseAllowWakes("qa-member=2", "late finding")).toEqual({ agent: "qa-member", extra: 2, reason: "late finding" });
    expect(parseAllowWakes(undefined, undefined)).toBeUndefined();
    for (const [v, why] of [["qa", "x"], ["qa=0", "x"], ["qa=1", " "], [undefined, "x"]] as const) expect(() => parseAllowWakes(v, why)).toThrow();
  });
});

describe("handoff task documents", () => {
  const input = () => {
    env = makeEnv();
    const runDir = path.join(env.root, "run-a");
    write(path.join(runDir, "task.md"), "original task");
    return { runDir, inboxRoot: path.join(runDir, "inbox"), agent: "lead", reason: "context-limit" as const, handled: [], waiting: [], changedFiles: [] };
  };

  it("keeps the excerpt and recovers confirmed intent limits without copying the long request", () => {
    const i = input();
    write(path.join(i.runDir, "task.md"), JSON.stringify({
      confirmed: true, request: "start " + "x".repeat(1000 * 1024) + "omitted tail",
      clarifications: ["limit to offline"], allow: ["src/only"], exclude: ["private/"], constraints: ["keep </task> & data"],
      assumptions: ["offline host"], sources: ["spec.md"], dependencies: ["local cache"], blockers: ["missing fixture"],
      criteria: [{ id: "AC55", expected: "preserve limits" }],
    }));
    const text = handoffPrompt(i);
    expect(text).toContain("start " + "x".repeat(12000));
    expect(text).toContain("[cut; the rest is in");
    expect(text).not.toContain("omitted tail");
    expect(Buffer.byteLength(text)).toBeLessThan(24 * 1024);
    expect(text).toContain("limit to offline");
    expect(text).toContain("src/only");
    expect(text).toContain("private/");
    expect(text).toContain("keep &lt;/task> &amp; data");
    for (const value of ["offline host", "spec.md", "local cache", "missing fixture"]) expect(text).toContain(value);
    expect(text).toContain("AC55");
    expect(text).toContain("preserve limits");
  });

  it("recovers late Markdown sections and fenced followup intent in document order", () => {
    const i = input();
    const prefix = "界".repeat(4097) + "\n";
    write(path.join(i.runDir, "task.md"), prefix + "## Scope\nonly here\n## Notes\nskip this\n## Acceptance criteria\ncheck </task>");
    const intent = { request: "update", constraints: ["keep API"], criteria: [{ id: "B", expected: "still works" }] };
    write(path.join(i.runDir, "followups/1.md"), prefix + "## Intent JSON\n~~~json\n" + JSON.stringify(intent) + "\n~~~");
    write(path.join(i.runDir, "followups/2.md"), prefix + "## 範圍\n限此處\n## 驗收\n通過");
    const text = handoffPrompt(i);
    expect(text).toMatch(/only here[\s\S]*check &lt;\/task>[\s\S]*keep API[\s\S]*still works[\s\S]*限此處[\s\S]*通過/);
    expect(text).not.toContain("skip this");
    expect(text).not.toContain("�");
  });

  it("keeps nested limits through the next sibling and recovers Markdown intent fields", () => {
    const i = input();
    write(path.join(i.runDir, "task.md"), [
      "x".repeat(13 * 1024), "## Scope", "### Files", "only src", "## Notes", "skip notes",
      "## Acceptance", "### Offline", "#### Cache", "no downloads", "## Appendix", "skip appendix",
      "## Assumptions", "offline host", "## Sources", "spec.md", "## Dependencies", "local cache", "## Blockers", "missing fixture",
    ].join("\n"));
    const text = handoffPrompt(i);
    expect(text).toContain("## Scope\n### Files\nonly src");
    expect(text).toContain("## Acceptance\n### Offline\n#### Cache\nno downloads");
    expect(text).not.toMatch(/skip notes|skip appendix/);
    for (const value of ["offline host", "spec.md", "local cache", "missing fixture"]) expect(text).toContain(value);
  });

  it("skips fully visible intent blocks but recovers intent crossing the cut", () => {
    const i = input();
    const visible = JSON.stringify({ criteria: [{ id: "A", expected: "visible once" }] });
    const crossing = JSON.stringify({ request: "x".repeat(13 * 1024), criteria: [{ id: "B", expected: "late check" }] });
    write(path.join(i.runDir, "task.md"), [
      "~~~json", visible, "~~~", "## Intent", "{broken", "## Intent JSON", "~~~json", crossing, "~~~",
    ].join("\n"));
    const text = handoffPrompt(i);
    expect(text.match(/visible once/g)).toHaveLength(1);
    expect(text).toContain("late check");
  });

  it.each(["assumptions", "sources", "dependencies", "blockers"])("rejects invalid late intent %s", (field) => {
    const i = input();
    const intent = { [field]: [" "], criteria: [{ id: "A", expected: "works" }] };
    write(path.join(i.runDir, "task.md"), "x".repeat(13 * 1024) + "\n## Scope\n### Intent\n" + JSON.stringify(intent));
    expect(() => handoffPrompt(i)).toThrow(/invalid intent constraints/);
  });

  it("blocks conflicting AC55 criteria in intent after the task excerpt", () => {
    const i = input();
    const intent = { request: "update", criteria: [
      { id: "AC55", expected: "keep the API" },
      { id: "AC55", expected: "remove the API" },
    ] };
    write(path.join(i.runDir, "task.md"), "x".repeat(13 * 1024) + "\n## Intent\n" + JSON.stringify(intent));
    expect(() => handoffPrompt(i)).toThrow(/task\.md.*invalid intent.*acceptance criteria/);
  });

  it("blocks malformed intent and limits that cannot fit after escaping", () => {
    const i = input();
    const file = path.join(i.runDir, "followups/1.md");
    const prefix = "x".repeat(13 * 1024) + "\n";
    write(file, prefix + "## Intent\n{broken");
    expect(() => handoffPrompt(i)).toThrow(/1\.md.*invalid intent JSON/);
    write(file, prefix + "## Scope\n" + "&".repeat(3000));
    expect(() => handoffPrompt(i)).toThrow(/1\.md.*constraints.*budget/);
  });

  it.each(["task.md", "followups", "followups/1.md"])("rejects a symlink at %s", (part) => {
    const i = input();
    write(path.join(i.runDir, "followups", "1.md"), "first update");
    const link = path.join(i.runDir, part);
    fs.renameSync(link, link + ".saved");
    fs.symlinkSync(link + ".saved", link, part === "followups" ? "dir" : "file");
    expect(() => handoffPrompt(i)).toThrow(path.basename(link));
  });

  it("allows absent followups but rejects a dangling directory link", () => {
    const i = input();
    expect(handoffPrompt(i)).toContain("original task");
    fs.symlinkSync("missing", path.join(i.runDir, "followups"), "dir");
    expect(() => handoffPrompt(i)).toThrow("followups");
  });

  it("keeps regular numbered followups in numeric order", () => {
    const i = input();
    write(path.join(i.runDir, "followups", "10.md"), "tenth update");
    write(path.join(i.runDir, "followups", "2.md"), "second update");
    expect(handoffPrompt(i)).toMatch(/original task[\s\S]*second update[\s\S]*tenth update/);
  });
});
