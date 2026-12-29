import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createRunLog } from "../src/run-log.js";
import { loadRunState } from "../src/run-store.js";
import { submitReview } from "../src/review-submit.js";
import { evidenceReply, makeReviewFixture, type ReviewFixture } from "./review-fixture.js";

let fx: ReviewFixture;
afterEach(() => fx?.env.cleanup());

function fixture(auth = true) {
  fx = makeReviewFixture({ verifyCommand: 'touch "$VERIFY_CALLED" && exit 1' });
  fx.setState(s => { s.outcome = "completed"; });
  const reviewer = auth ? "fe-member" : "inspector";
  const { root, config, home } = fx.env;
  const project = path.join(config, "projects", "demo", "project.yaml");
  fs.appendFileSync(project, "solo:\n  pipeline: { enabled: true, reviewer: fe-member }\n");
  const script = path.join(root, "script.json");
  const calls = path.join(root, "calls");
  const verify = path.join(root, "verify-called");
  fs.writeFileSync(script, JSON.stringify({ calls: [...(auth ? [{ fail: "auth" }] : []), { result: "REVIEW_VERDICT: pass" }] }));
  fs.writeFileSync(calls, "");
  for (const runtime of ["codex", "claude"]) {
    const fake = path.resolve("test/fixtures/runtime", "fake-" + runtime + ".mjs");
    fs.writeFileSync(path.join(root, runtime), `#!/bin/sh
case "$*" in
  --version|*--help) ;;
  *) echo "${runtime} $AGENT_LYCEUM_AGENT" >> "${calls}"
     [ "$AGENT_LYCEUM_AGENT" = "${reviewer}" ] || exit 99 ;;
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
    expect(fs.readFileSync(calls, "utf8")).toBe((`codex ${reviewer}\n`).repeat(count));
  };
  return { resume, status, check, project, cli };
}

function setup() {
  const { resume, status, check, project } = fixture();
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

it("CLI recovers the unbound #566 stage sequence only with proof of contention and a verified correction", async () => {
  const { resume, status, check, project, cli } = fixture(false);
  const prior = await submitReview({
    home: fx.env.home, project: "demo", implRunId: fx.runId, reviewer: "fe-member",
    structured: true, say: () => {}, invoker: async i => evidenceReply(i.userPrompt, "changes_requested"),
  });
  expect(prior.ok).toBe(true);
  const original = fs.readFileSync(fx.ledger, "utf8");
  const head = fx.fix("src/web/a.txt", "corrected");
  fx.setState(s => {
    s.review = "skipped";
    s.review_reason = "call-failed";
    s.needs_human_review = true;
    s.review_rounds = 1;
  });
  const config = fs.readFileSync(project, "utf8").replace("reviewer: fe-member", "reviewer: inspector")
    + "reviewers:\n  inspector: { runtime: codex }\n";
  const persona = path.join(fx.env.config, "projects/demo/agents/inspector");
  fs.mkdirSync(persona, { recursive: true });
  fs.writeFileSync(path.join(persona, "AGENT.md"), "Review.\n");
  fs.writeFileSync(project, config);
  const reason = "call-failed: The review could not be completed: demo.inspector is already being called (call 20261229T171122108Z-0123456789abcdef0123456789abcdef, pid 1234). Wait for it to finish.. Nothing was recorded; submit again.";
  const log = path.join(fx.runDir, "log.jsonl");
  const record = createRunLog(log, 0);
  const stages = (detail: string, round = 2, summary = detail) => {
    record("stage-start", { schema_version: 1, stage: "review", head, round });
    record("stage-end", { schema_version: 1, stage: "review", head, ok: false, detail });
    record("stage-end", { schema_version: 1, stage: "pipeline", rounds: 1, review: "skipped", needs_human_review: true, reason: summary });
  };
  const blocked = () => {
    const r = status();
    expect(r.review_retryable).toBeUndefined();
    expect(r.review_recovery_blocked).toContain("lock refusal");
  };
  stages("call-failed: timeout");
  blocked();
  stages(reason.replace("0123456789abcdef0123456789abcdef", "unknown"));
  blocked();
  stages(reason, 1);
  blocked();
  stages("call-failed: unknown", 2, reason);
  blocked();
  stages(reason.replace("demo.inspector", "other.inspector"));
  blocked();
  stages(reason);
  const before = loadRunState(fx.runDir);
  fs.writeFileSync(fx.ledger, original.replace("changes_requested", "pass"));
  blocked();
  fs.writeFileSync(fx.ledger, original);
  fx.setState(s => { s.result_branch!.base = fx.head; });
  blocked();
  fx.setState(s => { s.result_branch!.base = fx.base; s.verify!.at(-1)!.passed = false; });
  blocked();
  fx.setState(s => { s.verify!.at(-1)!.passed = true; s.result_branch!.head = fx.head; });
  blocked();
  fx.setState(s => { s.result_branch!.head = head; });
  fs.writeFileSync(project, config.replace("enabled: true", "enabled: true, max_review_rounds: 1"));
  blocked();
  fs.writeFileSync(project, config.replace("verify:", "verify:\n  cross_runtime: true").replace("runtime: codex", "runtime: claude-code"));
  blocked();
  fs.writeFileSync(project, config);
  expect(status()).toMatchObject({ review_failure: "busy", review_recovery: "retry", delivery: { state: "blocked", reason: "review_busy" } });
  expect(cli("review", "submit", fx.runId, "--reviewer", "inspector").stderr).toContain("resume " + fx.runId);
  check(0);
  const r = resume();
  expect(r.stdout, r.stderr).toContain("gate=passed human=false");
  expect(loadRunState(fx.runDir)).toMatchObject({ review: "pass", review_rounds: 2, result_branch: before.result_branch, verify: before.verify });
  const ledger = fs.readFileSync(fx.ledger, "utf8");
  expect(ledger.startsWith(original)).toBe(true);
  expect(JSON.parse(ledger.slice(original.length))).toMatchObject({ impl_run_id: fx.runId, verdict: "pass", head, base: fx.base });
  expect(status().delivery.state).toBe("deliverable");
  check(1);
}, 45000);
