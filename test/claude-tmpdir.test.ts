//   1. The child's TMPDIR exists, lies inside sandbox `allowWrite`, and is not inside `denyWrite`.
//   2. It is private to each call, and one call's cleanup does not touch another's.
//   3. Clean up on normal exit. Keep interrupted attempts pending.
//
// Confinement: every fixture lives in one scratch directory inside this checkout, removed after each test. The stub
// refuses to write if its TMPDIR is outside the fixture root. PATH holds only the stub and system directories.
//
// Limit: a stub shows which environment agent-lyceum passes, not what the real CLI does with it. The CLI may choose its
// own temp directory for sandboxed Bash. This is not evidence of OS read isolation either.
import { assertRuntimeStopped, pendingInvocationCleanup } from "../src/adapters/temporary-lifecycle.js";
import { reviewScope, reviewScratch } from "../src/adapters/review-scratch.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import { realInvoker, runInvocation } from "../src/adapters/index.js";
import type { WakeInput } from "../src/adapters/types.js";
import { canonicalPath } from "../src/paths.js";
import { readOnlyPolicy } from "../src/policy.js";
import { bindRunProject } from "../src/run-store.js";
import { git, initGitRepo, makeEnv, registerReviewer, type TestEnv, write } from "./helpers.js";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT = "cli-reviewer";
const SENTINEL = "belongs to the operator\n";
const TEST_TIMEOUT = 30_000;
const AGENTS = [AGENT, "cli-reviewer-b", "cli-reviewer-c"];
const TMP_VARS = ["TMPDIR", "TMP", "TEMP", "CLAUDE_CODE_TMPDIR"];

/** A Node process started by the stub: writes one file under each temp variable it inherited. */
const GRANDCHILD = `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fixture = fs.realpathSync(process.argv[2]);
const vars = {};
const wrote = [];
for (const name of ${JSON.stringify(TMP_VARS)}) {
  let dir = null;
  try { dir = fs.realpathSync(process.env[name]); } catch { /* unset or missing */ }
  vars[name] = dir;
  // Never write outside the fixture, whatever was inherited.
  if (dir === null || !dir.startsWith(fixture + path.sep)) continue;
  const file = path.join(dir, "grandchild-" + name + ".txt");
  fs.writeFileSync(file, process.argv[3]);
  wrote.push(file);
}
const out = JSON.stringify({ vars, osTmp: fs.realpathSync(os.tmpdir()), wrote });
process.stdout.write(out);
`;

/** Acts like the inspector: writes card.txt under $TMPDIR, reads it back, and normally removes it. */
const STUB = String.raw`
import fs from "node:fs";
import path from "node:path";

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fs.realpathSync(process.argv[2]);
const args = process.argv.slice(3);
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
const job = JSON.parse(stdin);

const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
const { allowWrite, denyWrite } = settings.sandbox.filesystem;

let tmp = null;
try { tmp = fs.realpathSync(process.env.TMPDIR); } catch { /* unset or missing */ }
const confined = tmp !== null && tmp.startsWith(root + path.sep);

const promptFile = args[args.indexOf("--append-system-prompt-file") + 1];
const report = { promptFile, settingsFile: args[args.indexOf("--settings") + 1], prompt: "", key: job.key, tmp, confined, allowWrite, denyWrite, card: null, seen: null, synced: true };
const save = () => fs.writeFileSync(path.join(root, "reports", job.key + ".json"), JSON.stringify(report));

if (!confined) {
  // Never write outside the fixture, whatever the code under test passed.
  save();
  process.stderr.write("stub: TMPDIR is outside the fixture");
  process.exit(3);
}

async function until(done) {
  const deadline = Date.now() + 8000;
  while (!done()) {
    if (Date.now() > deadline) { report.synced = false; return; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

report.card = path.join(tmp, "card.txt");
fs.writeFileSync(report.card, job.key);
if (job.peers) {
  const arrived = path.join(root, "arrived");
  fs.writeFileSync(path.join(arrived, job.key), "");
  await until(() => fs.readdirSync(arrived).length >= job.peers);
}
if (job.waitFor) await until(() => fs.existsSync(job.waitFor));
report.prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "";
try { report.seen = fs.readFileSync(report.card, "utf8"); } catch { /* removed by someone else */ }
if (job.grandchild) {
  const script = fileURLToPath(new URL("./grandchild.mjs", import.meta.url));
  report.grandchild = JSON.parse(execFileSync(process.execPath, [script, root, job.key], { encoding: "utf8" }));
}
if (!job.leave) fs.rmSync(report.card, { force: true });
save();

// The report is already saved, so the test can prove the stub started before it was killed.
if (job.hang) await new Promise((resolve) => setTimeout(resolve, 20000));

process.stdout.write(JSON.stringify({
  type: "result", is_error: !!job.fail, result: job.fail ? "stub failure" : "stub success", session_id: job.key,
}) + "\n");
process.exitCode = job.fail ? 1 : 0;
`;

