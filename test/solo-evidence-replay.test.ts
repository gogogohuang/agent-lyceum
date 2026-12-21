import { appendEntry, LedgerEntrySchema } from "../src/review-ledger.js";
import { createHash } from "node:crypto";
import { criteria, digestOf } from "../src/review-evidence.js";
import { countFindings } from "../src/review-findings.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { historicalInvestigation } from "./fixtures/solo-evidence/historical.js";

import * as admission from "../src/solo-evidence-admission.js";
import * as snapshots from "../src/solo-evidence-finalize.js";
import { replay } from "../src/solo-evidence-replay.js";

for (const configured of [true, false]) it("blocks conflicting history " + configured, async ({ onTestFinished }) => {
  const { dir, cleanup } = await historicalInvestigation(configured);
  onTestFinished(cleanup);
  const file = join(dir, "state.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  const intact = replay(dir);
  expect(intact.status, JSON.stringify(intact.blockers)).toBe("PASS");
  // Model contradictions that survived the snapshot's internal consistency check.
  const validate = snapshots.validateSnapshot;
  const spy = vi.spyOn(snapshots, "validateSnapshot");
  onTestFinished(() => { spy.mockRestore(); });
  for (const mutation of ["criteria", "policy", "expected", "actual", "ref"]) {
    spy.mockImplementationOnce((...args) => {
      const snapshot = validate(...args);
      if (mutation === "criteria") snapshot.binding.data.criteria.pop();
      else if (mutation === "policy") snapshot.policy.scope.push("extra");
      else if (mutation === "actual" || mutation === "expected" || mutation === "ref")
        snapshot.rows[0]![mutation] = "wrong";
      return snapshot;
    });
    expect(replay(dir).blockers.join()).toContain(
      mutation === "criteria" || mutation === "policy" ? "requirements mismatch" : "rows mismatch",
    );
  }
  spy.mockRestore();
  const marker = state.verify_done;
  const workflow = state.workflow;
  const zero = "0".repeat(64);
  const mutations = {
    violation: { workflow: { ...workflow, readOnlyViolation: "changed" } },
    empty: { workflow: { ...workflow, accepted: [] } },
    reversed: { workflow: { ...workflow, accepted: [...workflow.accepted].reverse() } },
    marker: { verify_done: { ...marker, digest: zero } },
    nonzero: { verify_done: { ...marker, verification: "a".repeat(64) } },
    config: { verify_done: { ...marker, configDigest: "a".repeat(64) } },
    checkpoint: { verify_done: { ...marker, verification: zero } },
    failed: { verify: [{ ...state.verify?.[0], passed: false }] },
    ...(configured ? { missing: { verify: undefined }, absent: { verify_done: { ...marker, verification: undefined } } } : {}),
  };
  for (const [name, patch] of Object.entries(mutations)) {
    writeFileSync(file, JSON.stringify({ ...state, ...patch }));
    expect.soft(replay(dir).status, name).toBe("BLOCKED");
  }
  writeFileSync(file, "SECRET_ARCHIVE_TEXT");
  expect.soft(replay(dir).blockers.join()).not.toContain("SECRET");
  writeFileSync(file, JSON.stringify(state));
  mkdirSync(join(dir, "reviews"), { recursive: true });
  writeFileSync(join(dir, "reviews/r1.md"), "verdict: fail");
  expect.soft(replay(dir).status, "review").toBe("BLOCKED");
});

function offline(dir: string) {
  const home = join(dir, "unused");
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts"), "eval", "replay", ...args, "--json"], {
      cwd: dir, encoding: "utf8", env: { HOME: home, AGENT_LYCEUM_HOME: home, PATH: "", TSX_DISABLE_CACHE: "1" },
    });
  return { cli, home };
}

