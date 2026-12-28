import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import * as dispatcher from "../src/dispatcher.js";
import * as doctor from "../src/doctor.js";
import { setFaultHook } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { workflowStage } from "../src/solo-workflow.js";
import { FULL_DONE, git, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

let cli: Command;
beforeAll(async () => {
  const parse = vi.spyOn(Command.prototype, "parseAsync").mockImplementation(async function(this: Command) { return this; });
  await import("../src/cli.js");
  cli = parse.mock.contexts[0]!;
  parse.mockRestore();
});
afterEach(() => {
  setFaultHook(undefined);
  vi.restoreAllMocks();
});

const task = `---
workflow: investigate
verify_done: {version: 1, kind: investigation, scope: [src], checks: [], fixtures: [], risks: []}
---
## Acceptance criteria
- AC-01 Confirm | {"path":"src/a","start":1,"end":1,"expected":"one"}`;
const follow = '## Acceptance criteria\n- AC-02 Second | {"path":"src/a","start":2,"end":2,"expected":"two"}';

function fixture(cleanup: (cb: () => void) => void, mode = "normal") {
  const env = makeEnv();
  cleanup(() => env.cleanup());
  initGitRepo(env.repo, { "src/a": "one\ntwo\n" });
  const sha = git(env.repo, "rev-parse", "HEAD").trim();
  const counter = join(env.root, "checks");
  registerReviewer(env, "test-reviewer");
  env.editProjectYaml(s => s.replace("max_rounds: 0", "max_rounds: 5") + "\nsolo: {pipeline: {enabled: true, reviewer: test-reviewer}}\n" +
    (mode === "interrupt" ? `verify:
  commands:
    - name: unit
      run: >-
        printf x >> '${counter.replaceAll("'", "'\\''")}'
      timeout_sec: 5
` : ""));
  let dir = "";
  const wakes: string[] = [];
  const run = dispatcher.runTeam;
  vi.spyOn(doctor, "preflightRuntimes").mockResolvedValue({ warnings: [], errors: [] });
  vi.spyOn(dispatcher, "runTeam").mockImplementation(opts => {
    dir = opts.runDir;
    return run({ ...opts, invoker: async input => {
      const state = loadRunState(dir);
      const stage = workflowStage(state.workflow!);
      wakes.push(stage);
      const { epoch, nonce } = state.verify_done!;
      const observation = (id: string, value: string) => ({
        nonce, method: "observation", id, expected: value, actual: value, status: "PASS", ref: "obs." + id,
      });
      const rows: unknown[] = [observation("AC-01", mode === "stale" ? "old" : "one")];
      if (epoch === 2) rows.push(observation("AC-02", "two"));
      if (mode === "interrupt") {
        rows.push({ nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" });
        if (stage === "cause-report") setFaultHook(step => {
          if (step === "evidence:intent") throw Error("QA interruption");
        });
      }
      if (mode === "write" && wakes.length === 1) write(join(input.workspace?.root ?? input.project.dir, "src/a"), "changed\n");
      write(join(outboxDir(input.project, input.agent.name), stage + ".md"),
        `---\ntype: done\nsubject: Stage\noutcome: completed\n---\n${FULL_DONE}
## Workflow evidence
Stage: ${stage}
Status: pass
Observed src/a:1-2 at ${mode === "revision" ? "b".repeat(40) : sha} in ${mode === "repo" ? realpathSync(env.repo) + "-wrong" : realpathSync(env.repo)} within src: one, two
## Verify done
${JSON.stringify(rows)}
`);
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    } });
  });
  const errors = vi.spyOn(console, "error");
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  const invoke = async (...args: string[]) => {
    exit.mockClear();
    await cli.parseAsync(["--home", env.home, args[0]!, "-p", "demo", ...args.slice(1)], { from: "user" });
    return exit.mock.calls;
  };
  const state = () => loadRunState(dir);
  return {
    errors, sha, wakes, state, counter, repo: env.repo,
    start: (text = task) => invoke("run", "--agent", "lead", "--", text),
    resume: (...extra: string[]) => invoke("resume", state().run_id, ...extra),
    file: (name: string) => join(dir, name),
    replay(expected: "PASS" | "BLOCKED") {
      const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts"),
        "eval", "replay", realpathSync(dir), "--json"], { cwd: dir, encoding: "utf8", timeout: 15000,
        env: { HOME: env.root, AGENT_LYCEUM_DATA_HOME: env.home, PATH: "", TSX_DISABLE_CACHE: "1" } });
      expect(child.status, child.stderr + child.stdout).toBe(expected === "PASS" ? 0 : 1);
      const result = JSON.parse(child.stdout);
      expect(result.status).toBe(expected);
      return result;
    },
  };
}

it("replays both CLI epochs offline and rejects same-length edits to either document", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  expect(await f.start()).toEqual([[0]]);
  const first = f.state().verify_done!;
  expect(f.replay("PASS")).toMatchObject({ sourceSha: f.sha, matrix: {
    mandatory: "PASS", taskOutcome: "completed", review: { approved: false, required: false },
    delivery: { observed: false, eligible: false }, rows: [{ id: "AC-01", actual: "one" }],
  } });
  const before = readFileSync(f.file("state.json"));
  expect(await f.resume(follow.replace("AC-02", "AC-01"))).toEqual([[1]]);
  expect(readFileSync(f.file("state.json"))).toEqual(before);
  expect(await f.resume(follow)).toEqual([[0]]);
  const second = f.state().verify_done!;
  expect(second.epoch).toBe(2);
  expect(second.nonce).not.toBe(first.nonce);
  expect(second.snapshotId).not.toBe(first.snapshotId);
  expect(f.replay("PASS").matrix.rows).toMatchObject([{ id: "AC-01", actual: "one" }, { id: "AC-02", actual: "two" }]);
  for (const name of ["task.md", "followups/1.md"]) {
    const file = f.file(name);
    const original = readFileSync(file, "utf8");
    // Simulate replacement of a protected archive document without changing its length.
    chmodSync(file, 0o600);
    write(file, original.replace("Confirm", "confirm").replace("Second", "second"));
    expect(f.replay("BLOCKED").blockers.join()).toContain(name);
    write(file, original);
  }
}, 60000);

