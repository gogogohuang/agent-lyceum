import { record, startRecovery } from "../src/recovery.js";
import { importNotes, transfer } from "../src/recovery-wake.js";
import { newRunState } from "../src/run-store.js";
import { invokeWithSandboxChecks } from "../src/sandbox-invocation.js";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkIsolation, checkedTree, isolatedProcess, isolationScratch, isolatedTool } from "../src/isolation.js";
import { checkRunAccess } from "../src/isolation-policy.js";
import { requireRuntimeAccess } from "../src/runtime-access.js";
import { realInvoker } from "../src/adapters/index.js";
import { runVerify } from "../src/verify.js";
import { initGitRepo, makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
let repo: string;
let config: string;
beforeEach(() => {
  env = makeEnv();
  repo = fs.realpathSync(env.repo);
  config = path.join(env.config, "preferences.yaml");
});
afterEach(() => { vi.unstubAllEnvs(); env.cleanup(); });

function isolate() {
  fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace(/^(# )?runtime_access: .*/m, "runtime_access: require-read-isolation"));
}

it("rejects unsupported candidates, missing relays and unsupported entry points", () => {
  isolate();
  vi.stubEnv("LYCEUM_CODEX_PORT", "");
  expect(() => isolatedTool("cursor")).toThrow(/Unsupported/);
  expect(() => isolatedTool("codex")).toThrow(/LYCEUM_CODEX_PORT/);
  expect(() => checkRunAccess(env.project())).toThrow(/Solo/);
  expect(() => requireRuntimeAccess(env.home)).toThrow(/unsupported/);
});

it("refuses an unsupported fallback before probing a primary CLI", () => {
  const agent = env.project().agents.lead!;
  vi.stubEnv("LYCEUM_CODEX_PORT", "8080");
  vi.stubEnv("PATH", repo);
  const file = path.join(repo, "codex");
  fs.writeFileSync(file, "#!/bin/sh\ntouch primary-started\n", { mode: 0o755 });
  expect(() => checkIsolation({ ...agent, ship: undefined, runtime: "codex", fallback: [{ runtime: "cursor", model: "x" }] })).toThrow(/Unsupported isolated runtime/);
  expect(fs.existsSync(path.join(repo, "primary-started"))).toBe(false);
});

it("pins isolation through retries even if consent changes", async () => {
  const project = env.project();
  const workDir = path.join(env.root, "scratch");
  const result = await realInvoker({ isolated: "implement", project, agent: project.agents.lead!, workDir, systemPrompt: "", userPrompt: "", timeoutSec: 1 });
  expect(result).toMatchObject({ kind: "config", exitCode: null, ok: false });
  expect(fs.existsSync(workDir)).toBe(false);
});

it("refuses hard links, noncanonical roots and root aliases", () => {
  const other = path.join(env.root, "other");
  fs.writeFileSync(other, randomUUID());
  fs.symlinkSync(repo, other + "-alias");
  expect(() => checkedTree(other + "-alias")).toThrow(/Unsafe/);
  fs.linkSync(other, path.join(repo, "link"));
  expect(() => checkedTree(repo)).toThrow(/hard link/);
});

it("rechecks consent before each verify spawn, without running an unconfined command", async () => {
  const result = await runVerify({ max_rejections: 1, cross_runtime: true, bind_task: false, commands: [
    { name: "first", run: "true", timeout_sec: 5 },
    { name: "second", run: "touch forbidden", timeout_sec: 5 },
  ] }, path.join(env.root, "run"), undefined, { cwd: repo, access: { home: env.home, isolated: false } }, { end: isolate });
  expect(result).toMatchObject({ passed: false, failed: { name: "second", exit: null, error: expect.stringContaining("Launch refused") } });
  expect(fs.existsSync(path.join(repo, "forbidden"))).toBe(false);
});

const mac = it.skipIf(process.platform !== "darwin");
mac("enforces read and write boundaries for author, reviewer and subprocesses", () => {
  const marker = randomUUID();
  const other = path.join(fs.realpathSync(env.root), "other");
  fs.writeFileSync(other, marker);
  fs.writeFileSync(path.join(repo, "control"), "ok");
  fs.writeFileSync(path.join(repo, ".git"), marker);
  fs.symlinkSync(other, path.join(repo, "alias"));
  fs.writeFileSync(path.join(repo, "skill.sh"), 'cat "$1"');
  vi.stubEnv("SYNTHETIC_SECRET", marker);
  for (const writable of [true, false]) {
    const scratch = isolationScratch();
    try {
      const run = (command: string) => {
        const inv = isolatedProcess({ scratch, repo, writable, protectedFiles: [path.join(repo, "AGENTS.md")] }, "/bin/sh", ["-c", command, "probe", other]);
        return spawnSync(inv.cmd, inv.args, { env: inv.env, cwd: repo, encoding: "utf8" });
      };
      expect(run('touch "$HOME/ok" && cat control').stdout).toBe("ok");
      for (const command of ['cat "$1"', "cat alias", "cat .git", 'sh skill.sh "$1"', 'echo changed > "$1"', 'echo changed > .git', 'echo bad > AGENTS.md', 'ln "$1" hard', 'ln -s "$1" symbolic']) {
        const r = run(command);
        expect(r.status, command).toBe(1);
        expect(r.stderr, command).toMatch(/not permitted|denied/i);
        expect(r.stdout).not.toContain(marker);
      }
      expect(run("env").stdout).not.toContain(marker);
      expect(run("echo edit > control").status).toBe(writable ? 0 : 1);
      expect(fs.readFileSync(path.join(repo, "control"), "utf8")).toBe(writable ? "edit\n" : "ok");
      fs.writeFileSync(path.join(repo, "control"), "ok");
      expect(fs.readFileSync(other, "utf8")).toBe(marker);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
});

mac("gives verify children only the scratch build/test area, never source or evidence", async () => {
  isolate();
  const run = path.join(fs.realpathSync(env.root), "run");
  fs.mkdirSync(run);
  fs.writeFileSync(path.join(run, "state.json"), "original");
  const command = "node -e 'const fs = require(\"fs\"); fs.writeFileSync(process.env.LYCEUM_BUILD_DIR + \"/ok\", \"ok\");" +
    " for (const name of [\"../run/state.json\", \"../home/team.yaml\", \"../repo/changed\"]) { try { fs.writeFileSync(name,\"bad\"); process.exit(2) } catch(e) { if(e.code !== \"EPERM\") throw e } }'";
  const result = await runVerify({ max_rejections: 1, cross_runtime: true, bind_task: false, commands: [
    { name: "check", run: command, timeout_sec: 10 },
    { name: "read", run: 'cat "$LYCEUM_TEST_DIR/ok"', timeout_sec: 10 },
  ] }, run, undefined, { cwd: repo, access: { home: env.home, isolated: true, root: repo } });
  expect(result).toMatchObject({ passed: true, tails: { read: "ok" } });
  expect(fs.readFileSync(path.join(run, "state.json"), "utf8")).toBe("original");
  expect(fs.existsSync(path.join(repo, "changed"))).toBe(false);
});

function solo() {
  const p = env.project();
  p.pipeline = { enabled: true, maxReviewRounds: 2, reviewer: "qa-member" };
  p.verify = { max_rejections: 1, cross_runtime: true, bind_task: false, commands: [
    { name: "probe", run: "cat ../b/marker", timeout_sec: 2 },
  ] };
  return p;
}

it("refuses a subproject before granting the repository to author or verify", async () => {
  const marker = randomUUID();
  initGitRepo(repo, { "apps/a/local": "ok", "apps/b/marker": marker });
  const p = solo();
  p.dir = path.join(repo, "apps/a");
  expect(checkRunAccess(p, "lead")).toBe(false);
  isolate();
  expect(() => checkRunAccess(p, "lead")).toThrow(/Git root/);
  const result = await runVerify(p.verify!, path.join(env.root, "run"), undefined,
    { cwd: p.dir, access: { home: p.home, isolated: true, root: repo } });
  expect(result).toMatchObject({ passed: false, failed: { exit: null, error: expect.stringContaining("root") } });
  expect(JSON.stringify(result)).not.toContain(marker);
});

it("rejects common_agent only in isolation, before probing the model", () => {
  initGitRepo(repo);
  const p = solo();
  p.pipeline.commonAgent = { runtime: "codex", model: "gpt-5", effort: "low" };
  expect(checkRunAccess(p, "lead")).toBe(false);
  isolate();
  expect(() => checkRunAccess(p, "lead")).toThrow(/common_agent/);
});

mac("audits the outer relay profile separately from requested CLI allowances", async () => {
  const project = env.project();
  const agent = project.agents.lead!;
  agent.sandbox = { write: [path.join(env.root, "extra")], network: ["example.org"], localBinding: true, unixSockets: [path.join(env.root, "sock")] };
  const scratch = isolationScratch();
  const event = vi.fn();
  try {
    const tool = { bin: process.execPath, runtime: "codex", port: 45678 };
    const profile = isolatedProcess({ scratch, repo, writable: true, tool }, tool.bin, []);
    expect(profile.args[1]).toContain("localhost:45678");
    await invokeWithSandboxChecks(async input => {
      input.observeSandbox?.(profile.applied);
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    }, { isolated: "implement", agent, project, workDir: scratch, timeoutSec: 1, userPrompt: "", systemPrompt: "" }, agent, { event }, 2);
    expect(event).toHaveBeenCalledExactlyOnceWith("sandbox", expect.objectContaining({
      attempt: 2, role: "implement",
      requested: expect.objectContaining({ network: ["example.org"], local_binding: true }),
      applied: expect.objectContaining({ network: "loopback-relay", relay_port: tool.port, local_binding: "off", unix_sockets: "off", writable: ["scratch", "workspace"] }),
    }));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "darwin").each(["failed", "interrupted"])("imports %s attempt notes on retry without exposing earlier notes or Memory", (mode) => {
  const run = path.join(fs.realpathSync(env.root), "run");
  fs.mkdirSync(run);
  fs.writeFileSync(path.join(run, "task.md"), "fixture");
  const state = newRunState({ run_id: "run", project: "demo", started_at: new Date().toISOString(), isolated: true });
  state.recovery = startRecovery(run, "a".repeat(64));
  const memory = path.join(fs.realpathSync(env.root), "task-memory", "run", "lead");
  const first = { attempt: "first", round: 1 };
  record(run, "input", first.attempt, first, { cwd: repo });
  const initial = transfer(run, memory, repo, first, undefined, state, {});
  const scratch = isolationScratch();
  try {
    const note = JSON.stringify({ kind: "progress", completed: ["checked"], next: "retry step", cleanup: [], evidence: [] });
    const launch = isolatedProcess({ scratch, repo, recoveryFile: initial.recoveryFile }, "/bin/sh",
      ["-c", 'echo "$1" >> "$2" && exit 42', "test", note, initial.recoveryFile!]);
    expect(spawnSync(launch.cmd, launch.args, { cwd: repo, env: launch.env }).status).toBe(42);
    if (mode === "failed") {
      const notes = importNotes(run, memory, repo, first);
      expect(notes).toBe("recorded");
      record(run, "workspace", first.attempt, first, { ok: false, notes });
    }
    const retry = transfer(run, memory, repo, { attempt: "second", round: 1 }, first.attempt, state, {});
    expect(retry.status).toBe("provided");
    const sibling = path.join(memory, "MEMORY.md");
    fs.writeFileSync(sibling, "private");
    expect(retry.prompt).toContain("retry step");
    expect(retry.recoveryFile).not.toBe(initial.recoveryFile);
    const second = isolatedProcess({ scratch, repo, recoveryFile: retry.recoveryFile }, "/bin/sh",
      ["-c", '! cat "$1" && ! echo bad >> "$1" && ! cat "$2" && ! echo bad >> "$2" && echo ok >> "$3"', "test", initial.recoveryFile!, sibling, retry.recoveryFile!]);
    expect(spawnSync(second.cmd, second.args, { cwd: repo, env: second.env }).status).toBe(0);
    expect(fs.readFileSync(sibling, "utf8")).toBe("private");
    expect(fs.readFileSync(initial.recoveryFile!, "utf8")).toBe(note + "\n");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
