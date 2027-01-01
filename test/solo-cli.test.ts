import { readRecovery } from "../src/recovery.js";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listRunLocks } from "../src/project-lock.js";
import { loadRunState, newRunState, saveRunState } from "../src/run-store.js";
import { initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const tsx = path.join(here, "..", "node_modules", ".bin", "tsx");
const fake = path.join(here, "fixtures", "runtime", "fake-claude.mjs");

let env: TestEnv;
afterEach(() => env?.cleanup());

/** The real CLI with a scripted stand-in for `claude`. */
function setup(script: object, o: { noCodex?: boolean } = {}) {
  env = makeEnv();
  const bin = path.join(env.root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  if (!o.noCodex) fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${fake.replace("fake-claude", "fake-codex")}" "$@"\n`, { mode: 0o755 });
  const scriptFile = path.join(env.root, "script.json");
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  // noCodex: a PATH with only node, the fake claude and the system tools, so a `codex` binary is certainly missing.
  if (o.noCodex) fs.symlinkSync(process.execPath, path.join(bin, "node"));
  const vars = { ...process.env, PATH: o.noCodex ? `${bin}:/usr/bin:/bin` : `${bin}:${process.env.PATH}`, FAKE_SCRIPT: scriptFile };
  const sync = (args: string[], cwd?: string) => {
    const r = spawnSync(tsx, [cli, "--home", env.home, ...args], { encoding: "utf8", env: vars, cwd, stdio: ["ignore", "pipe", "pipe"] });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { sync, start: (args: string[]) => promisify(execFile)(tsx, [cli, "--home", env.home, ...args], { env: vars }) };
}

/** Add `name` to the global library only (not to the demo project). */
function addGlobalAgent(name: string) {
  write(path.join(env.config, "agents", name, "AGENT.md"), `# ${name}\n\nYou clarify requirements.\n`);
  fs.appendFileSync(path.join(env.config, "preferences.yaml"), `  ${name}:\n    runtime: claude-code\n    agent_md: agents/${name}/AGENT.md\n    memory: { global: agents/${name}/memory }\n`);
}

describe("solo.default_agent", { timeout: 60_000 }, () => {
  it.each([
    [[], "fe-member"],
    [["--agent", "lead"], "lead"],
    [["--team"], undefined],
  ] as const)("selects the right owner with %j", (flags, owner) => {
    const t = setup({ calls: [{ agent: owner ?? "lead", mail: [{ type: "done", outcome: "completed" }] }] });
    env.editProjectYaml(y => y + "\nsolo: { default_agent: fe-member }\n");
    if (!owner) initGitRepo(env.repo);
    const result = t.sync(["run", "x", "-p", "demo", ...flags]);
    expect(result.code, result.err).toBe(0);
    const runs = env.project().paths.runs;
    const state = loadRunState(path.join(runs, fs.readdirSync(runs)[0]!));
    expect(state.solo_agent).toBe(owner);
    expect(state.wakes.map(w => w.agent)).toEqual([owner ?? "lead"]);
  });

  it("AC27 refuses Team before taking a run lock when worktrees are unavailable", () => {
    const t = setup({ calls: [] });
    const result = t.sync(["run", "x", "-p", "demo", "--team"]);
    expect(result.code).not.toBe(0);
    expect(result.err).toMatch(/Team requires Git worktree isolation/);
    const project = env.project();
    expect(fs.existsSync(project.paths.runs) ? fs.readdirSync(project.paths.runs) : []).toEqual([]);
  });

  it("rejects conflicting flags, a single-member team and an unknown default", () => {
    const t = setup({ calls: [] });
    const run = (...args: string[]) => t.sync(["run", "x", "-p", "demo", ...args]).err;
    expect(run("--team", "--agent", "lead")).toMatch(/--team.*--agent/);
    env.editProjectYaml(y => y.replace(/ {2}fe-member:[\s\S]*$/, ""));
    expect(run("--team")).toMatch(/--team.*at least two/);
    env.editProjectYaml(y => y + "\nsolo: { default_agent: missing }\n");
    expect(run()).toMatch(/solo.default_agent.*missing/);
  });
});

describe("one-agent projects", { timeout: 60_000 }, () => {
  it("starts Solo without --agent, keeps the owner through fallback, and reports it in status", () => {
    const t = setup({ calls: [
      { agent: "lead", fail: "rate_limit" },
      { agent: "lead", mail: [{ type: "done", outcome: "completed" }] },
    ] }, { noCodex: true });
    env.editProjectYaml((y) => y.replace(/ {2}fe-member:[\s\S]*$/, "    fallback: [{ model: haiku }]\n"));
    const r = t.sync(["run", "x", "-p", "demo"]);
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining("solo: lead") });
    const runs = env.project().paths.runs;
    const [id] = fs.readdirSync(runs);
    const state = loadRunState(path.join(runs, id!));
    expect(state.solo_agent).toBe("lead");
    expect(state.wakes).toMatchObject([{ agent: "lead", ok: false }, { agent: "lead", ok: true, model: "haiku" }]);
    const status = t.sync(["status", "-p", "demo", "--json"]);
    expect(JSON.parse(status.out).run).toMatchObject({ solo_agent: "lead", outcome: "completed" });
  });
});

describe("run --agent", { timeout: 60_000 }, () => {
  it("runs one member alone to its done and exits 0", () => {
    const t = setup({ calls: [{ agent: "fe-member", mail: [{ type: "done", subject: "r", outcome: "completed" }] }] });
    const r = t.sync(["run", "tidy the form", "--agent", "fe-member", "-p", "demo"]);
    expect(r.code).toBe(0);
    const runs = env.project().paths.runs;
    const [id] = fs.readdirSync(runs);
    expect(loadRunState(path.join(runs, id!)).solo_agent).toBe("fe-member");
  });

  it("names the members when the agent is not one of them, and points a global-only agent to `call`", () => {
    const t = setup({ calls: [] });
    addGlobalAgent("pm");
    const none = t.sync(["run", "x", "--agent", "nobody", "-p", "demo"]);
    expect(none.code).toBe(1);
    expect(none.err).toMatch(/lead, fe-member, qa-member/);
    const pm = t.sync(["run", "x", "--agent", "pm", "-p", "demo"]);
    expect(pm.code).toBe(1);
    expect(pm.err).toMatch(/agent-lyceum call pm/);
    expect(fs.existsSync(env.project().paths.runs) ? fs.readdirSync(env.project().paths.runs) : []).toEqual([]);
  });

  it("warns that --assume-defaults has no effect", () => {
    const t = setup({ calls: [{ agent: "fe-member", mail: [{ type: "done", subject: "r", outcome: "completed" }] }] });
    const r = t.sync(["run", "x", "--agent", "fe-member", "--assume-defaults", "-p", "demo"]);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/--assume-defaults.*ignored/);
  });
});

