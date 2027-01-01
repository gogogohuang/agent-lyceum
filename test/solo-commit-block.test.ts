import { mentionsCommitBlock } from "../src/commit-block.js";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { listAttempts, setFaultHook } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { ledgerPath, readLedger } from "../src/review-ledger.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { planWorkspace } from "../src/worktree.js";
import { initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const runtime = path.join(here, "fixtures", "runtime");

let env: TestEnv;
afterEach(() => env?.cleanup());

const FULL = "## Result\nok\n\n## Files\n- src/web/new.txt\n\n## Verification\nran tests\n\n## Decisions\nNone\n\n## Not done\nNone";
const BLOCKED = "## Result\nThe change is written and its tests pass.\n\n## Not done\n- Not committed: `git add` failed with `{GIT_ERROR}`";
const impl = (writes: Record<string, string>, outcome: string, body: string, gitDenied = false) =>
  ({ agent: "fe-member", writes, gitDenied, mail: [{ type: "done", outcome, body }] });
const review = (result: string) => ({ agent: "qa-member", evidence: true, result });

/** The real CLI: fe-member implements on (fake) Codex, qa-member reviews on (fake) Claude, with the pipeline on. */
function setup(calls: object[], verify = "true") {
  env = makeEnv();
  const bin = path.join(env.root, "bin");
  fs.mkdirSync(bin);
  for (const name of ["claude", "codex"])
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${path.join(runtime, `fake-${name}.mjs`)}" "$@"\n`, { mode: 0o755 });
  const script = path.join(env.root, "script.json");
  fs.writeFileSync(script, JSON.stringify({ calls }));
  initGitRepo(env.repo);
  env.editProjectYaml((y) => `${y.replace("  fe-member:\n", "  fe-member:\n    runtime: codex\n").replace("  retry: 2", "  retry: 0").trimEnd()}
verify:
  cross_runtime: false
  max_rejections: 0
  commands: [{name: test, run: '${verify}'}]
solo:
  pipeline:
    enabled: true
    reviewer: qa-member
`);
  // Keep executable lookup inside the fixture, including after a failed spawn.
  // Expose only the utilities the CLI and fixture scripts actually need.
  for (const tool of ["git", "mv", "sh"]) {
    const executable = execFileSync("/bin/sh", ["-c", "command -v " + tool], { encoding: "utf8" }).trim();
    fs.symlinkSync(executable, path.join(bin, tool));
  }
  const vars = { ...process.env, PATH: bin, FAKE_SCRIPT: script };
  const runs = env.project().paths.runs;
  return {
    sync: (...args: string[]) => {
      const r = spawnSync(process.execPath, ["--import", "tsx", cli, "--home", env.home, ...args, "-p", "demo"], { encoding: "utf8", env: vars });
      return { code: r.status, out: r.stdout + r.stderr };
    },
    state: () => {
      const ids = fs.readdirSync(runs);
      expect(ids).toHaveLength(1);
      return loadRunState(path.join(runs, ids[0]!));
    },
    log: () => fs.readFileSync(path.join(runs, fs.readdirSync(runs)[0]!, "log.jsonl"), "utf8"),
    calls: () => Number(fs.readFileSync(`${script}.count`, "utf8")),
  };
}

describe("a Solo agent whose sandbox cannot commit", { timeout: 60_000 }, () => {
  it("holds an ambiguous three-event Codex failure on resume", () => {
    const t = setup([{ agent: "fe-member", fail: "unknown" }]);
    t.sync("run", "add a file", "--agent", "fe-member");
    const id = t.state().run_id;
    expect(t.state().end_reason).toBe("lead_failed");
    expect(t.calls()).toBe(1);
    expect(listAttempts(path.join(env.project().paths.runs, id))).toMatchObject([{ status: "failed", effect_scope: "unconfirmed" }]);
    const result = t.sync("resume", id);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("Cannot safely replay");
    expect(t.state().run_id).toBe(id);
    expect(t.calls()).toBe(1);
  });

  it("resumes, implements, gets committed by the dispatcher, reviewed, fixed and reviewed again in one run", () => {
    const t = setup([
      impl({ "src/web/new.txt": "x\n" }, "partial", BLOCKED, true),
      impl({}, "completed", FULL),
      review("FINDING: blocking in-scope | add a test\nREVIEW_VERDICT: changes_requested"),
      impl({ "src/web/fix.txt": "y\n" }, "blocked", BLOCKED, true),
      impl({}, "completed", FULL),
      review("REVIEW_VERDICT: pass"),
    ]);
    // An executable with a missing interpreter fails at spawn, before
    // the first runtime call. No CLI event can certify that on its own.
    const bin = path.join(env.root, "bin", "codex");
    const original = fs.readFileSync(bin);
    // Simulate an installation disappearing between preflight and spawn.
    fs.writeFileSync(bin + ".missing", "#!/nonexistent-lyceum-interpreter\n", { mode: 0o755 });
    fs.writeFileSync(bin, original.toString().replace("#!/bin/sh\n",
      '#!/bin/sh\nif [ "$*" = "exec resume --help" ]; then mv "$0.missing" "$0"; fi\n'));
    t.sync("run", "add a file\n## Review policy\ncross_runtime: inherit\nsource: task", "--agent", "fe-member");
    const id = t.state().run_id;
    expect(t.state().end_reason).toBe("lead_failed");
    expect(listAttempts(path.join(env.project().paths.runs, id))).toMatchObject([{ status: "failed", effect_scope: "no-external-effects" }]);
    expect(fs.existsSync(path.join(env.root, "script.json.count"))).toBe(false);
    fs.writeFileSync(bin, original);
    const r = t.sync("resume", id);
    expect(r.out).toContain("review: pass (2 rounds)");
    expect(r.code, r.out).toBe(0);
    const state = t.state();
    expect(state).toMatchObject({ run_id: id, outcome: "completed", review: "pass", needs_human_review: false });
    expect(state.reopened).toHaveLength(1);
    expect(t.calls()).toBe(6); // one failed spawn, then six CLI calls
    // Each review is of the commit the dispatcher made, and the commit holds the work.
    const heads = readLedger(ledgerPath(env.home, "demo")).entries.map((e) => e.head);
    expect(heads).toHaveLength(2);
    expect(heads[1]).toBe(state.result_branch!.head);
    const files = (head: string) => execFileSync("git", ["ls-tree", "-r", "--name-only", head], { cwd: env.repo, encoding: "utf8" });
    expect(files(heads[0]!)).toContain("src/web/new.txt");
    expect(files(heads[0]!)).not.toContain("src/web/fix.txt");
    expect(files(heads[1]!)).toContain("src/web/fix.txt");
  });

  it("keeps a second partial report: unfinished work is never upgraded or reviewed", () => {
    const unfinished = `${BLOCKED}\n- The API client is not written`;
    const t = setup([
      impl({ "src/web/new.txt": "x\n" }, "partial", unfinished, true),
      impl({ "src/web/new.txt": "x2\n" }, "partial", unfinished, true), // new content: Git skips the write of an object it already has
    ]);
    const r = t.sync("run", "add a file", "--agent", "fe-member");
    expect(r.code).toBe(2);
    expect(t.calls()).toBe(2);
    expect(t.state()).toMatchObject({ end_reason: "done", outcome: "partial" });
    expect(t.state().review).toBeUndefined();
  });

  it("does not ask when the report names no Git block", () => {
    const t = setup([impl({ "src/web/new.txt": "x\n" }, "partial", "## Result\nhalf\n\n## Not done\n- The API client is not written")]);
    t.sync("run", "add a file", "--agent", "fe-member");
    expect(t.calls()).toBe(1);
    expect(t.state().outcome).toBe("partial");
  });

  it("still judges the corrected report by the verify commands", () => {
    const t = setup([
      impl({ "src/web/new.txt": "x\n" }, "partial", BLOCKED, true),
      impl({}, "completed", FULL),
    ], "false");
    t.sync("run", "add a file", "--agent", "fe-member");
    expect(t.calls()).toBe(2);
    expect(t.state()).toMatchObject({ outcome: "partial", verify: [{ passed: false }] });
    expect(t.state().review).toBeUndefined();
  });

  it("asks again after a crash between counting the report and sending it back, instead of accepting it", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "crash");
    const plan = planWorkspace(project);
    let wakes = 0;
    const invoker: NonNullable<Parameters<typeof runTeam>[0]["invoker"]> = async (input) => {
      const [outcome, body] = wakes++ === 0 ? ["partial", BLOCKED.replace("{GIT_ERROR}", "Operation not permitted")] : ["completed", FULL];
      write(path.join(outboxDir(input.project, input.agent.name), `done-${wakes}.md`), `---\ntype: done\nsubject: r\noutcome: ${outcome}\n---\n\n${body}\n`);
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    };
    const common = { project, plan, runDir, invoker, log: () => {} };
    try {
      setFaultHook((step) => {
        if (step === "route:intent" && loadRunState(runDir).commit_block) throw new Error("crash");
      });
      await expect(runTeam({ ...common, task: prepareTask({ text: "x", cwd: env.root, runDir }), soloAgent: "fe-member" })).rejects.toThrow("crash");
    } finally {
      setFaultHook(undefined);
    }
    const done = await runTeam({ ...common, plan: planWorkspace(project, loadRunState(runDir)), resume: loadRunState(runDir) });
    expect(done.outcome).toBe("completed");
    expect(wakes).toBe(2);
  });

  it("leaves a Team lead's partial report as it was", () => {
    const body = BLOCKED.replace("{GIT_ERROR}", "insufficient permission for .git/objects");
    const t = setup([{ agent: "lead", mail: [{ type: "done", outcome: "partial", body }] }]);
    t.sync("run", "add a file", "--team");
    expect(t.calls()).toBe(1);
    expect(t.state().outcome).toBe("partial");
    expect(t.log()).not.toContain("commit-block");
  });
});

it("AC3 separates review refusals from submitting a report", () => {
  expect(["拒絕。僅提交審查報告。", "拒絕\n\n僅提交審查報告。"].map(mentionsCommitBlock)).toEqual([false, false]);
});
