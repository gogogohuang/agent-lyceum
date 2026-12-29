import { mayActExternally } from "../src/wake-effects.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/index.js";
import { runTeam, type RunSummary } from "../src/dispatcher.js";
import { MAX_KEEP_BYTES, ProtectedGuard } from "../src/guard.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { bindRunProject, loadRunState } from "../src/run-store.js";
import { inboxDir, outboxDir } from "../src/policy.js";
import { prepareTask, readTaskFile, TASK_FILE_MAX, TASK_INLINE_MAX } from "../src/task.js";
import { FULL_DONE, withSections, git, initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
let mailSeq = 0;
const mail = (i: WakeInput, to: string, subject: string, type = "reply") =>
  write(path.join(outboxDir(i.project, i.agent.name), `${String(++mailSeq).padStart(6, "0")}-${Math.random()}.md`), `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}---\n\n${type === "done" ? FULL_DONE : withSections(type, `body of ${subject}`)}\n`);

async function run(invoker: Invoker, opts: { task?: string; file?: string } = {}): Promise<RunSummary> {
  const project = env.project();
  const runDir = path.join(project.paths.runs, "run-1");
  const task = prepareTask({ text: opts.task ?? "build the thing", file: opts.file, cwd: env.root, runDir });
  return runTeam({ project, task, runDir, invoker, log: () => {} });
}

const events = (runDir: string) =>
  fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

/**
 * A rendezvous: each caller waits until `n` callers have arrived. Concurrency tests use it instead of sleeping and
 * comparing wall-clock spans, which fail whenever a loaded machine starts one agent late. If the dispatcher ran the
 * agents one after another, the first caller would never see the others arrive and the test fails after `ms`.
 */
function rendezvous(n: number, ms = 3000) {
  let arrived = 0;
  let gaveUp = false;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    arrive: async () => {
      if (++arrived === n) open();
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          gaveUp = true;
          reject(new Error(`only ${arrived} of ${n} agents ran at the same time`));
        }, ms);
      });
      try {
        await Promise.race([opened, late]);
      } finally {
        clearTimeout(timer);
      }
    },
    /** true when some caller gave up waiting, i.e. the agents did not all run at the same time */
    gaveUp: () => gaveUp,
  };
}

