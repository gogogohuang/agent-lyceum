import { executeRunCleanup, planRunCleanup } from "../src/run-cleanup.js";
import { tidyMemory } from "../src/memory-tidy.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { archiveRecovery, checkRecovery, readRecovery, record, saveVerification, startRecovery } from "../src/recovery.js";
import { checkedLedger, saveReview } from "../src/recovery-review.js";
import { sha256Of } from "../src/context-manifest.js";
import { importNotes, policyDigest } from "../src/recovery-wake.js";
import { loadRunState, newRunState } from "../src/run-store.js";
import { outboxDir } from "../src/policy.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeEnv, type TestEnv, write } from "./helpers.js";

let env: TestEnv;
let dir: string;
beforeEach(() => {
  env = makeEnv();
  dir = path.join(env.project().paths.runs, "solo");
});
afterEach(() => env.cleanup());

function fixture() {
  const task = prepareTask({ text: "diagnose and remove the reproduction", cwd: env.root, runDir: dir });
  const project = env.project();
  project.pipeline.enabled = true;
  return { project, task, runDir: dir, soloAgent: "fe-member", log: () => {} };
}

it("hands a same-wake checkpoint and cleanup to the fallback without the original session", async () => {
  const opts = fixture();
  opts.project.agents["fe-member"]!.fallback = [{ runtime: "codex", model: "gpt-5" }];
  const prompts: string[] = [];
  const result = await runTeam({ ...opts, invoker: async (i) => {
    prompts.push(i.userPrompt);
    if (prompts.length === 1) {
      const file = /per line to (.*\.jsonl) as work/.exec(i.userPrompt)![1]!;
      write(path.join(env.repo, "repro"), "ok");
      write(file, JSON.stringify({ kind: "progress", completed: ["reproduced"], next: "check stderr", cleanup: ["delete repro"], evidence: ["repro"] }));
      return { ok: false, exitCode: 1, timedOut: false, text: "private failure", kind: "quota", error: "quota" };
    }
    fs.unlinkSync(path.join(env.repo, "repro"));
    write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\nto: fe-member\ntype: done\nsubject: done\noutcome: completed\n---\n\n${FULL_DONE}\n`);
    return { ok: true, exitCode: 0, timedOut: false, text: "" };
  } });
  expect(result.outcome).toBe("completed");
  expect(prompts).toHaveLength(2);
  for (const s of ["reproduced", "check stderr", "delete repro", "diagnose and remove"]) expect(prompts[1]).toContain(s);
  const rows = checkRecovery(dir, loadRunState(dir));
  expect(rows.filter((r) => r.source === "input").map((r) => r.data.runtime)).toEqual(["claude-code", "codex"]);
  expect(JSON.stringify(rows)).not.toContain("private failure");
  expect(fs.readFileSync(path.join(dir, "log.jsonl"), "utf8")).not.toContain("check stderr");
});

function snapshot() {
  const { project } = fixture();
  const policy = policyDigest(project, "fe-member");
  const state = newRunState({ run_id: "solo", recovery: startRecovery(dir, policy) });
  return { project, policy, state };
}

it("replays a progress note with the computed id without storing it twice", () => {
  snapshot();
  const loc = { attempt: "retry", round: 2 };
  const file = path.join(env.root, `recovery-${sha256Of(loc.attempt)}.jsonl`);
  const id = sha256Of(JSON.stringify(["solo", "progress", "retry/0"]));
  const note = { kind: "progress", completed: ["checked"], next: "report", cleanup: [], evidence: ["proof"] };
  write(path.join(env.repo, "proof"), "passed");
  const replay = () => importNotes(dir, env.root, env.repo, loc);
  write(file, JSON.stringify({ id, ...note }));
  expect(replay()).toBe("recorded");
  write(file, JSON.stringify(note));
  expect(replay()).toBe("recorded");
  const rows = readRecovery(dir).filter((row) => row.source === "progress");
  expect(rows).toHaveLength(1);
  expect(rows[0]?.id).toBe(id);
  expect(rows[0]?.data).not.toHaveProperty("id");

  write(file, JSON.stringify({ ...note, id: "0".repeat(64) }));
  expect(replay).toThrow(/Invalid recovery entry at line 1: id/);
  write(file, "\n" + JSON.stringify({ ...note, id, extra: "secret" }));
  expect(replay).toThrow(/^Invalid recovery entry at line 2: unexpected field$/);
  write(file, JSON.stringify({ ...note, id, evidence: ["missing"] }));
  expect(replay).toThrow(/Missing or oversized progress evidence/);
});

it("pins policy and immutable inputs, rejects corruption, and archives metadata alone", () => {
  const { project, state } = snapshot();
  const first = record(dir, "decision", "1", { round: 1 }, { reason: "old rules", status: "confirmed", text: "token=private" });
  expect(record(dir, "decision", "1", { round: 1 }, { reason: "old rules", status: "confirmed", text: "token=private" })).toBe(first);
  const rows = checkRecovery(dir, state);
  expect(rows).toHaveLength(2);
  expect(rows[1]?.data).toMatchObject({ reason: "old rules", text: "[redacted]" });
  project.pipeline.enabled = false;
  expect(() => checkRecovery(dir, state, policyDigest(project, "fe-member"))).toThrow(/policy conflict/);
  archiveRecovery(dir, project.paths.root, state);
  archiveRecovery(dir, project.paths.root, state);
  const kept = fs.readFileSync(path.join(project.paths.root, "recovery-evidence/solo.json"), "utf8");
  expect(kept).toContain("expired");
  expect(kept).toContain(first);
  expect(kept).not.toContain("old rules");
  const blob = path.join(dir, "recovery", rows[1]!.sha256);
  expect(fs.readFileSync(blob, "utf8")).not.toContain("old rules");
  fs.writeFileSync(blob, "broken");
  expect(() => checkRecovery(dir, state)).toThrow(/Corrupt/);
});

it("links failure and recheck, verifies the recorded ledger and reply before resuming", () => {
  const { state } = snapshot();
  for (const passed of [false, true]) {
    const log = "verify/" + passed + ".log";
    write(path.join(dir, log), String(passed));
    saveVerification(dir, state, { source: "s", at: "now", passed, commands: [{ log, name: "test", exit: passed ? 0 : 1, ms: 1, timed_out: false }] });
  }
  const [fail, pass] = readRecovery(dir).filter((r) => r.source === "verify");
  expect(pass!.data.related).toContain(fail!.id);
  const reply = "FINDING: blocking in-scope | add test\nREVIEW_VERDICT: changes_requested";
  const entry = { v: 2 as const, impl_run_id: "solo", review_id: "id", head: "a".repeat(40), base: "b".repeat(40), attempt_no: 1,
    at: "now", input_digest: "d", reply_sha256: sha256Of(reply), verdict: "changes_requested" as const, verify_head: null,
    impl_runtime: "claude-code", reviewer_runtime: "codex", reviewer_model: null };
  write(path.join(dir, "reviews/id.md"), reply);
  saveReview(dir, entry, reply);
  const ledger = { entries: [entry], corrupt: false };
  checkedLedger(dir, state, ledger);
  expect(readRecovery(dir).filter((r) => r.source === "finding")).toHaveLength(1);
  expect(() => checkedLedger(dir, state, { entries: [], corrupt: false })).toThrow(/ledger/);
  write(path.join(dir, "reviews/id.md"), "edited");
  expect(() => checkedLedger(dir, state, ledger)).toThrow(/digest/);
});

it("resumes with fresh instructions, keeps the old input, and expires only run details on clear", async () => {
  const opts = fixture();
  const file = opts.project.agents["fe-member"]!.agentMd;
  write(file, "First instructions");
  const stop = new AbortController();
  await runTeam({ ...opts, signal: stop.signal, invoker: async (i) => {
    write(/per line to (.*\.jsonl) as work/.exec(i.userPrompt)![1]!, JSON.stringify({
      kind: "progress", completed: ["step one"], next: "step two", cleanup: [], evidence: [],
    }));
    stop.abort();
    return { ok: false, cancelled: true, text: "", timedOut: false, exitCode: null };
  } });
  const resume = loadRunState(dir);
  resume.sessions = {};
  write(file, "Second instructions");
  const project = opts.project;
  const agent = project.agents["fe-member"]!;
  const before = agent.allowWeb;
  agent.allowWeb = "fetch";
  await expect(runTeam({ project, runDir: dir, resume, invoker: async () => { throw new Error("unexpected"); } })).rejects.toThrow(/policy conflict/);
  agent.allowWeb = before;
  let prompt = "";
  const done = await runTeam({ project, runDir: dir, resume, log: () => {}, invoker: async (i) => {
    prompt = i.systemPrompt + i.userPrompt;
    write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\nto: fe-member\ntype: done\nsubject: done\noutcome: completed\n---\n\n${FULL_DONE}\n`);
    return { ok: true, exitCode: 0, timedOut: false, text: "" };
  } });
  expect(done.outcome).toBe("completed");
  expect(prompt).toContain("step two");
  expect(prompt).toContain("Instructions changed");
  expect(prompt).toContain("Second instructions");
  const rows = checkRecovery(dir, loadRunState(dir));
  expect(JSON.stringify(rows.find((e) => e.source === "input")!.data)).toContain("First instructions");
  const report = executeRunCleanup(planRunCleanup(project, "solo"));
  expect(report.failed).toEqual([]);
  expect(fs.existsSync(dir)).toBe(false);
  const archive = path.join(project.paths.root, "recovery-evidence/solo.json");
  const archived = fs.readFileSync(archive, "utf8");
  expect(archived).toContain("expired");
  expect(archived).not.toContain("instructions");
  await tidyMemory({ project, layer: "project", say: () => {}, invoker: async () => ({ ok: true, exitCode: 0, timedOut: false, text: "" }) });
  expect(fs.readFileSync(archive, "utf8")).toBe(archived);
});
