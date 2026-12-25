import "./native-git.js";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { expect, it, type MockInstance, vi } from "vitest";
import * as dispatcher from "../src/dispatcher.js";
import * as doctor from "../src/doctor.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { workflowStage } from "../src/solo-workflow.js";
import { readSnapshot } from "../src/solo-evidence-finalize.js";
import { FULL_DONE, initGitRepo, makeEnv, registerReviewer, type TestEnv, write } from "./helpers.js";

const text = "---\nworkflow: investigate\nverify_done: {version: 1, kind: investigation, scope: [src], checks: [], fixtures: [], risks: []}\n---\n## Acceptance criteria\n- AC-01 Confirm | {\"path\":\"src/a\",\"start\":1,\"end\":1,\"expected\":\"abc\"}";

// The module parses argv once, on its first import, so both tests use the program captured then.
let program: Command | undefined;
async function loadCli() {
  if (program) return program;
  const parse = vi.spyOn(Command.prototype, "parseAsync").mockImplementation(async function(this: Command) { return this; });
  await import("../src/cli.js");
  program = parse.mock.contexts[0]!;
  parse.mockRestore();
  return program;
}

/** A project with a scripted author, driven through the CLI. */
async function withCli(test: (t: { env: TestEnv; cli: Command; exit: MockInstance<typeof process.exit>; runDir: () => string }) => Promise<void>) {
  const env = makeEnv();
  try {
    initGitRepo(env.repo, { "src/a": "abc\n" });
    registerReviewer(env, "test-reviewer");
    env.editProjectYaml(s => s + "\nsolo: {pipeline: {enabled: true, reviewer: test-reviewer}}\n");
    let dir = "";
    const run = dispatcher.runTeam;
    vi.spyOn(doctor, "preflightRuntimes").mockResolvedValue({ warnings: [], errors: [] });
    vi.spyOn(dispatcher, "runTeam").mockImplementation(opts => {
      dir = opts.runDir;
      return run({ ...opts, invoker: async input => {
        const state = loadRunState(dir);
        const stage = workflowStage(state.workflow!);
        const rows = [{ nonce: state.verify_done!.nonce, method: "observation", id: "AC-01",
          expected: "abc", actual: "abc", status: "PASS", ref: "obs.AC-01" }];
        if (state.verify_done!.epoch === 2) rows.push({ ...rows[0]!, id: "AC-02", ref: "obs.AC-02" });
        write(path.join(outboxDir(input.project, input.agent.name), stage + ".md"),
          "---\ntype: done\nsubject: Stage\noutcome: completed\n---\n" + FULL_DONE +
          "\n## Workflow evidence\nStage: " + stage + "\nStatus: pass\nFINDINGS " + JSON.stringify({ facts: rows.map(row => row.ref), hypotheses: [] }) + "\n## Verify done\n" + JSON.stringify(rows) + "\n");
        return { ok: true, text: "", exitCode: 0, timedOut: false };
      } });
    });
    const cli = await loadCli();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await test({ env, cli, exit, runDir: () => dir });
  } finally {
    vi.restoreAllMocks();
    env.cleanup();
  }
}

it("publishes an investigation through CLI run under its own lease", () => withCli(async ({ env, cli, exit, runDir }) => {
  await cli.parseAsync(["--home", env.home, "run", "-p", "demo", "--agent", "lead", "--", text], { from: "user" });
  expect(exit.mock.calls).toEqual([[0]]);
  const { epoch, nonce, snapshotId } = loadRunState(runDir()).verify_done!;
  expect(snapshotId).toBeTruthy();
  readSnapshot(fs.realpathSync(runDir()), { epoch, nonce, snapshotId: snapshotId! });
  const next = text.slice(text.indexOf("##")).replace("AC-01", "AC-02");
  await cli.parseAsync(["--home", env.home, "resume", "-p", "demo", path.basename(runDir()), next], { from: "user" });
  expect(exit.mock.calls).toEqual([[0], [0]]);
  const fresh = loadRunState(runDir()).verify_done!;
  expect(fresh.epoch).toBe(2);
  expect(fresh.nonce).not.toBe(nonce);
  readSnapshot(fs.realpathSync(runDir()), { ...fresh, snapshotId: fresh.snapshotId! });
}));

it("publishes no snapshot for an investigation with external sources", () => withCli(async ({ env, cli, runDir }) => {
  const external = text.replace("## Acceptance", 'INVESTIGATION {"externalSources":["PR 42"],"machineCases":[]}\n## Acceptance');
  await cli.parseAsync(["--home", env.home, "run", "-p", "demo", "--agent", "lead", "--", external], { from: "user" });
  expect(loadRunState(runDir()).verify_done?.snapshotId).toBeUndefined();
}));
