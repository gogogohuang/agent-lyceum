import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadRunState } from "../src/run-store.js";
import { readSnapshot } from "../src/solo-evidence-finalize.js";
import { FULL_DONE, git, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

for (const stale of [false, true]) it(stale ? "CLI refuses stale source" : "CLI publishes fresh investigation snapshots on resume", ({ onTestFinished }) => {
  const env = makeEnv();
  onTestFinished(() => env.cleanup());
  initGitRepo(env.repo, { "src/a": "abc\n" });
  const sha = git(env.repo, "rev-parse", "HEAD").trim();
  registerReviewer(env, "test-reviewer");
  env.editProjectYaml(s => s.replace("max_rounds: 0", "max_rounds: 5") +
    "\nsolo: {pipeline: {enabled: true, reviewer: test-reviewer}}\n");
  const runs = join(env.home, "projects/demo/runs");
  const value = stale ? "old" : "abc";
  const criteria = `## Acceptance criteria
- AC-01 Confirm | {"path":"src/a","start":1,"end":1,"expected":"${value}"}`;
  const task = `---
workflow: investigate
verify_done: {version: 1, kind: investigation, scope: [src], checks: [], fixtures: [], risks: []}
---
${criteria}`;
  const executable = join(env.root, "claude");
  write(executable, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) console.log("2.1.0");
else if (process.argv.includes("--help")) console.log("--output-format --resume --settings --effort");
else {
  fs.readFileSync(0);
  const runs = ${JSON.stringify(runs)};
  const dir = runs + "/" + fs.readdirSync(runs)[0];
  const state = JSON.parse(fs.readFileSync(dir + "/state.json"));
  const stage = ["evidence", "cause-report"][state.workflow.accepted.length];
  const { nonce, epoch } = state.verify_done;
  const value = ${JSON.stringify(value)};
  const rows = ["AC-01", "AC-02"].slice(0, epoch).map(id => ({
    nonce, id, method: "observation", expected: value, actual: value, status: "PASS", ref: "obs." + id
  }));
  fs.writeFileSync(dir + "/mail/outbox/lead/" + stage + ".md",
    "---\\ntype: done\\nsubject: Stage\\noutcome: completed\\n---\\n" + ${JSON.stringify(FULL_DONE)} +
    "\\n## Workflow evidence\\nStage: " + stage + "\\nStatus: pass\\nObserved facts\\n## Verify done\\n" + JSON.stringify(rows) + "\\n");
  console.log(JSON.stringify({ type: "result", result: "done", is_error: false }));
}
`);
  fs.chmodSync(executable, 0o700);
  function cli(exit: number, ...args: string[]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--home", env.home, ...args], {
      env: { HOME: env.root, PATH: env.root + ":/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8", timeout: 15000,
    });
    expect(result.status, result.stderr + result.stdout).toBe(exit);
    return result.stderr;
  }
  const errors = cli(stale ? 1 : 0, "run", "-p", "demo", "--agent", "lead", "--", task);
  const [id] = fs.readdirSync(runs);
  const dir = fs.realpathSync(join(runs, id!));
  const first = loadRunState(dir).verify_done!;
  if (stale) {
    expect(errors).toMatch(/evidence/i);
    expect(first.snapshotId).toBeUndefined();
    return;
  }
  expect(first.epoch).toBe(1);
  expect(readSnapshot(dir, { ...first, snapshotId: first.snapshotId! })).toMatchObject({
    binding: { data: { sourceSha: sha } },
    matrix: { mandatory: "PASS", rows: [{ id: "AC-01", actual: "abc" }] },
  });
  cli(0, "resume", "-p", "demo", id!, criteria.replace("AC-01", "AC-02"));
  const next = loadRunState(dir).verify_done!;
  expect(next.epoch).toBe(2);
  expect(next.nonce).not.toBe(first.nonce);
  expect(next.snapshotId).not.toBe(first.snapshotId);
  expect(readSnapshot(dir, { ...next, snapshotId: next.snapshotId! })).toMatchObject({
    binding: { data: { sourceSha: sha } },
    matrix: { mandatory: "PASS", rows: [{ id: "AC-01", actual: "abc" }, { id: "AC-02", actual: "abc" }] },
  });
});