it("diagnoses a team run whose project now has one agent", () => {
  const t = setup({ calls: [] }, { noCodex: true });
  const project = env.project();
  const runDir = path.join(project.paths.runs, "old-team");
  saveRunState(runDir, newRunState({ run_id: "old-team", project: project.name, end_reason: "waiting" }));
  env.editProjectYaml((text) => text.replace(/ {2}fe-member:[\s\S]*$/, ""));

  const result = t.sync(["resume", "old-team", "-p", "demo"]);
  expect(result.code).toBe(1);
  expect(result.err).toMatch(/started as a team run.*now has only one agent/i);
  expect(fs.readdirSync(runDir)).toEqual(["state.json"]);
  expect(listRunLocks(project.paths.root)).toEqual([]);
});

describe("resume of a solo run", { timeout: 60_000 }, () => {
  it.each([false, true])("checks only the solo runtime (default=%s)", useDefault => {
    const t = setup({ calls: [] }, { noCodex: true }); // the fake claude fails: the solo run ends without done and can be resumed
    env.editProjectYaml((y) => y.replace("  qa-member:\n    can_message", "  qa-member:\n    runtime: codex\n    can_message"));
    if (useDefault) env.editProjectYaml(y => y + "\nsolo: { default_agent: fe-member }\n");
    const first = t.sync(["run", "x", ...(useDefault ? [] : ["--agent", "fe-member"]), "-p", "demo"]);
    expect(first.err).not.toMatch(/codex not found/);
    const runs = env.project().paths.runs;
    const [id] = fs.readdirSync(runs);
    expect(loadRunState(path.join(runs, id!)).end_reason).not.toBe("done");
    const r = t.sync(["resume", "-p", "demo"]);
    expect(r.err).not.toMatch(/codex not found/);
    expect(r.err).not.toMatch(/^ERROR/m);
    expect(fs.readdirSync(runs)).toEqual([id]); // the same run, continued
    // A team run still needs every runtime.
    expect(t.sync(["run", "x", ...(useDefault ? ["--team"] : []), "-p", "demo"]).err).toMatch(/codex not found/);
  });
});

