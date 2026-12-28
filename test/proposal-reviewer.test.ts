import { reviewedTidy } from "../src/reviewed-tidy.js";
import { startRecovery, record } from "../src/recovery.js";
import { loadRunState } from "../src/run-store.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WakeInput, WakeResult } from "../src/adapters/index.js";
import { fingerprint } from "../src/memory-tidy.js";
import { osSandboxAvailable, proposalsDir, recordsDir, setOsSandboxForTest } from "../src/policy.js";
import { listProposals } from "../src/proposals.js";
import { reviewProposals } from "../src/proposals-review.js";
import { decisionLogId } from "../src/decision-log.js";
import { buildUserPrompt } from "../src/prompt.js";
import { soloProject } from "../src/solo.js";
import { bindRunProject, newRunState, saveRunState } from "../src/run-store.js";
import { git, initGitRepo, makeEnv, type TestEnv, write } from "./helpers.js";

let env: TestEnv;
const run = "20261217T010000000Z-ab12cd34abcd";
const id = "lessons/ab12cd34-cache";
const accept = { id, status: "accepted", reason: "confirmed in source", record: "Use the shared cache." };
const reply = (items: unknown[], overrides: Partial<WakeResult> = {}): WakeResult => ({
  ok: true, exitCode: 0, timedOut: false, text: JSON.stringify(items), invokedRuntime: "codex", ...overrides,
});
const project = () => env.project();
const dir = () => path.join(project().paths.runs, run);
const put = (key = id, evidence = "path: src/web/a.txt:1 @ " + git(env.repo, "rev-parse", "HEAD")) => {
  write(path.join(proposalsDir(project()), key + ".md"), `---
status: proposed
date: 2026-12-17
title: ${key}
proposed_by: lead
run: ${run}
evidence:
  - ${evidence}
---
Observed a cache miss.
`);
};
function history(...runtimes: string[]) {
  const wakes = runtimes.map((runtime, i) => ({ event: "wake", agent: "lead", ok: i === runtimes.length - 1, runtime }));
  saveRunState(dir(), newRunState({
    project: "demo", run_id: run, solo_agent: "lead", outcome: "partial",
    wakes: wakes.map(({ agent, ok }, round) => ({ agent, ok, round, at: "now", duration_ms: 1, handling: [] })),
    verify: [{ at: "now", passed: false, source: "verify-1", commands: [{ name: "test", exit: 1, ms: 1, timed_out: false, log: "test.log" }] }],
  }));
  write(path.join(dir(), "log.jsonl"), wakes.map((w) => JSON.stringify(w)).join("\n"));
}
beforeEach(() => {
  setOsSandboxForTest(true);
  env = makeEnv();
  initGitRepo(env.repo);
  env.editProjectYaml(() => `dir: ${env.repo}
team: {lead: lead}
agents: {lead: {}}
tidy: {runtime: claude-code, model: opus}
`);
  const team = path.join(env.config, "preferences.yaml");
  write(team, fs.readFileSync(team, "utf8").replace("  fe-member:\n    runtime: claude-code", "  fe-member:\n    runtime: codex"));
  history("claude-code");
  put();
});
afterEach(() => {
  setOsSandboxForTest(undefined);
  env.cleanup();
});

it("uses the global reviewer without tidy or write grants and preserves pending and rejected reasons", async () => {
  const p = project();
  const bad = "lessons/ab12cd34-bad";
  const uncertain = "lessons/ab12cd34-uncertain";
  put(bad, "commit: deadbeef");
  put(uncertain, "output: failed");
  const invoker = vi.fn(async (input: WakeInput) => {
    expect(input.agent).toMatchObject({ name: "fe-member", runtime: "codex", resume: false });
    expect(input.agent.model).toBeUndefined();
    expect(input.classifyOnly).toBe(true);
    expect(input.policy).toEqual({ allowDirs: [], allowFiles: [], readDirs: [], deny: [] });
    expect(input.userPrompt).toContain("verify-1");
    return reply([accept, { id: bad, status: "rejected", reason: "wrong commit" }, { id: uncertain, status: "pending", reason: "needs reproduction" }], { outputTokens: 20 });
  });
  const r = await reviewProposals({ project: p, reviewer: "fe-member", invoker });
  expect(r).toMatchObject({ status: "reviewed", accepted: 1, rejected: 1 });
  const next = bindRunProject(soloProject(project(), "lead"), path.join(p.paths.runs, "next"), "run");
  expect(buildUserPrompt(next, next.agents.lead!, [])).toContain(accept.record);
  expect(listProposals(p).map((x) => x.status)).toEqual(["rejected", "accepted", "proposed"]);
  const report = fs.readFileSync(r.report!, "utf8");
  for (const bit of ["needs reproduction", "wrong commit", run, "claude-code", "codex", "accepted_as", "outputTokens"]) expect(report).toContain(bit);
  const again = await reviewProposals({ project: p, reviewer: "fe-member", invoker: async () => reply([{ id: uncertain, status: "rejected", reason: "cannot reproduce" }]) });
  expect(again.accepted).toBe(0);
  expect((await reviewProposals({ project: p, reviewer: "fe-member", invoker })).status).toBe("nothing");
  expect(invoker).toHaveBeenCalledTimes(1);
});