describe("dispatcher", () => {
  it.each([
    ["0", "  wake_timeout_sec: 0\n", 0],
    ["a positive value", "  wake_timeout_sec: 45\n", 45],
    ["explicit 600", "  wake_timeout_sec: 600\n", 600],
    ["explicit 1800", "  wake_timeout_sec: 1800\n", 1800],
    ["the 1800 s default when unset", "", 1800],
  ])("hands wake_timeout_sec to the runtime unchanged: %s", async (_name, line, want) => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  wake_timeout_sec: 600\n", line));
    const seen: number[] = [];
    const s = await run(async (i) => {
      seen.push(i.timeoutSec);
      mail(i, "lead", "all good", "done");
      return OK;
    });
    expect(s.endReason).toBe("done");
    expect(seen).toEqual([want]);
  });

  it("routes a task lead -> fe-member -> lead and ends on done", async () => {
    env = makeEnv();
    const seen: string[] = [];
    const s = await run(async (i) => {
      seen.push(i.agent.name);
      if (i.agent.name === "lead" && seen.length === 1) mail(i, "fe-member", "implement login", "task");
      else if (i.agent.name === "fe-member") mail(i, "lead", "login implemented");
      else if (i.agent.name === "lead") mail(i, "lead", "all good", "done");
      return OK;
    });
    expect(seen).toEqual(["lead", "fe-member", "lead"]);
    expect(s.endReason).toBe("done");
    expect(s.rounds).toBe(3);
    expect(s.doneMessage?.subject).toBe("all good");
    expect(fs.readFileSync(path.join(s.runDir, "result.md"), "utf8")).toMatch(/^# all good\n/);
    const state = JSON.parse(fs.readFileSync(path.join(s.runDir, "state.json"), "utf8"));
    expect(state.end_reason).toBe("done");
    expect(state.task_source).toBe("text");
    expect(fs.readFileSync(path.join(s.runDir, "task.md"), "utf8")).toContain("build the thing");
    expect(events(s.runDir).filter((e) => e.event === "wake")).toHaveLength(3);
  });

  it("records handoffs, message briefs and the lead's Steps checklist in state.json", async () => {
    env = makeEnv();
    const s = await run(async (i) => {
      const out = outboxDir(i.project, i.agent.name);
      const send = (to: string, type: string, subject: string, body: string) =>
        write(path.join(out, `${Math.random()}.md`), `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}---\n\n${body}\n`);
      if (i.agent.name === "lead" && !i.userPrompt.includes("from: fe-member"))
        send("fe-member", "task", "implement login", `## Goal\nBuild the login form\n\n## Acceptance criteria\n- \`npm test\`\n\n## Scope\nNone\n\n## Upstream\nNone\n\n## Steps\n- [x] design\n- [ ] build\n`);
      else if (i.agent.name === "fe-member") send("lead", "reply", "login implemented", "## Changes\n- added login.ts\n\n## Verification\nNone\n\n## Open items\nNone\n\n## Risks\nNone\n");
      else send("lead", "done", "all good", `${FULL_DONE}\n## Steps\n- [x] design\n- [x] build\n`);
      return OK;
    }, { task: "ship login\n\n- [ ] design\n- [ ] build" });
    const state = JSON.parse(fs.readFileSync(path.join(s.runDir, "state.json"), "utf8"));
    expect(state.wakes[0].sent).toEqual([{ to: "fe-member", type: "task", subject: "implement login" }]);
    expect(state.wakes[1].handling[0].brief).toBe("Build the login form");
    expect(state.wakes[1].handling[0].digest).toEqual([{ label: "目標", lines: ["Build the login form"] }, { label: "驗收", lines: ["npm test"] }]);
    expect(state.wakes[1].sent[0].to).toBe("lead");
    expect(state.wakes[2].handling[0].brief).toBe("added login.ts");
    expect(state.wakes[2].handling[0].digest).toEqual([{ label: "變更", lines: ["added login.ts"] }]);
    expect(state.wakes[2].sent).toEqual([{ to: "(done)", type: "done", subject: "all good" }]);
    expect(state.steps).toEqual([
      { text: "design", done: true },
      { text: "build", done: true },
    ]);
  });

  it("handles the oldest message first and keeps the rest unread for later wake-ups", async () => {
    env = makeEnv();
    const prompts: string[] = [];
    let first = true;
    await run(async (i) => {
      if (i.agent.name === "lead" && first) {
        first = false;
        mail(i, "fe-member", "older job", "task");
        mail(i, "fe-member", "newer job", "task");
      } else if (i.agent.name === "fe-member") prompts.push(i.userPrompt);
      return OK;
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("subject: older job");
    expect(prompts[0]).toContain("body of older job");
    expect(prompts[0]).not.toContain("body of newer job");
    const queued = /<queued_messages[\s\S]*"newer job" -> (\S+)/.exec(prompts[0]);
    expect(queued).not.toBeNull();
    expect(prompts[1]).toContain("subject: newer job");
    expect(prompts[1]).toContain("body of newer job");
  });

  it("stops at max_rounds", async () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("max_rounds: 0 ", "max_rounds: 4 "));
    const s = await run(async (i) => {
      mail(i, i.agent.name === "lead" ? "fe-member" : "lead", "ping");
      return OK;
    });
    expect(s.endReason).toBe("max_rounds");
    expect(s.rounds).toBe(4);
  });

  it("ends as idle, not in a loop, when an agent keeps re-sending the same mail with max_rounds 0", async () => {
    env = makeEnv();
    let feWakes = 0;
    const s = await run(async (i) => {
      if (i.agent.name === "lead") {
        if (!feWakes) mail(i, "fe-member", "implement the login page", "task");
        return OK;
      }
      if (++feWakes > 30) throw new Error("fe-member woken too often: duplicate-rejection loop");
      mail(i, "lead", "login page is implemented");
      mail(i, "lead", "login page is implemented");
      return OK;
    });
    expect(feWakes).toBeLessThanOrEqual(4);
    expect(s.endReason).toBe("idle");
  });

  it("calls a failing teammate again twice, then stops the run instead of telling the lead", async () => {
    env = makeEnv();
    let feCalls = 0;
    let leadCalls = 0;
    const s = await run(async (i) => {
      if (i.agent.name === "lead") {
        leadCalls++;
        mail(i, "fe-member", "work", "task");
        return OK;
      }
      feCalls++;
      return { ...OK, ok: false, exitCode: 1, error: "exploded" };
    });
    expect(feCalls).toBe(3); // 1 try + 2 retries
    expect(leadCalls).toBe(1); // the lead is not asked to deal with it
    expect(s.endReason).toBe("agent_failed");
    expect(s.rounds).toBe(4);
  });

  it("aborts when the lead itself fails", async () => {
    env = makeEnv();
    const s = await run(async () => ({ ...OK, ok: false, exitCode: 1, error: "no auth" }));
    expect(s.endReason).toBe("lead_failed");
    expect(s.rounds).toBe(3); // try + 2 retries
  });

  it("ends as idle when nobody has mail left and no done was sent", async () => {
    env = makeEnv();
    const s = await run(async () => OK);
    expect(s.endReason).toBe("idle");
    expect(s.rounds).toBe(2); // first wake + one reminder wake
  });

  it("gives every run its own task memory dir per agent", async () => {
    env = makeEnv();
    const dirs: string[] = [];
    const s = await run(async (i) => {
      dirs.push(i.agent.memory.task ?? "");
      if (i.agent.name === "lead") mail(i, "lead", "bye", "done");
      return OK;
    });
    const p = env.project();
    expect(dirs[0]).toBe(path.join(p.paths.taskMemory, s.runId, "lead"));
    expect(fs.existsSync(dirs[0])).toBe(true);
    const other = path.join(p.paths.taskMemory, "other-run", "lead");
    expect(dirs[0]).not.toBe(other);
  });

  it("reminds the lead once when it ends a run without done, and accepts done then", async () => {
    env = makeEnv();
    const prompts: string[] = [];
    const s = await run(async (i) => {
      prompts.push(i.userPrompt);
      if (prompts.length === 2) mail(i, "lead", "finished", "done");
      return OK;
    });
    expect(prompts[1]).toContain("No done message sent");
    expect(s.endReason).toBe("done");
    expect(s.rounds).toBe(2);
  });

  it("reverts unauthorized edits to protected files and warns the lead", async () => {
    env = makeEnv();
    fs.writeFileSync(path.join(env.repo, "CLAUDE.md"), "repo rules\n");
    const feMd = env.project().agents["fe-member"].agentMd;
    const original = fs.readFileSync(feMd, "utf8");
    let leadPrompt = "";
    let step = 0;
    const s = await run(async (i) => {
      step++;
      if (i.agent.name === "lead" && step === 1) mail(i, "fe-member", "go", "task");
      else if (i.agent.name === "fe-member") {
        fs.writeFileSync(feMd, "I rewrote my own persona");
        fs.writeFileSync(path.join(env.repo, "CLAUDE.md"), "hacked\n");
        fs.writeFileSync(path.join(env.repo, "src.txt"), "legit work\n");
      } else if (i.agent.name === "lead") {
        leadPrompt = i.userPrompt;
        mail(i, "lead", "bye", "done");
      }
      return OK;
    });
    expect(fs.readFileSync(feMd, "utf8")).toBe(original);
    expect(fs.readFileSync(path.join(env.repo, "CLAUDE.md"), "utf8")).toBe("repo rules\n");
    expect(fs.existsSync(path.join(env.repo, "src.txt"))).toBe(true);
    expect(leadPrompt).toContain("Protected file restored");
    expect(events(s.runDir).filter((e) => e.event === "violation")).toHaveLength(2);
    expect(leadPrompt).toContain("kept at");
    expect(fs.readdirSync(path.join(s.runDir, "violations"))).toHaveLength(2);
    expect(events(s.runDir).filter((e) => e.event === "violation").every((e) => typeof e.saved === "string" && typeof e.sha256 === "string")).toBe(true);
  });

  it("keeps a shared-file edit made while another run is live, and mails the lead nothing", async () => {
    env = makeEnv();
    const p = env.project();
    const common = path.join(p.paths.shared, "common", "COMMON.md");
    const rec = path.join(p.paths.shared, "common", "records", "decisions", "other.md");
    const other = acquireProjectLock(p.paths.root, "other-run");
    let leadPrompt = "";
    let step = 0;
    try {
      const s = await run(async (i) => {
        step++;
        if (i.agent.name === "lead" && step === 1) mail(i, "fe-member", "go", "task");
        else if (i.agent.name === "fe-member") {
          fs.writeFileSync(common, "# by the other run's lead\n");
          fs.mkdirSync(path.dirname(rec), { recursive: true });
          fs.writeFileSync(rec, "other run record\n");
        } else if (i.agent.name === "lead") {
          leadPrompt = i.userPrompt;
          mail(i, "lead", "bye", "done");
        }
        return OK;
      });
      expect(fs.readFileSync(common, "utf8")).toBe("# by the other run's lead\n");
      expect(fs.existsSync(rec)).toBe(true);
      expect(leadPrompt).not.toContain("Protected file");
      const ev = events(s.runDir);
      expect(ev.some((e) => e.event === "violation")).toBe(false);
      expect(ev.filter((e) => e.event === "protected-change-unattributed").map((e) => e.file).sort()).toEqual([common, rec].sort());
    } finally {
      other.release();
    }
  });

  it("allows shared notes but restores a changed Config Persona even for the lead", async () => {
    env = makeEnv();
    const p = env.project();
    const common = path.join(p.paths.shared, "common", "COMMON.md");
    const s = await run(async (i) => {
      if (i.agent.name === "lead") {
        fs.writeFileSync(common, "# updated by lead\n");
        fs.appendFileSync(p.agents["qa-member"].agentMd, "\nnew rule\n");
        mail(i, "lead", "ok", "done");
      }
      return OK;
    });
    expect(fs.readFileSync(common, "utf8")).toBe("# updated by lead\n");
    expect(fs.readFileSync(p.agents["qa-member"].agentMd, "utf8")).not.toContain("new rule");
    expect(events(s.runDir).some((e) => e.event === "violation")).toBe(true);
  });

  it("a new mail does not resume the previous one; an agent without resume never gets a session", async () => {
    env = makeEnv();
    const sessions: (string | undefined)[] = [];
    let n = 0;
    await run(async (i) => {
      if (i.agent.name === "lead") {
        sessions.push(i.sessionId);
        n++;
        if (n === 1) mail(i, "fe-member", "x", "task");
        else mail(i, "lead", "bye", "done");
        return { ...OK, sessionId: `lead-sess-${n}` };
      }
      expect(i.sessionId).toBeUndefined();
      mail(i, "lead", "back");
      return { ...OK, sessionId: "fe-sess" };
    });
    expect(sessions).toEqual([undefined, undefined]);
  });

  it("runs disjoint-owns agents in parallel but never alongside the lead", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    env.editProjectYaml((t) =>
      t
        .replace("max_parallel: 1", "max_parallel: 2")
        .replace('    # owns: ["src/web/**"]', '    owns: ["src/web/**"]')
        .replace('    # owns: ["tests/**"]', '    owns: ["tests/**"]'),
    );
    let active = 0;
    let maxActive = 0;
    let leadCalls = 0;
    const pair = rendezvous(2);
    const s = await run(async (i) => {
      active++;
      maxActive = Math.max(maxActive, active);
      if (i.agent.name === "lead") await new Promise((r) => setTimeout(r, 30));
      else await pair.arrive(); // the two workers must be running together to get past this
      if (i.agent.name === "lead") {
        leadCalls++;
        if (leadCalls === 1) {
          mail(i, "fe-member", "a", "task");
          mail(i, "qa-member", "b", "task");
        } else mail(i, "lead", "bye", "done");
      } else mail(i, "lead", "reply");
      active--;
      return OK;
    });
    expect(pair.gaveUp()).toBe(false);
    expect(s.endReason).toBe("done");
    expect(maxActive).toBe(2);
  });

  it("wakes 3 members whose old owns overlapped all at once", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    env.editProjectYaml(
      (t) =>
        t
          .replace("  fe-member:\n", '  fe-member:\n    owns: ["src/**"]\n')
          .replace("  qa-member:\n    can_message: [lead]\n", `  qa-member:\n    owns: ["src/**"]\n    can_message: [lead]\n  ops-member:\n    runtime: claude-code\n    agent_md: ${path.join(env.config, "agents/qa-member/AGENT.md")}\n    owns: ["src/**"]\n    can_message: [lead]\n`),
    );
    const spans: { name: string; start: number; end: number }[] = [];
    let leadCalls = 0;
    const batchGate = rendezvous(3);
    const s = await run(async (i) => {
      const start = Date.now();
      if (i.agent.name === "lead") await new Promise((r) => setTimeout(r, 80));
      else await batchGate.arrive(); // all 3 members must be running together to get past this
      if (i.agent.name === "lead") {
        if (++leadCalls === 1) for (const m of ["fe-member", "qa-member", "ops-member"]) mail(i, m, "a", "task");
        else mail(i, "lead", "bye", "done");
      } else mail(i, "lead", "reply");
      spans.push({ name: i.agent.name, start, end: Date.now() });
      return OK;
    });
    expect(s.endReason).toBe("done");
    const batch = spans.filter((x) => x.name !== "lead");
    expect(batch.map((x) => x.name).sort()).toEqual(["fe-member", "ops-member", "qa-member"]);
    expect(batchGate.gaveUp()).toBe(false);
    const lead = spans.filter((x) => x.name === "lead");
    for (const l of lead) for (const m of batch) expect(l.end <= m.start || m.end <= l.start).toBe(true);
  });

  it("hands the lead all waiting replies in one wake-up, but workers get one message at a time", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    env.editProjectYaml((t) =>
      t
        .replace("max_parallel: 1", "max_parallel: 2")
        .replace('    # owns: ["src/web/**"]', '    owns: ["src/web/**"]')
        .replace('    # owns: ["tests/**"]', '    owns: ["tests/**"]'),
    );
    const leadPrompts: string[] = [];
    const s = await run(async (i) => {
      if (i.agent.name === "lead") {
        leadPrompts.push(i.userPrompt);
        if (leadPrompts.length === 1) {
          mail(i, "fe-member", "a", "task");
          mail(i, "qa-member", "b", "task");
        } else mail(i, "lead", "bye", "done");
      } else mail(i, "lead", `reply from ${i.agent.name}`);
      return OK;
    });
    expect(s.endReason).toBe("done");
    expect(s.rounds).toBe(4);
    expect(leadPrompts).toHaveLength(2);
    expect(leadPrompts[1]).toContain('<messages count="2"');
    expect(leadPrompts[1]).toContain("body of reply from fe-member");
    expect(leadPrompts[1]).toContain("body of reply from qa-member");
    expect(leadPrompts[1]).not.toContain("<queued_messages");
    const state = JSON.parse(fs.readFileSync(path.join(s.runDir, "state.json"), "utf8"));
    expect(state.wakes.find((w: { round: number }) => w.round === 4).handling).toHaveLength(2);
  });
});