it("checks archived independent approval offline", async ({ onTestFinished }) => {
  // Historical implementation snapshots predate public admission of that workflow.
  // Only fixture generation uses the parser directly. Replay runs in an unmocked subprocess.
  const guard = vi.spyOn(admission, "enabledEvidencePolicy").mockImplementation(admission.parseEvidencePolicy);
  const { dir, cleanup, task } = await historicalInvestigation(true, true).finally(() => guard.mockRestore());
  onTestFinished(cleanup);
  const { cli } = offline(dir);
  const file = join(dir, "state.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  const record = state.verify.at(-1);
  const { sourceSha: head, baseSha } = snapshots.readSnapshot(dir, state.verify_done).binding.data;
  const required = criteria([{ label: "task", bytes: Buffer.from(task) }]);
  const evidence = { tree: record.diff_hash, verify_digest: digestOf(record), verify_index: state.verify.length };
  const target = { ...evidence, required, head, input_digest: record.input_digest, review_id: "r1",
    checks: required.map(id => ({ id, result: "pass", ref: "verify:1" })), findings: [] };
  const reply = "REVIEW_EVIDENCE: " + JSON.stringify(target) + "\nREVIEW_VERDICT: pass";
  const entry = { v: 2, delivery_id: state.deliveries?.at(-1), impl_run_id: state.run_id, review_id: "r1", head, base: baseSha,
    input_digest: record.input_digest, verify_head: head, impl_runtime: "codex", reviewer_runtime: "claude-code",
    reviewer_model: null, verdict: "pass", attempt_no: 1, at: new Date().toISOString(), findings: countFindings([]),
    raw_verdict: "pass", verdict_adjusted: false, evidence: { ...evidence, read_only: true },
    reply_sha256: createHash("sha256").update(reply).digest("hex") };
  writeFileSync(file, JSON.stringify({ ...state, review: "pass", review_rounds: 1, needs_human_review: false }));
  mkdirSync(join(dir, "reviews"), { recursive: true });
  writeFileSync(join(dir, "review-attempt"), "r1");
  const ledger = join(dir, "review-ledger.jsonl");
  const projectLedger = join(dir, "../../review-ledger.jsonl");
  appendEntry(projectLedger, LedgerEntrySchema.parse({ ...entry, usage: { private: "secret" } }), 2, dir);
  expect(replay(dir).blockers.join()).toContain("review evidence");
  const review = join(dir, "reviews/r1.md");
  writeFileSync(review, reply);
  const result = cli(dir);
  expect(readFileSync(ledger, "utf8")).not.toContain("secret");
  expect(JSON.parse(result.stdout), result.stdout).toMatchObject({ status: "BLOCKED", matrix: { review: { approved: true } } });
  for (const patch of [{ head: baseSha }, { delivery_id: "a".repeat(64) },
    { impl_runtime: "codex,claude-code" }, { reviewer_runtime: "codex" }]) {
    writeFileSync(ledger, JSON.stringify({ ...entry, ...patch }));
    expect.soft(replay(dir).blockers.join(), JSON.stringify(patch)).toContain("review evidence");
  }
  const conflict = reply + "\nREVIEW_VERDICT: fail";
  writeFileSync(review, conflict);
  writeFileSync(ledger, JSON.stringify({ ...entry, reply_sha256: createHash("sha256").update(conflict).digest("hex") }));
  expect(replay(dir).blockers.join()).toContain("review evidence");
  writeFileSync(ledger, JSON.stringify(entry));
  writeFileSync(review, reply + " ");
  expect(JSON.parse(cli(dir).stdout).blockers.join()).toContain("review evidence");

  const first = { ...target, head: baseSha, review_id: "prior", checks: required.map(id => ({ id, result: "fail", ref: "verify:1" })) };
  const rejected = "REVIEW_EVIDENCE: " + JSON.stringify(first) + "\nREVIEW_VERDICT: fail";
  const previous = { ...entry, review_id: "prior", head: baseSha, verify_head: baseSha, verdict: "fail", raw_verdict: "fail",
    reply_sha256: createHash("sha256").update(rejected).digest("hex") };
  writeFileSync(projectLedger, JSON.stringify(previous) + "\n");
  writeFileSync(review, reply);
  writeFileSync(join(dir, "reviews/prior.md"), rejected);
  writeFileSync(file, JSON.stringify({ ...state, review: "pass", review_rounds: 2, needs_human_review: false }));
  appendEntry(projectLedger, LedgerEntrySchema.parse({ ...entry, attempt_no: 2 }), 2, dir);
  expect(JSON.parse(cli(dir).stdout)).toMatchObject({ status: "BLOCKED", matrix: { review: { approved: true } } });
  const archive = readFileSync(ledger, "utf8");
  writeFileSync(ledger, archive.split("\n")[1]!);
  expect(replay(dir).blockers.join()).toContain("review evidence");
  writeFileSync(ledger, archive);
  writeFileSync(join(dir, "reviews/prior.md"), rejected + " ");
  expect(replay(dir).blockers.join()).toContain("review evidence");
});

it("replays intact historical investigations offline", async ({ onTestFinished }) => {
  const { dir, cleanup, task } = await historicalInvestigation();
  onTestFinished(cleanup);
  const { cli, home } = offline(dir);
  const before = readdirSync(dir);
  const success = cli(dir);
  expect(success.status, success.stderr + success.stdout).toBe(0);
  expect(JSON.parse(success.stdout)).toMatchObject({ historical: true, status: "PASS" });
  expect(readdirSync(dir)).toEqual(before);
  expect(existsSync(home)).toBe(false);
  expect(cli().status).toBe(2);

  const file = join(dir, "task.md");
  unlinkSync(file);
  const missing = cli(dir);
  expect(missing.status).toBe(1);
  expect(JSON.parse(missing.stdout).blockers.join()).toContain("task.md");
  for (const size of [262144, 262145]) {
    writeFileSync(file, task.padEnd(size));
    expect(replay(dir).blockers.join()).toContain(size === 262144 ? "mismatch" : "limit");
  }
  writeFileSync(file, task);
  const link = join(dir, "alias");
  symlinkSync(dir, link);
  expect(replay(join(link, "evidence")).blockers.join()).toContain("ancestor");
  const state = join(dir, "state.json");
  const raw = readFileSync(state, "utf8");
  writeFileSync(state, JSON.stringify({ ...JSON.parse(raw), reviews: [{ verdict: "pass" }] }));
  expect(replay(dir).blockers.join()).toContain("review");
  writeFileSync(state, JSON.stringify({ ...JSON.parse(raw), review: "pass", reviews: [] }));
  expect(replay(dir).blockers.join()).toContain("review");
  writeFileSync(state, raw);
  writeFileSync(join(dir, "result.md"), "changed");
  expect(replay(dir).blockers.join()).toContain("result.md");
});