it("uses project reviewer overrides for the reverse runtime pair", async () => {
  history("codex");
  env.editProjectYaml((s) => s + "reviewers:\n  fe-member: {runtime: claude-code, model: sonnet}\n");
  const r = await reviewProposals({ project: project(), reviewer: "fe-member", invoker: async (i) => {
    expect(i.agent.model).toBe("sonnet");
    return reply([accept], { invokedRuntime: "claude-code", invokedModel: "sonnet" });
  } });
  expect(r).toMatchObject({ accepted: 1, problems: [] });
});

it.each(["same", "mixed", "unknown", "self", "missing log", "no sandbox", "missing agent"])("does not wake on %s", async (why) => {
  if (why === "same") history("codex");
  if (why === "mixed") history("codex", "claude-code");
  if (why === "unknown") history("");
  if (why === "self") history("codex");
  if (why === "missing log") write(path.join(dir(), "log.jsonl"), "");
  if (why === "no sandbox") setOsSandboxForTest(false);
  const invoker = vi.fn(async () => reply([accept]));
  const reviewer = why === "self" ? "lead" : why === "missing agent" ? "unknown" : "fe-member";
  const r = await reviewProposals({ project: project(), reviewer, invoker });
  expect(r.status).toBe("failed");
  expect(invoker).not.toHaveBeenCalled();
  expect(listProposals(project())[0]?.status).toBe("proposed");
});

it.each(["mismatch", "unknown", "timeout", "cancelled", "tamper", "bad evidence", "no reason", "missing", "budget", "duplicate"])("rolls back %s", async (why) => {
  const p = project();
  if (why === "bad evidence") put(id, "commit: deadbeef");
  if (why === "duplicate") write(path.join(recordsDir(p), "lessons/other.md"), `---\nstatus: active\ndate: 2026-12-16\ntitle: ${id}\n---\nold\n`);
  const before = [fingerprint(proposalsDir(p)), fingerprint(recordsDir(p))];
  const r = await reviewProposals({ project: p, reviewer: "fe-member", invoker: async () => {
    if (why === "tamper") write(path.join(recordsDir(p), "lessons/illegal.md"), "unauthorized");
    if (why === "mismatch") return reply([accept], { invokedRuntime: "claude-code" });
    if (why === "unknown") return reply([accept], { invokedRuntime: undefined });
    if (why === "timeout") return reply([], { ok: false, timedOut: true });
    if (why === "cancelled") return reply([accept], { cancelled: true });
    if (why === "no reason") return reply([{ ...accept, reason: " " }]);
    if (why === "missing") return reply([]);
    if (why === "budget") return reply([{ ...accept, record: "z".repeat(13000) }]);
    return reply([accept]);
  } });
  expect(r.status).toBe("failed");
  expect([fingerprint(proposalsDir(p)), fingerprint(recordsDir(p))]).toEqual(before);
});

it("keeps a decision already promoted from the same run and rolls back a partial batch", async () => {
  const p = project();
  const key = "decisions/ab12cd34-choice";
  put(key);
  write(path.join(recordsDir(p), "decisions", decisionLogId(run) + ".md"), `---\nstatus: active\ndate: 2026-12-17\ntitle: Original\nrun: ${run}\n---\nprevious\n`);
  const before = fingerprint(recordsDir(p));
  const r = await reviewProposals({ project: p, reviewer: "fe-member", invoker: async () =>
    reply([accept, { ...accept, id: key, record: "## Context\na\n## Decision\nb\n## Alternatives\nc\n## Consequences\nd" }]) });
  expect(r.problems.join(" ")).toContain("automatic decision promotion");
  expect(fingerprint(recordsDir(p))).toEqual(before);
  expect(listProposals(p).every((x) => x.status === "proposed")).toBe(true);
});

it("undoes an earlier acceptance when the second ID is missing, then retries once", async () => {
  const p = project();
  const second = "lessons/ab12cd34-second";
  put(second);
  const r = await reviewProposals({ project: p, reviewer: "fe-member", invoker: async () => reply([accept, accept]) });
  expect(r.problems.join(" ")).toContain("Missing finding");
  expect(fingerprint(recordsDir(p))).toEqual({});
  const retry = await reviewProposals({ project: p, reviewer: "fe-member", invoker: async () =>
    reply([accept, { id: second, status: "rejected", reason: "duplicate" }]) });
  expect(retry).toMatchObject({ accepted: 1, rejected: 1 });
  expect(Object.keys(fingerprint(recordsDir(p)))).toEqual([id + ".md"]);
});