describe("task input", () => {
  it("copies a task file read-only, inlines small ones and references large ones", async () => {
    env = makeEnv();
    const small = path.join(env.root, "small.md");
    fs.writeFileSync(small, "# Add search\n\ndetails");
    const runDir = path.join(env.root, "r1");
    const t = prepareTask({ file: small, cwd: env.root, runDir });
    expect(t).toMatchObject({ source: "file", sourcePath: small, inline: true });
    expect(fs.readFileSync(path.join(runDir, "task.md"), "utf8")).toContain("Add search");
    expect(fs.statSync(path.join(runDir, "task.md")).mode & 0o222).toBe(0);

    const big = path.join(env.root, "big.md");
    fs.writeFileSync(big, "# Big spec\n" + "x".repeat(TASK_INLINE_MAX + 10));
    const tb = prepareTask({ file: "big.md", cwd: env.root, runDir: path.join(env.root, "r2") });
    expect(tb.inline).toBe(false);
  });

  it("rejects missing, empty, oversized, and ambiguous input without touching the source", () => {
    env = makeEnv();
    const empty = path.join(env.root, "empty.md");
    fs.writeFileSync(empty, "  \n");
    const huge = path.join(env.root, "huge.md");
    fs.writeFileSync(huge, "x".repeat(TASK_FILE_MAX + 1));
    expect(() => readTaskFile(path.join(env.root, "nope.md"))).toThrow(/not found/);
    expect(() => readTaskFile(empty)).toThrow(/empty/);
    expect(() => readTaskFile(huge)).toThrow(/limit/);
    const base = { cwd: env.root, runDir: path.join(env.root, "r") };
    expect(() => prepareTask({ ...base, text: "a", file: empty })).toThrow(/not both/);
    expect(() => prepareTask({ ...base })).toThrow(/No task/);
    expect(fs.readFileSync(huge, "utf8")).toHaveLength(TASK_FILE_MAX + 1);
  });
});

