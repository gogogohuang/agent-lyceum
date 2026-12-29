import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadRunState } from "../src/run-store.js";
import { submitReview } from "../src/review-submit.js";
import { evidenceReply, makeReviewFixture, type ReviewFixture } from "./review-fixture.js";

let fx: ReviewFixture;
afterEach(() => fx?.env.cleanup());

function setup() {
  fx = makeReviewFixture({ verifyCommand: 'touch "$VERIFY_CALLED" && exit 1' });
  fx.setState(s => { s.outcome = "completed"; });
  const { root, config, home } = fx.env;
  const project = path.join(config, "projects", "demo", "project.yaml");
  fs.appendFileSync(project, "solo:\n  pipeline: { enabled: true, reviewer: fe-member }\n");
  const script = path.join(root, "script.json");
  const calls = path.join(root, "calls");
  const verify = path.join(root, "verify-called");
  fs.writeFileSync(script, JSON.stringify({ calls: [{ fail: "auth" }, { result: "REVIEW_VERDICT: pass" }] }));
  fs.writeFileSync(calls, "");
  for (const runtime of ["codex", "claude"]) {
    const fake = path.resolve("test/fixtures/runtime", "fake-" + runtime + ".mjs");
    fs.writeFileSync(path.join(root, runtime), `#!/bin/sh
case "$*" in
  --version|*--help) ;;
  *) echo "${runtime} $AGENT_LYCEUM_AGENT" >> "${calls}"
     [ "$AGENT_LYCEUM_AGENT" = fe-member ] || exit 99 ;;
esac
exec "${process.execPath}" "${fake}" "$@"
`, { mode: 0o755 });
  }
  const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--home", home, ...args, "-p", "demo"], {
    encoding: "utf8", timeout: 15000,
    env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, FAKE_SCRIPT: script, VERIFY_CALLED: verify },
  });
  const resume = () => cli("resume", fx.runId);
  const status = () => {
    const r = cli("status", "--task-id", fx.runId, "--json");
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout).run;
  };
  const check = (count: number) => {
    expect(fs.existsSync(verify)).toBe(false);
    expect(fs.readFileSync(calls, "utf8")).toBe("codex fe-member\n".repeat(count));
  };
  const first = resume();
  expect(first.stdout, first.stderr).toContain("review: skipped (0 rounds");
  check(1);
  expect(status()).toMatchObject({ review_failure: "auth", review_recovery: "retry" });
  const refused = () => {
    const r = resume();
    expect(r.stderr + r.stdout).toContain("nothing to resume");
  };
  return { resume, refused, status, check, project };
}

it("CLI resume recovers only the first review and passes the same delivery once", () => {
  const { resume, refused, status, check } = setup();
  const before = loadRunState(fx.runDir);
  const r = resume();
  expect(r.status, r.stderr + r.stdout).toBe(0);
  expect(r.stdout).toContain("gate=passed human=false");
  const after = loadRunState(fx.runDir);
  expect(after).toMatchObject({ run_id: fx.runId, review: "pass", review_rounds: 1 });
  for (const key of ["result_branch", "deliveries", "verify", "verify_done", "wakes"] as const) {
    expect(after[key]).toEqual(before[key]);
  }
  expect(status().delivery.state).toBe("deliverable");
  const ledger = fs.readFileSync(fx.ledger, "utf8");
  expect(JSON.parse(ledger)).toMatchObject({ impl_run_id: fx.runId, head: fx.head, verdict: "pass", reviewer_runtime: "codex" });
  refused();
  check(2);
  expect(fs.readFileSync(fx.ledger, "utf8")).toBe(ledger);
}, 30000);

it("withdraws CLI recovery when the same reviewer changes model", () => {
  const { refused, status, check, project } = setup();
  fs.appendFileSync(project, "reviewers:\n  fe-member: { runtime: codex, model: changed }\n");
  expect(status()).not.toHaveProperty("review_retryable");
  refused();
  check(1);
  expect(fs.existsSync(fx.ledger)).toBe(false);
}, 30000);

it("CLI refuses to retry when the ledger already contains a verdict", async () => {
  const { refused, status, check } = setup();
  const result = await submitReview({
    home: fx.env.home, project: "demo", implRunId: fx.runId, reviewer: "fe-member",
    structured: true, say: () => {}, invoker: async i => evidenceReply(i.userPrompt),
  });
  expect(result.ok).toBe(true);
  const ledger = fs.readFileSync(fx.ledger, "utf8");
  expect(status()).not.toHaveProperty("review_retryable");
  refused();
  check(1);
  expect(fs.readFileSync(fx.ledger, "utf8")).toBe(ledger);
  expect(loadRunState(fx.runDir).review).toBe("skipped");
}, 30000);