it("refuses a symlinked records destination before invoking the reviewer", async () => {
  const p = project();
  fs.mkdirSync(recordsDir(p), { recursive: true });
  fs.symlinkSync(env.repo, path.join(recordsDir(p), "lessons"));
  const invoker = vi.fn(async () => reply([accept]));
  const result = await reviewProposals({ project: p, reviewer: "fe-member", invoker });
  expect(result.problems.join(" ")).toContain("symlink");
  expect(invoker).not.toHaveBeenCalled();
});

it.skipIf(!osSandboxAvailable())("runs the reverse pair through the CLI and Claude adapter with a global-only reviewer", () => {
  history("codex");
  const bin = path.join(env.root, "bin");
  const script = path.join(env.root, "calls.json");
  write(script, JSON.stringify({ calls: [{ agent: "qa-member", result: JSON.stringify([accept]) }] }));
  write(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${path.resolve("test/fixtures/runtime/fake-claude.mjs")}" "$@"\n`);
  fs.chmodSync(path.join(bin, "claude"), 0o755);
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--home", env.home, "proposals", "review", "-p", "demo", "--reviewer", "qa-member"], {
    encoding: "utf8", env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_SCRIPT: script },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("1 accepted");
  expect(listProposals(project())[0]?.acceptedAs).toBe(id);
});

it.each(["confirmed", "environment", "unresolved", "false-positive", "superseded"])("requires eligible #234 evidence and existing Git proof for #284 (%s)", async (status) => {
  const state = loadRunState(dir());
  write(path.join(dir(), "task.md"), "fix cache");
  state.recovery = startRecovery(dir(), "policy");
  record(dir(), "input", "1", { round: 0 }, { agent: "lead", runtime: "claude-code" });
  const ref = record(dir(), "correction", "1", { round: 0 }, { status, cause: "cache invalidation", after: ["test passed"] });
  saveRunState(dir(), state);
  fs.appendFileSync(path.join(proposalsDir(project()), id + ".md"), "Recovery-ID: " + ref + "\n");
  const invoker = vi.fn(async (input: WakeInput) => {
    expect(input.userPrompt).toContain(ref);
    expect(input.userPrompt).not.toContain("fix cache");
    return reply([accept]);
  });
  const r = await reviewProposals({ project: project(), reviewer: "fe-member", invoker });
  expect(invoker, r.problems.join(", ")).toHaveBeenCalledTimes(1);
  expect(r.accepted).toBe(status === "confirmed" ? 1 : 0);
  expect(listProposals(project())[0]?.status).toBe(status === "confirmed" ? "accepted" : "proposed");
});

it("binds Skill creation to the independently accepted record, even after the proposal is archived", async () => {
  const p = project();
  const record = "## Skill\ncache\n## Trigger\nCache miss\n## Steps\nRebuild cache\n## Verification\nSecond read hits";
  const result = await reviewProposals({ project: p, reviewer: "fe-member", invoker: async () => reply([{ ...accept, record }]) });
  expect(result.status).toBe("reviewed");
  const opts = { reuse: id };
  const rows = reviewedTidy(p, opts);
  expect(rows).toMatchObject([{ action: "add", target: { skill: "cache" } }]);
  if (!Array.isArray(rows) || !rows[0] || !("approval" in rows[0])) throw new Error("No approval");
  const file = path.join(proposalsDir(p), id + ".md");
  const archived = path.join(proposalsDir(p), ".archive", "20261217T120000Z", id + ".md");
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.renameSync(file, archived);
  reviewedTidy(p, { ...opts, approve: rows[0].approval });
  expect(fs.readFileSync(path.join(p.paths.skillsDir, "cache", "SKILL.md"), "utf8")).toContain("Second read hits");
  expect(reviewedTidy(p, opts)).toMatchObject([{ action: "skip" }]);
  fs.appendFileSync(path.join(recordsDir(p), id + ".md"), "changed");
  expect(reviewedTidy(p, opts)).toMatchObject([{ action: "pending" }]);
});

it.each(["Context", "Decision", "Alternatives", "Consequences", "all", "none"])("checks Decision section bodies (empty: %s)", async (empty) => {
  const p = project();
  const key = "decisions/ab12cd34-choice";
  put(key);
  const before = [fingerprint(proposalsDir(p)), fingerprint(recordsDir(p))];
  const body = ["Context", "Decision", "Alternatives", "Consequences"]
    .map((name) => `## ${name}\n${empty === "all" || empty === name ? "  " : "Details"}`).join("\n");
  const r = await reviewProposals({ project: p, reviewer: "fe-member", invoker: async () =>
    reply([accept, { ...accept, id: key, record: body }]) });
  if (empty === "none") {
    expect(r).toMatchObject({ status: "reviewed", accepted: 2 });
  } else {
    expect(r.status).toBe("failed");
    expect(r.problems.join(" ")).toContain("incomplete record");
    expect([fingerprint(proposalsDir(p)), fingerprint(recordsDir(p))]).toEqual(before);
  }
});