it("resumes frozen intent without repeating configured verification or author wakes", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished, "interrupt");
  expect(await f.start()).toEqual([[1]]);
  expect(f.errors.mock.calls.flat()).toContain("QA interruption");
  setFaultHook(undefined);
  expect(readFileSync(f.counter, "utf8")).toBe("x");
  f.replay("BLOCKED");
  // The interrupted dispatcher ran inside this still-live Vitest worker. Simulate process loss.
  const file = f.file("state.json");
  write(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pid: 2147483647 }));
  expect(await f.resume()).toEqual([[0]]);
  expect(f.wakes).toEqual(["evidence", "cause-report"]);
  expect(f.state().verify).toHaveLength(1);
  expect(f.replay("PASS").matrix.rows).toContainEqual(expect.objectContaining({ id: "unit", actual: "exit 0" }));
  expect(readFileSync(f.counter, "utf8")).toBe("x");
}, 40000);

for (const mode of ["stale", "missing", "write", "repo", "revision"]) it("refuses claimed PASS for " + mode + " source", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished, mode);
  const text = mode === "missing" ? task.replace("src/a", "src/missing") : mode === "stale" ? task.replace('"one"', '"old"') : task;
  const exits = await f.start(text);
  if (mode === "write") expect(f.state().workflow?.readOnlyViolation).toBeTruthy();
  else {
    expect(exits).toEqual([[1]]);
    expect(f.errors.mock.calls.flat().join()).toMatch(
      mode === "repo" || mode === "revision" ? /Invalid investigation citation/ : /evidence|Missing regular blob/i);
  }
  expect(f.state().verify_done?.snapshotId).toBeUndefined();
  f.replay("BLOCKED");
  expect(git(f.repo, "rev-parse", "HEAD").trim()).toBe(f.sha);
  expect(git(f.repo, "status", "--porcelain")).toBe("");
}, 20000);