describe("call", { timeout: 60_000 }, () => {
  it("prints only the answer on stdout, keeps a record, and takes no project lock", () => {
    const t = setup({ calls: [{ agent: "pm", result: "ask the owner first" }] });
    addGlobalAgent("pm");
    const r = t.sync(["call", "pm", "is this ready to build?", "--dir", env.repo]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("ask the owner first");
    expect(r.err).toMatch(/Calling pm/);
    const calls = path.join(env.home, "calls");
    const [id] = fs.readdirSync(calls).filter((n) => !n.startsWith("."));
    expect(fs.readFileSync(path.join(calls, id!, "result.md"), "utf8")).toMatch(/ask the owner first/);
    expect(fs.readFileSync(path.join(calls, id!, "task.md"), "utf8")).toBe("is this ready to build?");
    expect(listRunLocks(env.project().paths.root)).toEqual([]);
    expect(fs.existsSync(path.join(calls, ".lock-pm"))).toBe(false);
  });

  it("works without any registered project, in the current directory, with --task-file", () => {
    const t = setup({ calls: [{ agent: "pm", result: "fine" }] });
    addGlobalAgent("pm");
    const elsewhere = path.join(env.root, "elsewhere");
    fs.mkdirSync(elsewhere);
    write(path.join(elsewhere, "ask.md"), "review the plan\n");
    const r = t.sync(["call", "pm", "--task-file", "ask.md"], elsewhere);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("fine");
  });

  it("exits 1 for a failed call, an unknown agent, no task and both task forms", () => {
    const t = setup({ calls: [] }); // the fake claude fails: no scripted call
    addGlobalAgent("pm");
    expect(t.sync(["call", "pm", "x", "--dir", env.repo]).code).toBe(1);
    const unknown = t.sync(["call", "nobody", "x"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toMatch(/Global agents: .*pm/);
    expect(t.sync(["call", "pm"]).code).toBe(1);
    expect(t.sync(["call", "pm", "x", "--task-file", "y.md"]).err).toMatch(/either/);
  });
});

describe("solo pipeline", { timeout: 120_000 }, () => {
  const withPolicy = (text: string) => text + "\n## Review policy\ncross_runtime: inherit\nsource: task";
  const configureReview = () => env.editProjectYaml(y =>
    y.replace("  qa-member:\n    can_message", "  qa-member:\n    runtime: codex\n    can_message").trimEnd() +
    "\nverify:\n  cross_runtime: false\n  commands: [{name: test, run: 'true'}]\n");
  const turnOnPipeline = () => env.editProjectYaml(y => y + "solo:\n  pipeline:\n    enabled: true\n    reviewer: qa-member\n");
  const enablePipeline = () => {
    configureReview();
    turnOnPipeline();
  };
  const lastRun = () => {
    const runs = env.project().paths.runs;
    const [id] = fs.readdirSync(runs);
    return loadRunState(path.join(runs, id!));
  };

  it.each(["restart", "race", "cancel", "bounded", "fix", "signal"])("quota resume: %s", async mode => {
    const t = setup({ calls: [
      ...(mode === "fix" ? [
        { agent: "fe-member", writes: { "src/web/new.txt": "first\n" }, mail: [{ type: "done", outcome: "completed" }] },
        { agent: "qa-member", result: "FINDING: blocking in-scope | add a test\nREVIEW_VERDICT: changes_requested" },
      ] : []),
      { agent: "fe-member", fail: "quotaSoon" },
      mode === "bounded" ? { agent: "fe-member", fail: "quotaSoon" } :
        { agent: "fe-member", writes: { "src/web/new.txt": "x\n" }, mail: [{ type: "done", outcome: "completed" }] },
      { agent: "qa-member", result: "Looks right.\nREVIEW_VERDICT: pass" },
    ] });
    initGitRepo(env.repo);
    enablePipeline();
    env.editProjectYaml(y => y.replace("  retry: 2", "  quota_resume: { enabled: true }\n  retry: 0"));
    const original = t.start(["run", withPolicy("quota"), "--agent", "fe-member", "-p", "demo"]).catch(e => e);
    await Promise.race([
      vi.waitFor(() => expect(lastRun().quota_resume?.status).toBe("pending"), { timeout: 30000 }),
      original.then(result => { throw new Error(result.stdout + result.stderr); }),
    ]);
    const state = lastRun();
    expect(Date.parse(state.quota_resume!.dueAt)).toBeGreaterThan(Date.now());
    const dir = path.join(env.project().paths.runs, state.run_id);
    const args = ["resume", state.run_id, "-p", "demo"];
    const count = () => Number(fs.readFileSync(path.join(env.root, "script.json.count"), "utf8"));
    await vi.waitFor(() => expect(listRunLocks(env.project().paths.root)).toHaveLength(0), { timeout: 10_000 });
    if (mode === "signal") {
      process.kill(state.pid!, "SIGTERM");
      await original;
      expect(lastRun().quota_resume?.status).toBe("cancelled");
      return;
    }
    // Simulate a dead dispatcher and a reset during downtime.
    process.kill(state.pid!, "SIGKILL");
    await original;
    expect(listRunLocks(env.project().paths.root)).toHaveLength(0);
    state.quota_resume!.dueAt = new Date(Date.now() + (mode === "restart" ? 3000 : -1000)).toISOString();
    saveRunState(dir, state);
    const restore = [...args, "--wait-quota"];
    if (mode === "cancel") {
      expect(t.sync([...args, "--cancel-quota"]).code).toBe(130);
      expect(t.sync(restore).code).toBe(1);
      expect(lastRun().end_reason).toBe("cancelled");
      expect(count()).toBe(1);
      return;
    }
    if (mode === "race") {
      const results = await Promise.allSettled([t.start(restore), t.start(args)]);
      expect(results.some(r => r.status === "fulfilled"), JSON.stringify(results)).toBe(true);
    } else {
      const r = t.sync(restore);
      if (mode !== "bounded") expect(r.code, r.err + r.out).toBe(0);
    }
    expect(lastRun().quota_resume?.status).toBe("consumed");
    expect(t.sync(restore).code).toBe(1);
    if (mode === "bounded") {
      expect(lastRun().end_reason).toBe("lead_failed");
      expect(count()).toBe(2);
    } else {
      expect(lastRun()).toMatchObject({ outcome: "completed", review: "pass" });
      expect(count()).toBe(mode === "fix" ? 5 : 3);
      if (mode === "fix") {
        const events = readRecovery(dir);
        expect(events.filter(e => e.source === "review").map(e => e.data.verdict)).toEqual(["changes_requested", "pass"]);
        expect(events.filter(e => e.source === "followup")).toHaveLength(1);
      }
    }
  });

  it.each([false, true])("reviews a finished solo run with the configured reviewer (default=%s)", useDefault => {
    const t = setup({ calls: [
      { agent: "fe-member", writes: { "src/web/new.txt": "x\n" }, mail: [{ type: "done", subject: "r", outcome: "completed" }] },
      { agent: "qa-member", result: "Looks right.\nREVIEW_VERDICT: pass" },
    ] });
    initGitRepo(env.repo);
    enablePipeline();
    if (useDefault) env.editProjectYaml(y => y.replace("solo:\n", "solo:\n  default_agent: fe-member\n").replace("cross_runtime: false", "cross_runtime: true"));
    const persona = path.join(env.project().paths.agentsDir, "qa-member/personas/web");
    write(path.join(persona, "AGENT.md"), "Check web behavior.");
    write(path.join(persona, "persona.yaml"), 'scope: ["src/web/**"]');
    const r = t.sync(["run", withPolicy("add a file"), ...(useDefault ? [] : ["--agent", "fe-member"]), "-p", "demo"]);
    expect(r.out).toContain("review: pass");
    expect(r.code).toBe(0);
    expect(lastRun()).toMatchObject({ outcome: "completed", review: "pass", needs_human_review: false });
    const run = path.join(env.project().paths.runs, lastRun().run_id);
    const manifests = fs.readdirSync(run).filter(name => name.startsWith("review-context-"));
    expect(manifests).toHaveLength(1);
    const state = lastRun();
    expect(state.deliveries?.at(-1)).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(path.join(run, manifests[0]!), "utf8"))).toMatchObject({
      persona: "web", head: state.result_branch?.head, delivery_id: state.deliveries?.at(-1),
    });
  });

  it("requires independent review for a multi-member Solo default without a pipeline", () => {
    const t = setup({ calls: [{ agent: "fe-member", writes: { "src/web/new.txt": "x\n" }, mail: [{ type: "done", outcome: "completed" }] }] });
    initGitRepo(env.repo);
    env.editProjectYaml(y => y + "\nsolo: { default_agent: fe-member }\nverify: { cross_runtime: true }\n");
    t.sync(["run", withPolicy("add a file"), "-p", "demo"]);
    expect(lastRun()).toMatchObject({ solo_agent: "fe-member", outcome: "partial", outcome_note: expect.stringContaining("pending review") });
  });

  it("does not finish partial pending review under verify.cross_runtime; a refused review is left to a human", () => {
    // The pipeline takes over independent review after delivery.
    const t = setup({ calls: [{ agent: "lead", writes: { "src/web/new.txt": "x\n" }, mail: [{ type: "done", subject: "r", outcome: "completed" }] }] });
    initGitRepo(env.repo);
    env.editProjectYaml((y) => `${y.replace(/ {2}fe-member:[\s\S]*$/, "").trimEnd()}\nverify:\n  cross_runtime: true\nsolo:\n  pipeline:\n    enabled: true\n    reviewer: qa-member\n`);
    const r = t.sync(["run", withPolicy("add a file"), "-p", "demo"]);
    // qa-member runs on the implementer's runtime, so the cross-runtime policy refuses the review: that is skipped, never a deadlock.
    expect(r.out).toContain("review: skipped");
    expect(r.out).toContain("needs a human review");
    expect(lastRun()).toMatchObject({ outcome: "completed", review: "skipped", needs_human_review: true });
    expect(lastRun().outcome_note ?? "").not.toContain("pending review");
  });

  it("reopens the run with the findings on changes_requested, then reviews the fix", () => {
    const t = setup({ calls: [
      { agent: "fe-member", writes: { "src/web/new.txt": "x\n" }, mail: [{ type: "done", subject: "r", outcome: "completed" }] },
      { agent: "qa-member", result: "Missing a test.\nFINDING: blocking in-scope | add a test\nREVIEW_VERDICT: changes_requested" },
      { agent: "fe-member", writes: { "src/web/fix.txt": "y\n" }, mail: [{ type: "done", subject: "fixed", outcome: "completed" }] },
      { agent: "qa-member", result: "Fixed.\nREVIEW_VERDICT: pass" },
    ] });
    initGitRepo(env.repo);
    enablePipeline();
    const r = t.sync(["run", withPolicy("add a file"), "--agent", "fe-member", "-p", "demo"]);
    expect(r.out).toContain("review: pass (2 rounds)");
    const state = lastRun();
    expect(state).toMatchObject({ review: "pass", needs_human_review: false });
    expect(state.reopened).toHaveLength(1);
  });

  it("runs and gates a Solo pipeline with two roles on one model", () => {
    const t = setup({ calls: [
      { agent: "fe-member", writes: { "src/web/new.txt": "x" }, mail: [{ type: "done", outcome: "completed", body: "## Result\nAdded file\n## Files\nsrc/web/new.txt\n## Verification\ntest\n## Decisions\nNone\n## Not done\nNone" }] },
      { agent: "qa-member", result: "REVIEW_VERDICT: pass" },
    ] });
    initGitRepo(env.repo);
    enablePipeline();
    env.editProjectYaml(y => y.replace("  fe-member:\n", "  fe-member:\n    model: gpt-5\n    runtime: codex\n")
      .replace("  qa-member:\n", "  qa-member:\n    model: gpt-5\n"));
    const r = t.sync(["run", withPolicy("add a file"), "--agent", "fe-member", "-p", "demo"]);
    expect(r.out, r.err).toContain("review: pass");
    expect(lastRun()).toMatchObject({ review: "pass", needs_human_review: false });
    const gate = t.sync(["review", "gate", lastRun().run_id, "-p", "demo", "--json"]);
    expect(JSON.parse(gate.out)).toMatchObject({ ok: true, entry: { reviewer_model: "gpt-5", impl_runtime: "codex", reviewer_runtime: "codex" } });
  });

  it("never wakes a Solo reviewer fallback on the implementation runtime", () => {
    const t = setup({ calls: [
      { agent: "fe-member", writes: { "src/web/new.txt": "x" }, mail: [{ type: "done", outcome: "completed" }] },
      { agent: "qa-member", fail: "rate_limit" },
      { agent: "qa-member", result: "REVIEW_VERDICT: pass" },
    ] });
    initGitRepo(env.repo);
    enablePipeline();
    env.editProjectYaml(y => y.replace("    runtime: codex", "    runtime: codex\n    fallback: [{runtime: claude-code}]"));
    const r = t.sync(["run", withPolicy("add a file"), "--agent", "fe-member", "-p", "demo"]);
    expect(r.out, r.err).toContain("review: skipped (0 rounds)");
    expect(lastRun()).toMatchObject({ review: "skipped", needs_human_review: true });
    expect(fs.readFileSync(path.join(env.root, "script.json.count"), "utf8").trim()).toBe("2");
  });

  it.each([false, true])("renews an exhausted delivery and pins its runtime (changed tree=%s)", changed => {
    const done = (writes: Record<string, string>) => ({ agent: "fe-member", writes, mail: [{ type: "done", subject: "result", outcome: "completed" }] });
    const reject = { agent: "qa-member", result: "FINDING: blocking in-scope | add tests\nREVIEW_VERDICT: changes_requested" };
    const t = setup({ calls: [
      done({ "src/web/new.txt": "x" }), reject, done({ "src/web/fix.txt": "y" }), reject,
      { agent: "qa-member", result: JSON.stringify({
        originalPlan:"missing",basis:"task requests a file",decisions:"none",design:"retain file, add coverage",
        checks:["task","followup-1"].map(id=>({id,diff:"file added",tests:"checks pass but coverage missing"})),
        findings:["1.1","2.1"].map(id=>({id,status:"unresolved",cause:"implementation",evidence:"tests missing"})),
        decision:"keep",authority:"confirmed",reason:"in scope",next:"add regression tests",affected:["task"],
        regression:"read file",risks:"coverage",options:[],recommendation:"test the file",
      }) },
      done({ "src/web/test.txt": "first" }), reject, done({ "src/web/test.txt": "second" }), reject,
      done(changed ? { "src/web/new.txt": "z" } : {}), { agent: "qa-member", result: "REVIEW_VERDICT: pass" },
    ] });
    initGitRepo(env.repo);
    enablePipeline();
    env.editProjectYaml(y => y
      .replace("  fe-member:\n", "  fe-member:\n    fallback: [{runtime: codex, model: gpt-5}]\n")
      .replace("cross_runtime: false", "cross_runtime: true")
      .replace("commands: [", "commands: [{name: type-check, run: 'true'}, {name: lint, run: 'true'}, "));

    const first = t.sync(["run", withPolicy("add a file"), "--agent", "fe-member", "-p", "demo"]);
    expect(first.out, first.err).toContain("Skipping fallback codex");
    expect(first.out, first.err).toContain("review: exhausted (4 rounds)");
    const previous = lastRun();
    const manual = t.sync(["review", "submit", previous.run_id, "--reviewer", "qa-member", "-p", "demo"]);
    expect(manual.code).not.toBe(0);
    expect(manual.err + manual.out).toContain("review budget");
    expect(first.out).toContain("gate=rejected(retry-limit)");
    env.editProjectYaml(y => y.replace("  fe-member:\n", "  fe-member:\n    runtime: codex\n"));
    const args = ["resume", previous.run_id, "-p", "demo"];
    const replay = t.sync([...args, withPolicy("add a file")]);
    expect(replay.err).toContain("budget exhausted");
    expect(lastRun().wakes).toHaveLength(previous.wakes.length);
    const file = path.join(env.root, "followup.md");
    write(file, withPolicy("update the response"));
    const next = t.sync([...args, "--task-file", file]);
    expect(next.out, next.err).toContain("review: pass (1 round)");
    expect(lastRun().result_branch?.head).not.toBe(previous.result_branch?.head);
    const verification = lastRun().verify!.at(-1)!;
    expect(verification.commands.map(c => c.exit)).toEqual([0, 0, 0]);
    expect(verification.diff_hash === previous.verify!.at(-1)!.diff_hash).toBe(!changed);
    expect(next.out).toContain("gate=passed");
    expect(lastRun().wakes.at(-1)?.runtime).toBe("claude-code");
    const report = t.sync(["eval", "tasks", "--run", previous.run_id, "-p", "demo", "--json"]);
    expect(JSON.parse(report.out).tasks[0]).toMatchObject({
      changesRequested: 4, verification: "pass", review: "pass",
      pipeline: { rounds: 1, changesRequested: 0, historicalVerdicts: ["changes_requested", "changes_requested", "changes_requested", "changes_requested", "pass"] },
    });

    env.editProjectYaml(y => y.replace("    runtime: codex\n    can_message", "    runtime: claude-code\n    can_message"));
    const beforeReplay = lastRun().wakes.length;
    const earlier = t.sync([...args, withPolicy("add a file")]);
    expect(earlier.err).toContain("Earlier delivery replayed");
    expect(earlier.err).toContain("review budget exhausted");
    expect(earlier.err).toContain("no independent reviewer runtime");
    expect(lastRun().wakes).toHaveLength(beforeReplay);
  });

  describe("resume re-enters a pending pipeline review", () => {
    const reply = "Missing a test.\nFINDING: blocking in-scope | add a test\nFINDING: nit out-of-scope | rename x\nREVIEW_VERDICT: changes_requested";
    const done = { agent: "fe-member", writes: { "src/web/new.txt": "x\n" }, mail: [{ type: "done", subject: "r", outcome: "completed" }] };
    /** A finished solo run (no pipeline yet) whose ledger already holds a v2 changes_requested review and its stored reply: the process stopped before the fix started. */
    const interrupted = (t: ReturnType<typeof setup>) => {
      initGitRepo(env.repo);
      configureReview();
      t.sync(["run", withPolicy("add a file"), "--agent", "fe-member", "-p", "demo"]);
      const runs = env.project().paths.runs;
      const [id] = fs.readdirSync(runs);
      const dir = path.join(runs, id!);
      rewrite([done, { agent: "qa-member", result: reply }]);
      const review = t.sync(["review", "submit", id!, "--reviewer", "qa-member", "-p", "demo"]);
      expect(review.code, review.err).toBe(0);
      return { id: id!, dir };
    };
    const rewrite = (calls: (object | null)[]) => fs.writeFileSync(path.join(env.root, "script.json"), JSON.stringify({ calls }));
    const count = () => Number(fs.readFileSync(path.join(env.root, "script.json.count"), "utf8"));

    it("rejects an overlapping resume while the original run is reviewing the same head", async () => {
      const t = setup({ calls: [done, { agent: "qa-member", waitForRelease: true, result: "REVIEW_VERDICT: pass" }] });
      initGitRepo(env.repo);
      enablePipeline();
      const first = t.start(["run", withPolicy("add a file"), "--agent", "fe-member", "-p", "demo"]);
      try {
        await vi.waitFor(() => expect(count()).toBe(2), { timeout: 20_000 });
        const other = t.sync(["resume", lastRun().run_id, "-p", "demo"]);
        expect(other.err).toContain("is still running");
        expect(other.code).toBe(1);
        expect(count()).toBe(2);
      } finally {
        fs.writeFileSync(path.join(env.root, "script.json.release"), "");
        await first;
      }
      expect(lastRun().review).toBe("pass");
    });

    it("reviews the new head after resuming an interrupted fix without follow-up text", () => {
      const t = setup({ calls: [done, { agent: "qa-member", result: reply }] });
      initGitRepo(env.repo);
      enablePipeline();
      // No scripted implementer call yet, so the fix stops before reporting done.
      t.sync(["run", withPolicy("add a file"), "--agent", "fe-member", "-p", "demo"]);
      const stopped = lastRun();
      expect(stopped.end_reason).not.toBe("done");
      expect(stopped).toMatchObject({ review: "skipped", review_reason: "fix-failed" });
      rewrite([...Array(count()).fill(null),
        { agent: "fe-member", writes: { "src/web/fix.txt": "y\n" }, mail: [{ type: "done", subject: "fixed", outcome: "completed" }] },
        { agent: "qa-member", result: "REVIEW_VERDICT: pass" },
      ]);
      const runDir = path.join(env.project().paths.runs, stopped.run_id);
      stopped.sessions = {};
      saveRunState(runDir, stopped);
      const r = t.sync(["resume", stopped.run_id, "-p", "demo"]);
      expect(r.code, r.err + r.out).toBe(0);
      expect(r.out).toContain("review: pass");
      expect(lastRun()).toMatchObject({ review: "pass", needs_human_review: false });
      expect(lastRun().review_reason).toBeUndefined();
      expect(lastRun().deliveries).toEqual(stopped.deliveries);
      expect(r.out).toContain("remaining=1");
      const rows = readRecovery(runDir);
      expect(rows.filter((e) => e.source === "review-input")).toHaveLength(2);
      expect(rows.filter((e) => e.source === "review").map((e) => e.data.verdict)).toEqual(["changes_requested", "pass"]);
      expect(rows.filter((e) => e.source === "followup")).toHaveLength(1);
      expect(rows.filter((e) => e.source === "input").at(-1)?.data.userPrompt).toContain("add a test");
    });

    it("starts the fix round with the stored blocking finding when state.review is unset", () => {
      const t = setup({ calls: [done] });
      const { id, dir } = interrupted(t);
      turnOnPipeline();
      rewrite([done, null, { agent: "fe-member", writes: { "src/web/fix.txt": "y\n" }, mail: [{ type: "done", subject: "fixed", outcome: "completed" }] }, { agent: "qa-member", result: "Fixed.\nREVIEW_VERDICT: pass" }]);
      const r = t.sync(["resume", id, "-p", "demo"]);
      expect(r.out).not.toContain("already finished");
      expect(r.out).toContain("review: pass");
      expect(r.code).toBe(0);
      expect(loadRunState(dir)).toMatchObject({ review: "pass", needs_human_review: false });
      const followup = fs.readFileSync(path.join(dir, "followups", "1.md"), "utf8");
      expect(followup).toContain("- add a test");
      expect(followup).not.toContain("rename x");
    });

    it("keeps the already-finished answer when state.review is set, without calling the reviewer", () => {
      const t = setup({ calls: [done] });
      const { id, dir } = interrupted(t);
      turnOnPipeline();
      const s = loadRunState(dir);
      s.review = "pass";
      saveRunState(dir, s);
      const before = count();
      const r = t.sync(["resume", id, "-p", "demo"]);
      expect(r.out).toContain("already finished (done); nothing to resume");
      expect(r.code).toBe(0);
      expect(count()).toBe(before);
    });

    it("keeps the already-finished answer in a project without the pipeline", () => {
      const t = setup({ calls: [done] });
      const { id, dir } = interrupted(t);
      const before = count();
      const r = t.sync(["resume", id, "-p", "demo"]);
      expect(r.out).toContain("already finished (done); nothing to resume");
      expect(r.code).toBe(0);
      expect(count()).toBe(before);
      expect("review" in loadRunState(dir)).toBe(false);
    });
  });
});
