import { readRecovery } from "../src/recovery.js";
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listRunLocks } from "../src/project-lock.js";
import { appendEntry, ledgerPath, LedgerEntrySchema } from "../src/review-ledger.js";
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
  write(path.join(env.home, "agents", name, "AGENT.md"), `# ${name}\n\nYou clarify requirements.\n`);
  fs.appendFileSync(path.join(env.home, "team.yaml"), `  ${name}:\n    runtime: claude-code\n    agent_md: agents/${name}/AGENT.md\n    memory: { global: agents/${name}/memory }\n`);
}

describe("one-agent projects", { timeout: 60_000 }, () => {
  it("starts Solo without --agent, keeps the owner through fallback, and reports it in status", () => {
    const t = setup({ calls: [
      { agent: "lead", fail: "rate_limit" },
      { agent: "lead", mail: [{ type: "done", outcome: "completed" }] },
    ] }, { noCodex: true });
    env.editProjectYaml((y) => y.replace(/  fe-member:[\s\S]*$/, "    fallback: [{ model: haiku }]\n"));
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
  it("checks only the solo agent's runtime, not a teammate's that is not installed", () => {
    const t = setup({ calls: [] }, { noCodex: true }); // the fake claude fails: the solo run ends without done and can be resumed
    env.editProjectYaml((y) => y.replace("  qa-member:\n    can_message", "  qa-member:\n    runtime: codex\n    can_message"));
    const first = t.sync(["run", "x", "--agent", "fe-member", "-p", "demo"]);
    expect(first.err).not.toMatch(/codex not found/);
    const runs = env.project().paths.runs;
    const [id] = fs.readdirSync(runs);
    expect(loadRunState(path.join(runs, id!)).end_reason).not.toBe("done");
    const r = t.sync(["resume", "-p", "demo"]);
    expect(r.err).not.toMatch(/codex not found/);
    expect(r.err).not.toMatch(/^ERROR/m);
    expect(fs.readdirSync(runs)).toEqual([id]); // the same run, continued
    // A team run still needs every runtime.
    expect(t.sync(["run", "x", "-p", "demo"]).err).toMatch(/codex not found/);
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
  const enablePipeline = () => env.editProjectYaml((y) => `${y.trimEnd()}\nsolo:\n  pipeline:\n    enabled: true\n    reviewer: qa-member\n`);
  const lastRun = () => {
    const runs = env.project().paths.runs;
    const [id] = fs.readdirSync(runs);
    return loadRunState(path.join(runs, id!));
  };

  it("reviews a finished solo run with the configured reviewer and records the pass", () => {
    const t = setup({ calls: [
      { agent: "fe-member", writes: { "src/web/new.txt": "x\n" }, mail: [{ type: "done", subject: "r", outcome: "completed" }] },
      { agent: "qa-member", result: "Looks right.\nREVIEW_VERDICT: pass" },
    ] });
    initGitRepo(env.repo);
    enablePipeline();
    const r = t.sync(["run", "add a file", "--agent", "fe-member", "-p", "demo"]);
    expect(r.out).toContain("review: pass");
    expect(r.code).toBe(0);
    expect(lastRun()).toMatchObject({ outcome: "completed", review: "pass", needs_human_review: false });
  });

  it("does not finish partial pending review under verify.cross_runtime; a refused review is left to a human", () => {
    // One agent plus `cross_runtime: true` is the project shape that makes a Solo delivery wait for review (require_solo_review).
    const t = setup({ calls: [{ agent: "lead", writes: { "src/web/new.txt": "x\n" }, mail: [{ type: "done", subject: "r", outcome: "completed" }] }] });
    initGitRepo(env.repo);
    env.editProjectYaml((y) => `${y.replace(/ {2}fe-member:[\s\S]*$/, "").trimEnd()}\nverify:\n  cross_runtime: true\nsolo:\n  pipeline:\n    enabled: true\n    reviewer: qa-member\n`);
    const r = t.sync(["run", "add a file", "-p", "demo"]);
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
    const r = t.sync(["run", "add a file", "--agent", "fe-member", "-p", "demo"]);
    expect(r.out).toContain("review: pass (2 rounds)");
    const state = lastRun();
    expect(state).toMatchObject({ review: "pass", needs_human_review: false });
    expect(state.reopened).toHaveLength(1);
  });

  describe("resume re-enters a pending pipeline review", () => {
    const reply = "Missing a test.\nFINDING: blocking in-scope | add a test\nFINDING: nit out-of-scope | rename x\nREVIEW_VERDICT: changes_requested";
    const done = { agent: "fe-member", writes: { "src/web/new.txt": "x\n" }, mail: [{ type: "done", subject: "r", outcome: "completed" }] };
    /** A finished solo run (no pipeline yet) whose ledger already holds a v2 changes_requested review and its stored reply: the process stopped before the fix started. */
    const interrupted = (t: ReturnType<typeof setup>) => {
      initGitRepo(env.repo);
      t.sync(["run", "add a file", "--agent", "fe-member", "-p", "demo"]);
      const runs = env.project().paths.runs;
      const [id] = fs.readdirSync(runs);
      const dir = path.join(runs, id!);
      const branch = execFileSync("git", ["-C", env.repo, "branch", "--list", "agent-lyceum/*", "--format=%(refname)"], { encoding: "utf8" }).trim();
      const head = execFileSync("git", ["-C", env.repo, "rev-parse", branch], { encoding: "utf8" }).trim();
      const bytes = Buffer.from(reply, "utf8");
      fs.mkdirSync(path.join(dir, "reviews"));
      fs.writeFileSync(path.join(dir, "reviews", "rv1.md"), bytes);
      const base = execFileSync("git", ["-C", env.repo, "rev-parse", "main"], { encoding: "utf8" }).trim();
      appendEntry(ledgerPath(env.home, "demo"), LedgerEntrySchema.parse({
        v: 2, impl_run_id: id, review_id: "rv1", base, head, input_digest: "d", verify_head: null, impl_runtime: "claude-code", reviewer_runtime: "claude-code",
        reviewer_model: null, verdict: "changes_requested", attempt_no: 1, at: "2026-12-17T00:00:00.000Z",
        findings: { blocking: 1, nit: 1, in_scope: 1, out_of_scope: 1 }, verdict_adjusted: false, raw_verdict: "changes_requested", reply_sha256: createHash("sha256").update(bytes).digest("hex"),
      }));
      return { id: id!, dir };
    };
    const enablePipeline = () => env.editProjectYaml((y) => `${y.trimEnd()}\nsolo:\n  pipeline:\n    enabled: true\n    reviewer: qa-member\n`);
    const rewrite = (calls: object[]) => fs.writeFileSync(path.join(env.root, "script.json"), JSON.stringify({ calls }));
    const count = () => Number(fs.readFileSync(path.join(env.root, "script.json.count"), "utf8"));

    it("rejects an overlapping resume while the original run is reviewing the same head", async () => {
      const t = setup({ calls: [done, { agent: "qa-member", waitForRelease: true, result: "REVIEW_VERDICT: pass" }] });
      initGitRepo(env.repo);
      enablePipeline();
      const first = t.start(["run", "add a file", "--agent", "fe-member", "-p", "demo"]);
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
      t.sync(["run", "add a file", "--agent", "fe-member", "-p", "demo"]);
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
      const rows = readRecovery(runDir);
      expect(rows.filter((e) => e.source === "review-input")).toHaveLength(2);
      expect(rows.filter((e) => e.source === "review").map((e) => e.data.verdict)).toEqual(["changes_requested", "pass"]);
      expect(rows.filter((e) => e.source === "followup")).toHaveLength(1);
      expect(rows.filter((e) => e.source === "input").at(-1)?.data.userPrompt).toContain("add a test");
    });

    it("starts the fix round with the stored blocking finding when state.review is unset", () => {
      const t = setup({ calls: [done] });
      const { id, dir } = interrupted(t);
      enablePipeline();
      rewrite([done, { agent: "fe-member", writes: { "src/web/fix.txt": "y\n" }, mail: [{ type: "done", subject: "fixed", outcome: "completed" }] }, { agent: "qa-member", result: "Fixed.\nREVIEW_VERDICT: pass" }]);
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
      enablePipeline();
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
