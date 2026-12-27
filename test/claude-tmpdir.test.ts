//   1. The child's TMPDIR exists, lies inside sandbox `allowWrite`, and is not inside `denyWrite`.
//   2. It is private to each call, and one call's cleanup does not touch another's.
//   3. Files the child leaves there are gone once the invoker settles.
//
// Confinement: every fixture lives in one scratch directory inside this checkout, removed after each test. The stub
// refuses to write if its TMPDIR is outside the fixture root. PATH holds only the stub and system directories.
//
// Limit: a stub shows which environment agent-lyceum passes, not what the real CLI does with it. The CLI may choose its
// own temp directory for sandboxed Bash. This is not evidence of OS read isolation either.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildClaudeInvocation } from "../src/adapters/claude.js";
import { realInvoker, runInvocation } from "../src/adapters/index.js";
import type { WakeInput } from "../src/adapters/types.js";
import { canonicalPath } from "../src/paths.js";
import { readOnlyPolicy } from "../src/policy.js";
import { git, initGitRepo, makeEnv, registerReviewer, type TestEnv, write } from "./helpers.js";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT = "cli-reviewer";
const SENTINEL = "belongs to the operator\n";
const TEST_TIMEOUT = 30_000;

/** Acts like the inspector: writes card.txt under $TMPDIR, reads it back, and normally removes it. */
const STUB = String.raw`
import fs from "node:fs";
import path from "node:path";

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

const report = { key: job.key, tmp, confined, allowWrite, denyWrite, card: null, seen: null, synced: true };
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
try { report.seen = fs.readFileSync(report.card, "utf8"); } catch { /* removed by someone else */ }
if (!job.leave) fs.rmSync(report.card, { force: true });
save();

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
}

interface Report {
  key: string;
  tmp: string | null;
  confined: boolean;
  allowWrite: string[];
  denyWrite: string[];
  card: string | null;
  seen: string | null;
  synced: boolean;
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
  withEnv({ TMPDIR: inherited, PATH: [path.join(root, "bin"), "/usr/bin", "/bin"].join(path.delimiter) }, async () => {
    const result = await fn();
    expect(process.env.TMPDIR).toBe(inherited); // the parent's own environment must not be changed
    return result;
  });

function wakeInput(job: Job, readOnly = true): WakeInput {
  const agent = project.agents[AGENT]!;
  return {
    project,
    agent,
    ...(readOnly ? { policy: readOnlyPolicy(project, agent) } : {}),
    workDir: path.join(root, "wakes", job.key),
    systemPrompt: "SYS",
    userPrompt: JSON.stringify(job),
    timeoutSec: 15,
  };
}

const reportOf = (key: string): Report => JSON.parse(fs.readFileSync(path.join(root, "reports", `${key}.json`), "utf8"));

/** Tracked, untracked and ignored changes in the repo and in the agent's worktree. */
const gitState = () =>
  JSON.stringify([project.dir, worktree].map((dir) => [
    git(dir, "rev-parse", "HEAD"),
    git(dir, "status", "--porcelain", "--untracked-files=all", "--ignored"),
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

function expectNothingOutsideChanged(): void {
  expect(fs.readdirSync(inherited)).toEqual(["card.txt"]);
  expect(fs.readFileSync(path.join(inherited, "card.txt"), "utf8")).toBe(SENTINEL);
  expect(gitState()).toBe(before);
}

describe.skipIf(process.platform === "win32")("Claude child TMPDIR (#427)", () => {
  beforeEach(async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(CHECKOUT, ".tmpdir-427-")));
    scratch = dir;
    // makeEnv uses os.tmpdir(); point it at the scratch directory so the fixture stays in this checkout.
    env = await withEnv({ TMPDIR: dir }, () => makeEnv());
    root = env.root;
    expect(inside(dir, root)).toBe(true);
    registerReviewer(env, AGENT);

    initGitRepo(env.repo);
    worktree = path.join(root, "worktree");
    git(env.repo, "worktree", "add", "-q", "-b", "review", worktree);

    project = env.project();
    project.workspaces = {
      [AGENT]: {
        agent: AGENT,
        root: worktree,
        dir: worktree,
        gitDir: git(worktree, "rev-parse", "--absolute-git-dir"),
        commonDir: path.join(env.repo, ".git"),
        branch: "review",
      },
    };

    inherited = path.join(root, "inherited-tmp");
    write(path.join(inherited, "card.txt"), SENTINEL);
    for (const name of ["reports", "arrived"]) fs.mkdirSync(path.join(root, name));

    const script = path.join(root, "stub", "claude-stub.mjs");
    write(script, STUB);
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
      expect(fs.existsSync(report.card!)).toBe(false);
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);

    it("keeps parallel calls apart, even when one fails and is cleaned up first", async () => {
      const release = path.join(root, "release");
      const jobs: Job[] = [
        { key: "fails-first", fail: true, peers: 3 },
        { key: "survivor-a", peers: 3, waitFor: release },
        { key: "survivor-b", peers: 3, waitFor: release },
      ];
      const results = await withStub(async () => {
        const calls = jobs.map((job) => realInvoker(wakeInput(job)));
        // The survivors read their cards back only after the failed call has fully settled.
        const releaseSurvivors = calls[0]!.finally(() => fs.writeFileSync(release, ""));
        const [settled] = await Promise.all([Promise.all(calls), releaseSurvivors]);
        return settled;
      });

      const reports = jobs.map((job) => reportOf(job.key));
      for (const report of reports) expectIsolated(report);
      expect(new Set(reports.map((report) => report.tmp)).size).toBe(jobs.length);
      expect(results.map((result) => result.ok)).toEqual([false, true, true]);
      expect(results.map((result) => result.exitCode)).toEqual([1, 0, 0]);
      expectNothingOutsideChanged();
    }, TEST_TIMEOUT);
  });
});