interface Job {
  key: string;
  fail?: boolean;
  /** Leave card.txt behind, like a child that dies before its own cleanup. */
  leave?: boolean;
  /** Wait until this many stubs have written their card. */
  peers?: number;
  /** Wait for this file before reading the card back. */
  waitFor?: string;
  /** Start a Node grandchild that writes under every inherited temp variable. */
  grandchild?: boolean;
  /** Save the report, then keep running until killed. */
  hang?: boolean;
  timeoutSec?: number;
  /** Defaults to AGENT. */
  agent?: string;
  /** Defaults to run-1. */
  run?: string;
}

interface Report {
  promptFile: string;
  settingsFile: string;
  prompt: string;
  key: string;
  tmp: string | null;
  confined: boolean;
  allowWrite: string[];
  denyWrite: string[];
  card: string | null;
  seen: string | null;
  synced: boolean;
  grandchild?: { vars: Record<string, string | null>; osTmp: string; wrote: string[] };
}

let scratch: string | undefined;
let env: TestEnv | undefined;
let root: string;
let worktree: string;
let inherited: string;
let project: WakeInput["project"];
let before: string;

const inside = (parent: string, target: string) => target === parent || target.startsWith(parent + path.sep);
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

async function withEnv<T>(vars: Record<string, string>, fn: () => T | Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Run with the stub as `claude` and TMPDIR pointing at the directory no agent was granted. */
const withStub = <T>(fn: () => Promise<T>) =>
  withEnv({ LYCEUM_REVIEW_SCRATCH_SCOPE: AGENTS.map(name => reviewScope(project.paths.root, name, Buffer.from("test"))).join(","), ...Object.fromEntries(TMP_VARS.map((name) => [name, inherited])), PATH: [path.join(root, "bin"), "/usr/bin", "/bin"].join(path.delimiter) }, async () => {
    const result = await fn();
    // The parent's own environment must not be changed.
    for (const name of TMP_VARS) expect(process.env[name], name).toBe(inherited);
    return result;
  });

function wakeInput(job: Job, readOnly = true): WakeInput {
  const bound = job.run ? runProject(job.run) : project;
  const agent = bound.agents[job.agent ?? AGENT]!;
  return {
    project: bound,
    agent,
    ...(readOnly ? { policy: readOnlyPolicy(bound, agent) } : {}),
    // Read-only wakes use the real run layout: a workDir outside the protected run would hide a denied scratch.
    workDir: readOnly ? path.join(bound.run!.dir, "agents", agent.name) : path.join(root, "wakes", job.key),
    systemPrompt: "SYS",
    userPrompt: JSON.stringify(job),
    timeoutSec: job.timeoutSec ?? 15,
  };
}

/** The fixture project bound to a run directory, as a Team run binds it. */
function runProject(runId: string): WakeInput["project"] {
  const base = env!.project();
  const bound = bindRunProject(base, path.join(base.paths.runs, runId), "run");
  write(path.join(bound.run!.dir, "task.md"), "test");
  const gitDir = git(worktree, "rev-parse", "--absolute-git-dir");
  bound.workspaces = Object.fromEntries(AGENTS.map((agent) => [agent, {
    agent,
    root: worktree,
    dir: worktree,
    gitDir,
    commonDir: path.join(env!.repo, ".git"),
    branch: "review",
  }]));
  for (const name of AGENTS.slice(1)) delete bound.workspaces![name];
  return bound;
}

/** The invoker keeps its own files under runs; leave them out of git status if runs is inside this checkout. */
function withoutRuns(dir: string): string[] {
  const runs = project.paths.runs;
  return inside(dir, runs) ? ["--", ".", `:(exclude)${path.relative(dir, runs)}`] : [];
}

const reportOf = (key: string): Report => JSON.parse(fs.readFileSync(path.join(root, "reports", `${key}.json`), "utf8"));

/** Tracked, untracked and ignored changes in the repo and in the agent's worktree. */
const gitState = () =>
  JSON.stringify([project.dir, worktree].map((dir) => [
    git(dir, "rev-parse", "HEAD"),
    git(dir, "status", "--porcelain", "--untracked-files=all", "--ignored", ...withoutRuns(dir)),
  ]));

const isAuthorized = (report: Report) => {
  const tmp = report.tmp;
  return tmp !== null
    && report.allowWrite.some((dir) => inside(canonicalPath(dir), tmp))
    && !report.denyWrite.some((dir) => inside(canonicalPath(dir), tmp));
};

function expectIsolated(report: Report): void {
  expect(report.tmp, "the child needs an existing TMPDIR").not.toBeNull();
  expect(inside(inherited, report.tmp!), `inherited TMPDIR reached the child: ${report.tmp}`).toBe(false);
  expect(report.confined).toBe(true);
  expect(isAuthorized(report), `TMPDIR is not writable under the sandbox settings: ${report.tmp}`).toBe(true);
  expect(report.synced).toBe(true);
  expect(report.seen).toBe(report.key);
}

/** The scratch grant must not be obtained by dropping protection of the run's agents directory or the checkouts. */
function expectProtected(report: Report, runId = "run-1"): void {
  const agentsDir = path.join(project.paths.runs, runId, "agents");
  for (const dir of [agentsDir, project.dir, worktree]) {
    const covered = report.denyWrite.some((denied) => inside(canonicalPath(denied), canonicalPath(dir)));
    expect(covered, `denyWrite does not protect ${dir}`).toBe(true);
  }
}

/** No directory that grants one call its scratch may contain, equal or sit inside a sibling's grant. */
function expectDisjointGrants(reports: Report[]): void {
  for (const own of reports) {
    const grants = own.allowWrite.map((dir) => canonicalPath(dir)).filter((dir) => inside(dir, own.tmp!));
    expect(grants.length).toBeGreaterThan(0);
    for (const sibling of reports) {
      if (sibling === own) continue;
      for (const other of sibling.allowWrite.map((dir) => canonicalPath(dir))) {
        for (const grant of grants) {
          const overlap = inside(grant, other) || inside(other, grant);
          expect(overlap, `${own.key} grant ${grant} overlaps ${sibling.key} grant ${other}`).toBe(false);
        }
      }
    }
  }
}

function expectNothingOutsideChanged(): void {
  expect(fs.readdirSync(inherited)).toEqual(["card.txt"]);
  expect(fs.readFileSync(path.join(inherited, "card.txt"), "utf8")).toBe(SENTINEL);
  expect(gitState()).toBe(before);
}

function expectStopped(bound: WakeInput["project"]) {
  const store = path.join(bound.paths.root, "invocation-receipts");
  const entries = fs.readdirSync(store, { recursive: true, encoding: "utf8" });
  const owners = entries.filter(name => name.endsWith(".owner"));
  expect(owners.length).toBeGreaterThan(0);
  for (const file of owners) expect(entries).toContain(file + ".stopped");
  expect(() => assertRuntimeStopped(bound)).not.toThrow();
}

describe.skipIf(process.platform === "win32")("Claude child TMPDIR (#427)", () => {
  beforeEach(async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(CHECKOUT, ".tmpdir-427-")));
    scratch = dir;
    // makeEnv uses os.tmpdir(); point it at the scratch directory so the fixture stays in this checkout.
    env = await withEnv({ TMPDIR: dir }, () => makeEnv());
    root = env.root;
    expect(inside(dir, root)).toBe(true);
    for (const name of AGENTS) registerReviewer(env, name);

    initGitRepo(env.repo);
    worktree = path.join(root, "worktree");
    git(env.repo, "worktree", "add", "-q", "-b", "review", worktree);

    project = runProject("run-1");

    inherited = path.join(root, "inherited-tmp");
    write(path.join(inherited, "card.txt"), SENTINEL);
    for (const name of ["reports", "arrived"]) fs.mkdirSync(path.join(root, name));

    const script = path.join(root, "stub", "claude-stub.mjs");
    write(script, STUB);
    write(path.join(root, "stub", "grandchild.mjs"), GRANDCHILD);
    const bin = path.join(root, "bin", "claude");
    write(bin, `#!/bin/sh\nexec ${[process.execPath, script, root].map(shellQuote).join(" ")} "$@"\n`);
    fs.chmodSync(bin, 0o755);

    before = gitState();
  });

  afterEach(() => {
    try {
      env?.cleanup();
    } finally {
      env = undefined;
      const dir = scratch;
      scratch = undefined;
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
        expect(fs.existsSync(dir)).toBe(false);
      }
    }
  });

  it("prior behavior: an inherited TMPDIR sends card.txt outside the granted directories", async () => {
    const job: Job = { key: "legacy" };
    const result = await withStub(() => {
      const invocation = buildClaudeInvocation(wakeInput(job));
      // The env dc0d390 built, kept here so this reproduction still works after the fix.
      const legacyEnv = { ...process.env, AGENT_LYCEUM_AGENT: AGENT };
      return runInvocation({ ...invocation, env: legacyEnv }, { timeoutSec: 15, logDir: null });
    });

    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    const report = reportOf(job.key);
    expect(report.tmp).toBe(inherited);
    expect(report.card).toBe(path.join(inherited, "card.txt"));
    expect(isAuthorized(report)).toBe(false);
    // The child overwrote and then "cleaned up" a file it did not own, and git shows no trace of it.
    expect(report.seen).toBe(job.key);
    expect(fs.existsSync(path.join(inherited, "card.txt"))).toBe(false);
    expect(gitState()).toBe(before);
  }, TEST_TIMEOUT);

  describe("fixed behavior", () => {
    it.each([
      { mode: "read-only", outcome: "success", readOnly: true, fail: false },
      { mode: "read-only", outcome: "failure", readOnly: true, fail: true },
      { mode: "worktree-writing", outcome: "success", readOnly: false, fail: false },
      { mode: "worktree-writing", outcome: "failure", readOnly: false, fail: true },
    ])("gives a $mode wake an authorized TMPDIR on $outcome", async ({ readOnly, fail }) => {
      const job: Job = { key: "single", fail };
      const result = await withStub(() => realInvoker(wakeInput(job, readOnly)));

      expectIsolated(reportOf(job.key));
      if (readOnly) expectProtected(reportOf(job.key));
      expect(result).toMatchObject({ ok: !fail, exitCode: fail ? 1 : 0, timedOut: false });
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);

    it.each([
      { outcome: "success", fail: false },
      { outcome: "failure", fail: true },
    ])("removes files the child left in its TMPDIR after $outcome", async ({ fail }) => {
      const job: Job = { key: "leftover", fail, leave: true };
      const result = await withStub(() => realInvoker(wakeInput(job)));

      const report = reportOf(job.key);
      expectIsolated(report);
      expect(result.ok).toBe(!fail);
      expectStopped(project);
      expect(fs.existsSync(report.card!)).toBe(false);
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);

    it.each(["review", "writer", "solo"])("isolates concurrent Codex output and temp paths (%s)", async mode => {
      const readOnly = mode === "review";
      if (mode === "solo") project.solo = "run";
      const script = path.join(root, "stub", "parallel.mjs");
      write(script, `import fs from "node:fs";
        import { execFileSync } from "node:child_process";
        const root = process.argv[2];
        let stdin = "";
        for await (const chunk of process.stdin) stdin += chunk;
        const {key, fail} = JSON.parse(stdin.split("=====").pop());
        const output = process.argv[process.argv.indexOf("-o") + 1];
        if (!output.startsWith(root + "/")) process.exit(3);
        const probe = JSON.parse(execFileSync(process.execPath, [process.argv[3], root, key], {encoding:"utf8"}));
        fs.writeFileSync(output, key);
        const roots = process.argv.find(s => s.startsWith("sandbox_workspace_write.writable_roots="));
        fs.writeFileSync(root + "/reports/" + key + ".json", JSON.stringify({output, probe, grants: JSON.parse(roots.split("=")[1])}));
        process.exitCode = fail ? 1 : 0;`);
      const bin = path.join(root, "bin", "codex");
      write(bin, `#!/bin/sh\nexec ${[process.execPath, script, root, path.join(root, "stub", "grandchild.mjs")].map(shellQuote).join(" ")} "$@"\n`);
      fs.chmodSync(bin, 0o755);
      const jobs = [{ key: "first", fail: true }, { key: "second", fail: false }];
      const workDir = wakeInput(jobs[0]!, readOnly).workDir;
      const results = await withStub(() => Promise.all(jobs.map(job => {
        const input = wakeInput(job, readOnly);
        return realInvoker({ ...input, workDir, agent: { ...input.agent, runtime: "codex" } });
      })));
      const reports = jobs.map(job => JSON.parse(fs.readFileSync(path.join(root, "reports", job.key + ".json"), "utf8")));
      const base = mode === "writer" ? worktree : path.join(project.paths.root, readOnly ? "review-scratch" : "invocation-temp");
      for (const { output, probe, grants } of reports) {
        if (mode === "solo") expect(grants.filter((d: string) => inside(d, probe.osTmp))).toEqual([probe.osTmp]);
        expect(inside(base, probe.osTmp) && probe.osTmp !== base).toBe(true);
        for (const name of TMP_VARS) expect(probe.vars[name]).toBe(probe.osTmp);
        expect(fs.existsSync(probe.osTmp)).toBe(false);
        expect(fs.existsSync(output)).toBe(false);
      }
      expect(reports[0].output).not.toBe(reports[1].output);
      expect(reports[0].probe.osTmp).not.toBe(reports[1].probe.osTmp);
      expect(results[0]).toMatchObject({ ok: false, exitCode: 1 });
      expect(results[1]).toMatchObject({ ok: true, text: "second" });
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);

    it("passes only this attempt's scratch to a Codex reviewer and its child", async () => {
      const script = path.join(root, "stub", "codex-stub.mjs");
      write(script, `import fs from "node:fs";
        import { execFileSync } from "node:child_process";
        const root = fs.realpathSync(process.argv[2]);
        const cwd = fs.realpathSync(process.cwd());
        if (!cwd.startsWith(root + "/") || cwd !== process.env.TMPDIR) process.exit(4);
        for await (const chunk of process.stdin) {}
        const probe = JSON.parse(execFileSync(process.execPath, [process.argv[3], root, "codex"], { encoding: "utf8" }));
        fs.writeFileSync(root + "/reports/codex.json", JSON.stringify({ cwd, probe, args: process.argv.slice(4) }));
      `);
      const bin = path.join(root, "bin", "codex");
      write(bin, `#!/bin/sh\nexec ${[process.execPath, script, root, path.join(root, "stub", "grandchild.mjs")].map(shellQuote).join(" ")} "$@"\n`);
      fs.chmodSync(bin, 0o755);
      const input = wakeInput({ key: "codex" });
      const result = await withStub(() => realInvoker({ ...input, agent: { ...input.agent, runtime: "codex" } }));
      expect(result.ok).toBe(true);
      const { cwd, probe, args } = JSON.parse(fs.readFileSync(path.join(root, "reports", "codex.json"), "utf8"));
      expect(inside(path.join(project.paths.root, "review-scratch"), cwd)).toBe(true);
      expect(args[args.indexOf("-C") + 1]).toBe(cwd);
      expect(probe.wrote).toHaveLength(4);
      for (const key of TMP_VARS) expect(probe.vars[key]).toBe(cwd);
      const grants = JSON.parse(args.find((s: string) => s.startsWith("sandbox_workspace_write.writable_roots=")).split("=")[1]);
      for (const grant of grants) {
        for (const protectedPath of [project.dir, worktree, path.join(project.run!.dir, "agents"), path.join(project.run!.dir, "state.json")])
          expect(inside(grant, protectedPath)).toBe(false);
      }
      expect(fs.existsSync(cwd)).toBe(false);
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);

    it("rejects a symlink at the review scratch root before allocation", async () => {
      const input = wakeInput({ key: "linked" });
      fs.symlinkSync(inherited, path.join(project.paths.root, "review-scratch"));
      await withStub(async () => expect(() => reviewScratch(input)).toThrow());
      expectNothingOutsideChanged();
    });

    it("reports and retains the card after cancellation", async () => {
      const job: Job = { key: "abort", hang: true, leave: true };
      const controller = new AbortController();
      const result = await withStub(async () => {
        const pending = realInvoker({ ...wakeInput(job), signal: controller.signal });
        const limit = Date.now() + 8000;
        while (!fs.existsSync(path.join(root, "reports", job.key + ".json")) && Date.now() < limit)
          await new Promise(resolve => setTimeout(resolve, 20));
        controller.abort();
        return pending;
      });
      expect(result.cancelled).toBe(true);
      const report = reportOf(job.key);
      expectIsolated(report);
      expect(fs.readFileSync(report.card!, "utf8")).toBe(job.key);
      expect(fs.existsSync(report.tmp + ".owner")).toBe(true);
      expectStopped(project);
      expect(pendingInvocationCleanup(project)).toBe(2);
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);

    it("counts a missing receipt in its own run without needing an active grant", async () => {
      const attempt = await withStub(async () => reviewScratch(wakeInput({ key: "pending" }))!);
      attempt.started(process.pid);
      fs.unlinkSync(attempt.dir + ".owner");
      expect(attempt.close(true)).toBe("pending");
      expect(pendingInvocationCleanup(project)).toBe(1);
      expect(pendingInvocationCleanup(runProject("run-2"))).toBe(0);
      expect(fs.existsSync(attempt.dir)).toBe(true);
      expectNothingOutsideChanged();
    });

    it.each(["", "unrelated"])("refuses a protected Team cwd before launch without matching scratch consent (%s)", async grant => {
      const input = wakeInput({ key: "no-scratch" });
      expect(input.policy!.deny).toContain(path.join(project.run!.dir, "agents"));
      const result = await withStub(() => withEnv({ LYCEUM_REVIEW_SCRATCH_SCOPE: grant }, () => realInvoker(input)));
      expect(fs.existsSync(path.join(root, "reports", "no-scratch.json"))).toBe(false);
      expect(fs.existsSync(path.join(project.paths.root, "review-scratch"))).toBe(false);
      expect(fs.existsSync(input.workDir)).toBe(false);
      expect(pendingInvocationCleanup(project)).toBe(0);
      expectNothingOutsideChanged();
      expect(result).toMatchObject({
        ok: false, kind: "config", exitCode: null,
        error: "Claude reviewer needs an authorized temporary directory. The run protects its working directory and no matching scratch grant was found.",
      });
    }, TEST_TIMEOUT);

    it("does not reuse a grant when task bytes change", async () => {
      const input = wakeInput({ key: "changed" });
      write(path.join(project.run!.dir, "task.md"), "other");
      await withStub(async () => expect(reviewScratch(input)).toBeUndefined());
      expectNothingOutsideChanged();
    });

    it("preserves switched directories, links and unrelated files", async () => {
      await withStub(async () => {
        const input = wakeInput({ key: "replaced" });
        const first = reviewScratch(input)!;
        fs.renameSync(first.dir, first.dir + "-original");
        fs.mkdirSync(first.dir);
        write(path.join(first.dir, "card.txt"), "replacement");
        expect(first.close).toThrow();
        expect(fs.readFileSync(path.join(first.dir,"card.txt"),"utf8")).toBe("replacement");
        const second = reviewScratch(input)!;
        fs.renameSync(second.dir, second.dir + "-original");
        fs.symlinkSync(inherited, second.dir);
        expect(second.close).toThrow();
      });
      expectNothingOutsideChanged();
    });

    it("retains old scratch even after owner and process group exit", async () => {
      await withStub(async () => {
        const input = wakeInput({ key: "restart" });
        const live = reviewScratch(input)!;
        const orphan = reviewScratch(input)!;
        const ambiguous = reviewScratch(input)!;
        const duplicate = reviewScratch(input)!;
        for (const item of [live, orphan, ambiguous, duplicate]) {
          item.started(2147483646);
          write(path.join(item.dir, "card.txt"), "test");
        }
        for (const item of [orphan, ambiguous]) {
          const marker = item.dir + ".owner";
          const record = JSON.parse(fs.readFileSync(marker, "utf8"));
          record.parent = 2147483646;
          if (item === ambiguous) record.id = "mismatch";
          write(marker, JSON.stringify(record));
        }
        const receipt = duplicate.dir + ".owner";
        const conflicting = fs.readFileSync(receipt, "utf8").replace(/}$/, ',"parent":2147483646}');
        write(receipt, conflicting);
        const next = reviewScratch(input)!;
        expect(fs.readFileSync(path.join(orphan.dir, "card.txt"), "utf8")).toBe("test");
        expect(fs.existsSync(orphan.dir + ".owner")).toBe(true);
        expect(fs.existsSync(ambiguous.dir)).toBe(true);
        expect(fs.existsSync(live.dir)).toBe(true);
        expect(fs.existsSync(duplicate.dir)).toBe(true);
        expect(fs.readFileSync(receipt, "utf8")).toBe(conflicting);
        next.close();
        live.close();
        expect(pendingInvocationCleanup(input.project)).toBe(3);
      });
      expectNothingOutsideChanged();
    });

    it("#526 retains interrupted Solo scratch outside Git with only its own temporary grant", async () => {
      const job = { key: "solo", leave: true, hang: true, timeoutSec: 3 };
      const input = wakeInput(job, false);
      input.project.solo = "run";
      input.workspace = input.project.workspaces![input.agent.name]!;
      input.workDir = path.join(input.project.run!.dir, "agents", input.agent.name);
      const result = await withStub(() => realInvoker(input));
      expect(result.timedOut).toBe(true);
      const report = reportOf(job.key);
      expectIsolated(report);
      expect(inside(worktree, report.tmp!)).toBe(false);
      expect(report.allowWrite.filter(d => inside(d, report.tmp!))).toEqual([report.tmp]);
      expect(fs.readFileSync(report.card!, "utf8")).toBe(job.key);
      expectStopped(input.project);
      expect(pendingInvocationCleanup(input.project)).toBe(2);
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);

    it("reports and retains scratch when a started child is killed by the timeout", async () => {
      const job: Job = { key: "timed-out", leave: true, hang: true, timeoutSec: 3 };
      const result = await withStub(() => realInvoker(wakeInput(job)));

      // The report exists only if the stub started and wrote its card before the kill.
      const report = reportOf(job.key);
      expectIsolated(report);
      expectProtected(report);
      expect(result).toMatchObject({ ok: false, timedOut: true });
      expect(fs.readFileSync(report.card!, "utf8")).toBe(job.key);
      expect(fs.existsSync(report.tmp + ".owner")).toBe(true);
      expectStopped(project);
      expect(pendingInvocationCleanup(project)).toBe(2); // control files and reviewer scratch
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);

    it("passes every temp variable to a Node grandchild, which writes only to the granted scratch", async () => {
      const job: Job = { key: "grandchild", grandchild: true, leave: true };
      const result = await withStub(() => realInvoker(wakeInput(job)));

      const report = reportOf(job.key);
      expectIsolated(report);
      expectProtected(report);
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      const { vars, osTmp, wrote } = report.grandchild!;
      expect(osTmp).toBe(report.tmp);
      for (const name of TMP_VARS) {
        const tmp = vars[name] ?? null;
        expect(tmp, `${name} is unset or missing`).not.toBeNull();
        expect(isAuthorized({ ...report, tmp }), `${name} is not writable under the sandbox settings: ${tmp}`).toBe(true);
      }
      expect(wrote).toHaveLength(TMP_VARS.length);
      for (const file of wrote) {
        expect(isAuthorized({ ...report, tmp: file }), `written outside the grant: ${file}`).toBe(true);
        expect(fs.existsSync(file), `left behind: ${file}`).toBe(false);
      }
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);

    it.each<{ layout: string; place: (index: number) => Partial<Job> }>([
      { layout: "one agent in one run", place: () => ({}) },
      { layout: "sibling agents in one run", place: (index) => ({ agent: AGENTS[index]! }) },
      { layout: "one agent in separate runs", place: (index) => ({ run: `run-${index + 1}` }) },
    ])("keeps parallel calls apart for $layout, even when one fails and is cleaned up first", async ({ place }) => {
      const release = path.join(root, "release");
      const jobs: Job[] = [
        { key: "fails-first", fail: true, peers: 3, ...place(0) },
        { key: "survivor-a", peers: 3, waitFor: release, ...place(1) },
        { key: "survivor-b", peers: 3, waitFor: release, ...place(2) },
      ];
      const inputs = jobs.map(job => ({ ...wakeInput(job), systemPrompt: job.key }));
      const results = await withStub(async () => {
        const calls = inputs.map(input => realInvoker(input));
        // The survivors read their cards back only after the failed call has fully settled.
        const releaseSurvivors = calls[0]!.finally(() => fs.writeFileSync(release, ""));
        const [settled] = await Promise.all([Promise.all(calls), releaseSurvivors]);
        return settled;
      });

      const reports = jobs.map((job) => reportOf(job.key));
      for (const report of reports) {
        expectIsolated(report);
        expect(report.prompt).toBe(report.key);
        expect(fs.existsSync(report.promptFile)).toBe(false);
        expect(fs.existsSync(report.settingsFile)).toBe(false);
      }
      for (const [index, report] of reports.entries()) expectProtected(report, jobs[index]!.run);
      expectDisjointGrants(reports);
      expect(new Set(reports.map((report) => report.tmp)).size).toBe(jobs.length);
      expect(results.map((result) => result.ok)).toEqual([false, true, true]);
      expect(results.map((result) => result.exitCode)).toEqual([1, 0, 0]);
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);
  });
});