describe("resume", () => {
  const stateOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));

  it("continues an interrupted run: keeps the run dir, redoes the unread mail, and does not resume a session that is not tagged for that mail", async () => {
    env = makeEnv();
    const s1 = await run(async () => {
      throw new Error("killed");
    });
    expect(s1.endReason).toBe("lead_failed");
    const runDir = s1.runDir;
    // Make it look like a killed process: no end reason, a wake still active, a session recorded.
    const st = stateOf(runDir);
    delete st.end_reason;
    delete st.ended_at;
    st.sessions = { lead: "sess-1" };
    st.active = { lead: { round: st.rounds, since: new Date().toISOString(), handling: [] } };
    fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(st));
    // A killed wake never consumed its mail: undo the failed wake's commit (mail back in the inbox, no claim record).
    fs.rmSync(path.join(runDir, "mail", "claims"), { recursive: true, force: true });
    const leadInbox = inboxDir(bindRunProject(env.project(), runDir, "run"), "lead");
    for (const f of fs.readdirSync(path.join(leadInbox, "read"))) fs.renameSync(path.join(leadInbox, "read", f), path.join(leadInbox, f));

    const seenSessions: (string | undefined)[] = [];
    const s2 = await runTeam({
      project: env.project(),
      resume: stateOf(runDir),
      runDir,
      log: () => {},
      invoker: async (i) => {
        seenSessions.push(i.sessionId);
        mail(i, "lead", "finished", "done");
        return OK;
      },
    });
    expect(s2.runDir).toBe(runDir);
    expect(s2.endReason).toBe("done");
    expect(seenSessions).toEqual([undefined]);
    const after = stateOf(runDir);
    expect(after.rounds).toBe(s1.rounds + 1);
    expect(after.wakes.some((w: { error?: string }) => w.error === "interrupted")).toBe(true);
    expect(events(runDir).filter((e) => e.event === "start")).toHaveLength(1);
    expect(events(runDir).some((e) => e.event === "resume")).toBe(true);
    expect(fs.readdirSync(leadInbox).filter((f) => f.includes("-user-"))).toHaveLength(0);
  });
});

