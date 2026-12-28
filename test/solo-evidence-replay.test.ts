import { appendEntry, LedgerEntrySchema } from "../src/review-ledger.js";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { historicalInvestigation } from "./fixtures/solo-evidence/historical.js";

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
      cwd: dir, encoding: "utf8", env: { HOME: home, AGENT_LYCEUM_DATA_HOME: home, PATH: "", TSX_DISABLE_CACHE: "1" },
    });
  return { cli, home };
}

/** An archived implementation run with one approved independent review, and the review's parts for a test to change. */
async function approvedArchive(onTestFinished: (fn: () => void) => void) {
  const { dir, cleanup, phases, review: submit } = await historicalInvestigation(true, true, true);
  onTestFinished(cleanup);
  const { cli } = offline(dir);
  expect(replay(dir).blockers).toEqual(["Missing, stale or conflicting archived review evidence"]);
  const verdict = await submit();
  expect(verdict, verdict.reason).toMatchObject({ review: "pass", rounds: 1, needsHumanReview: false });
  const file = join(dir, "state.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  const { sourceSha: head, baseSha } = snapshots.readSnapshot(dir, state.verify_done).binding.data;
  expect(phases).toEqual(["red@" + baseSha, "green@" + head, "risk@" + head]);
  const ledger = join(dir, "review-ledger.jsonl");
  const projectLedger = join(dir, "../../review-ledger.jsonl");
  const entry = JSON.parse(readFileSync(ledger, "utf8"));
  const review = join(dir, "reviews", entry.review_id + ".md");
  const reply = readFileSync(review, "utf8");
  const target = JSON.parse(/REVIEW_EVIDENCE: (.+)/.exec(reply)![1]!);
  const required: string[] = target.required;
  return { dir, cli, file, state, baseSha, ledger, projectLedger, entry, review, reply, target, required };
}

it("checks archived independent approval offline", async ({ onTestFinished }) => {
  const { dir, cli, state } = await approvedArchive(onTestFinished);
  const result = cli(dir);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "PASS", matrix: { review: { required: true, completed: true, approved: true } } });

  const sidecar = join(dir, "evidence-probes-" + state.verify_done.epoch + ".json");
  const bytes = readFileSync(sidecar, "utf8");
  for (const reason of ["invalid or incomplete", "missing or unsafe"]) {
    if (reason.startsWith("invalid")) writeFileSync(sidecar, bytes + " ");
    else unlinkSync(sidecar);
    const blocked = replay(dir);
    expect(blocked.status).toBe("BLOCKED");
    expect(blocked.blockers).toEqual(["evidence-probes-1.json: " + reason + " probe evidence"]);
  }
});

it("blocks a changed archived approval offline", async ({ onTestFinished }) => {
  const { dir, cli, baseSha, ledger, entry, review, reply } = await approvedArchive(onTestFinished);
  unlinkSync(review);
  expect(replay(dir).blockers.join()).toContain("review evidence");
  writeFileSync(review, reply);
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
});

it("checks an archived rejection offline", async ({ onTestFinished }) => {
  const { dir, file, state, baseSha, ledger, entry, review, target, required } = await approvedArchive(onTestFinished);
  const failed = "REVIEW_EVIDENCE: " + JSON.stringify({ ...target,
    checks: required.map(id => ({ id, result: "fail", ref: "verify:1" })) }) + "\nREVIEW_VERDICT: fail";
  const rejection = { ...entry, verdict: "fail", raw_verdict: "fail",
    reply_sha256: createHash("sha256").update(failed).digest("hex") };
  writeFileSync(review, failed);
  writeFileSync(ledger, JSON.stringify(rejection));
  expect(replay(dir).status).toBe("BLOCKED"); // conflicting pass summary
  writeFileSync(file, JSON.stringify({ ...state, review: "fail", needs_human_review: true }));
  expect(replay(dir)).toMatchObject({ status: "FAIL", matrix: { mandatory: "PASS",
    review: { completed: true, approved: false, verdict: "fail" }, delivery: { eligible: false } } });
  writeFileSync(ledger, JSON.stringify({ ...rejection, head: baseSha, verify_head: baseSha }));
  expect(replay(dir).status).toBe("BLOCKED");
  writeFileSync(ledger, JSON.stringify(rejection));
  writeFileSync(review, failed + " ");
  expect(replay(dir).status).toBe("BLOCKED");
});

it("checks an archived approval after an earlier rejection offline", async ({ onTestFinished }) => {
  const { dir, cli, file, state, baseSha, ledger, projectLedger, entry, review, reply, target, required } = await approvedArchive(onTestFinished);
  const first = { ...target, head: baseSha, review_id: "prior", checks: required.map(id => ({ id, result: "fail", ref: "verify:1" })) };
  const rejected = "REVIEW_EVIDENCE: " + JSON.stringify(first) + "\nREVIEW_VERDICT: fail";
  const previous = { ...entry, review_id: "prior", head: baseSha, verify_head: baseSha, verdict: "fail", raw_verdict: "fail",
    reply_sha256: createHash("sha256").update(rejected).digest("hex") };
  writeFileSync(projectLedger, JSON.stringify(previous) + "\n");
  writeFileSync(review, reply);
  writeFileSync(join(dir, "reviews/prior.md"), rejected);
  writeFileSync(file, JSON.stringify({ ...state, review_rounds: 2 }));
  appendEntry(projectLedger, LedgerEntrySchema.parse({ ...entry, attempt_no: 2, usage: { private: "secret" } }), 2, dir);
  expect(readFileSync(ledger, "utf8")).not.toContain("secret");
  expect(JSON.parse(cli(dir).stdout)).toMatchObject({ status: "PASS", matrix: { review: { approved: true } } });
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