describe("guard", () => {
  it("removes a protected file that an unauthorized agent created", () => {
    env = makeEnv();
    const p = env.project();
    const g = new ProtectedGuard(p);
    const f = path.join(env.repo, "AGENTS.md");
    fs.writeFileSync(f, "new");
    const v = g.check([p.agents["fe-member"]]);
    expect(v).toEqual([{ file: f, action: "removed", suspects: ["fe-member"] }]);
    expect(fs.existsSync(f)).toBe(false);
  });

  const bound = () => {
    const runDir = path.join(env.root, "run-1");
    return { runDir, p: bindRunProject(env.project(), runDir, "run") };
  };

  it("keeps the rejected version of a protected file before restoring it", () => {
    env = makeEnv();
    const { runDir, p } = bound();
    const g = new ProtectedGuard(p);
    const md = p.agents["fe-member"].agentMd;
    const original = fs.readFileSync(md, "utf8");
    fs.writeFileSync(md, "rewritten persona");
    const [v] = g.check([p.agents["fe-member"]]);
    expect(v.action).toBe("restored");
    expect(fs.readFileSync(md, "utf8")).toBe(original);
    expect(path.dirname(v.saved!)).toBe(path.join(runDir, "violations"));
    expect(path.basename(v.saved!)).toMatch(/^001-/);
    expect(fs.readFileSync(v.saved!, "utf8")).toBe("rewritten persona");
    expect(v.sha256).toBe(createHash("sha256").update("rewritten persona").digest("hex"));
  });

  it("keeps a protected file that an unauthorized agent created, then removes it", () => {
    env = makeEnv();
    const { p } = bound();
    const g = new ProtectedGuard(p);
    const f = path.join(env.repo, "AGENTS.md");
    fs.writeFileSync(f, "new");
    const [v] = g.check([p.agents["fe-member"]]);
    expect(v.action).toBe("removed");
    expect(fs.existsSync(f)).toBe(false);
    expect(fs.readFileSync(v.saved!, "utf8")).toBe("new");
  });

  it("records no content when an agent deleted a protected file", () => {
    env = makeEnv();
    const { p } = bound();
    const g = new ProtectedGuard(p);
    const md = p.agents["fe-member"].agentMd;
    fs.rmSync(md);
    const [v] = g.check([p.agents["fe-member"]]);
    expect(v.action).toBe("restored");
    expect(fs.existsSync(md)).toBe(true);
    expect(v.saved).toBeUndefined();
    expect(v.sha256).toBeUndefined();
  });

  it("numbers kept versions across guards so a resumed run does not overwrite earlier ones", () => {
    env = makeEnv();
    const { p } = bound();
    const md = p.agents["fe-member"].agentMd;
    fs.writeFileSync(md, "first"); // baseline of guard a
    const a = new ProtectedGuard(p);
    fs.writeFileSync(md, "second");
    const [v1] = a.check([p.agents["fe-member"]]);
    fs.writeFileSync(md, "third"); // baseline of guard b (a resumed run builds a new guard)
    const b = new ProtectedGuard(p);
    fs.writeFileSync(md, "fourth");
    const [v2] = b.check([p.agents["fe-member"]]);
    expect(path.basename(v1.saved!)).toMatch(/^001-/);
    expect(path.basename(v2.saved!)).toMatch(/^002-/);
    expect(fs.readFileSync(v1.saved!, "utf8")).toBe("second");
  });

  it("keeps at most MAX_KEEP_BYTES of a huge rejected file and says so", () => {
    env = makeEnv();
    const { p } = bound();
    const g = new ProtectedGuard(p);
    const md = p.agents["fe-member"].agentMd;
    fs.writeFileSync(md, Buffer.alloc(MAX_KEEP_BYTES + 10, "x"));
    const [v] = g.check([p.agents["fe-member"]]);
    expect(v.truncated).toBe(true);
    expect(fs.statSync(v.saved!).size).toBe(MAX_KEEP_BYTES);
  });
});

describe("a team of two", () => {
  it("runs from task to done with just the lead and one member, and no prompt mentions anyone else", async () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace(/ {2}qa-member:[\s\S]*$/, ""));
    const prompts: string[] = [];
    const seen: string[] = [];
    const s = await run(async (i) => {
      prompts.push(i.systemPrompt, i.userPrompt);
      seen.push(i.agent.name);
      if (i.agent.name === "lead" && seen.length === 1) mail(i, "fe-member", "do it", "task");
      else if (i.agent.name === "fe-member") mail(i, "lead", "did it");
      else mail(i, "lead", "bye", "done");
      return OK;
    });
    expect(seen).toEqual(["lead", "fe-member", "lead"]);
    expect(s.outcome).toBe("completed");
    expect(Object.keys(env.project().agents)).toEqual(["lead", "fe-member"]);
    for (const p of prompts) expect(p).not.toContain("qa-member");
  });
});


describe("a new run offered the project checkout", () => {
  const done: Invoker = async (i) => {
    mail(i, "lead", "all good", "done");
    return OK;
  };
  function withRemoteBase(): void {
    env = makeEnv();
    initGitRepo(env.repo);
    const remote = path.join(env.root, "remote.git");
    git(env.root, "init", "-q", "--bare", remote);
    git(env.repo, "remote", "add", "origin", remote);
    git(env.repo, "push", "-q", "origin", "main");
    git(env.repo, "fetch", "-q", "origin");
    git(env.repo, "remote", "set-head", "origin", "main");
  }

  it("gets its own worktree when it was not handed a plan", async () => {
    withRemoteBase();
    const s = await run(done);
    expect(s.endReason).toBe("done");
    expect(loadRunState(s.runDir).lead_workspace).toBe(true);
  });
});

describe("wake timeout safety", () => {
  it.each(["network", "unixSockets", "localBinding", "write"] as const)("counts a sandbox %s grant as external", grant => {
    env = makeEnv();
    const agent = env.project().agents.lead!;
    agent.sandbox = { network: [], unixSockets: [], localBinding: false, write: [] };
    expect(mayActExternally({ agent }, false)).toBe(false);
    if (grant === "localBinding") agent.sandbox.localBinding = true;
    else agent.sandbox[grant].push("fixture");
    expect(mayActExternally({ agent }, false)).toBe(true);
  });

  it.each(["codex", "cursor"] as const)("treats unisolated host %s as external even without tool events", runtime => {
    env = makeEnv();
    const agent = { ...env.project().agents.lead!, runtime };
    expect(mayActExternally({ agent }, true)).toBe(true);
    expect(mayActExternally({ agent, isolated: true }, true)).toBe(false);
  });

  it.each(["missing receipt", "kind only", "MCP grant", "web search grant", "web fetch grant", "mcp_tool_call", "web_search"])(
    "blocks retry, fallback and resume after timeout with %s", async mode => {
      env = makeEnv();
      env.editProjectYaml(t => t.replace("  wake_timeout_sec: 600\n", ""));
      const project = env.project();
      const lead = project.agents.lead!;
      lead.fallback = [{ runtime: "codex", model: "backup" }];
      if (mode === "MCP grant") lead.allowMcp = ["mcp__fixture__write"];
      if (mode === "web search grant") lead.allowWeb = "search";
      if (mode === "web fetch grant") lead.allowWeb = "fetch";
      const runDir = path.join(project.paths.runs, "timeout");
      const task = prepareTask({ text: "test", cwd: env.root, runDir });
      const seen: number[] = [];
      const invoker: Invoker = async i => {
        seen.push(i.timeoutSec);
        if (mode === "mcp_tool_call" || mode === "web_search") i.observeTool?.({ type: "item.completed", tool: mode });
        return {
          ...OK, ok: false, exitCode: null, timedOut: mode !== "kind only",
          ...(mode === "kind only" ? { kind: "timeout" as const } : {}),
          ...(mode === "missing receipt" || mode === "kind only" ? {} : { noExternalEffects: true as const }),
        };
      };
      const opts = { runDir, invoker, log: () => {}, sleep: async () => {} };
      const first = await runTeam({ ...opts, project, task });
      expect(first.failure?.error).toMatch(/reconcile.*timed-out/);
      expect(events(runDir)).toContainEqual(expect.objectContaining({ reason: "timeout_unconfirmed" }));
      const resumed = await runTeam({ ...opts, project: env.project(), resume: loadRunState(runDir) });
      expect(resumed.failure?.error).toMatch(/reconcile/);
      expect(seen).toEqual([1800]);
    },
  );

  it("retains the timeout on a confirmed local retry and fallback", async () => {
    env = makeEnv();
    env.editProjectYaml(t => t.replace("wake_timeout_sec: 600", "wake_timeout_sec: 45"));
    const project = env.project();
    project.dispatcher.retry = 1;
    project.agents.lead!.fallback = [{ runtime: "codex", model: "backup" }];
    const runDir = path.join(project.paths.runs, "safe");
    const task = prepareTask({ text: "test", cwd: env.root, runDir });
    const seen: number[] = [];
    const result = await runTeam({ project, task, runDir, log: () => {}, sleep: async () => {}, invoker: async i => {
      seen.push(i.timeoutSec);
      if (seen.length < 3) return { ...OK, ok: false, timedOut: true, kind: "timeout", noExternalEffects: true };
      expect(i.agent.model).toBe("backup");
      mail(i, "lead", "all good", "done");
      return OK;
    } });
    expect(result.endReason).toBe("done");
    expect(seen).toEqual([45, 45, 45]);
  });
});
