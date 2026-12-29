import type { Invoker } from "../src/adapters/index.js";
import { executeRunCleanup, planRunCleanup } from "../src/run-cleanup.js";
import { tidyMemory } from "../src/memory-tidy.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as messages from "../src/message-store.js";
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

function writeBadNotes(prompt: string) {
  const badFile = /per line to (.*\.jsonl) as work/.exec(prompt)![1]!;
  const verify = record(dir, "verify", "previous", { round: 0 }, { passed: true });
  const related = [verify.slice(0, 18) + (verify[18] === "0" ? "1" : "0").repeat(46)];
  const progress = { kind: "progress", completed: ["checked"], next: "report", cleanup: [], evidence: [] };
  const common = { scope: "test", status: "confirmed" };
  write(badFile, [progress,
    { ...common, kind: "decision", related: [], context: "test", options: ["keep"], decision: "keep", reason: "ok", tradeoffs: "none" },
    { ...common, kind: "error", related, expected: "ok", actual: "private detail", trigger: "test", impact: "none", cause: null, before: [], after: [], prevention: "check" },
    progress].map(line => JSON.stringify(line)).join("\n"));
  return badFile;
}

it("blocks both Solo resumes after rejected notes and an unconfirmed external effect", async () => {
  const opts = fixture();
  opts.project.agents["fe-member"]!.allowMcp = ["mcp__fixture__deliver"];
  const kept = path.join(env.repo, "kept");
  let effects = 0;
  const invoker: Invoker = async i => {
    effects++;
    write(kept, "local changes");
    writeBadNotes(i.userPrompt);
    return { ok: false, timedOut: false, text: "", exitCode: 1, error: "lost result" };
  };
  await runTeam({ ...opts, invoker });
  expect(effects).toBe(1);
  expect(messages.listAttempts(dir)).toMatchObject([{ effect_scope: "unconfirmed" }]);
  const state = loadRunState(dir);
  const rows = checkRecovery(dir, state);
  const attempt = rows.find(r => r.source === "input")!.attempt;
  const warning = `筆記未匯入 attempt=${attempt} line=3 field=related`;
  expect(state.notes).toContain(warning);
  expect(fs.readFileSync(path.join(dir, "log.jsonl"), "utf8")).toContain(warning);
  expect(rows.find(r => r.source === "workspace")).toMatchObject({ attempt, data: { notes: "rejected" } });
  expect(rows.filter(r => ["progress", "decision", "error"].includes(r.source))).toEqual([]);
  for (let n = 0; n < 2; n++) {
    const result = await runTeam({ project: opts.project, runDir: dir, resume: loadRunState(dir), log: opts.log, invoker });
    expect(result.failure?.error).toMatch(/reconcile/);
    expect(effects).toBe(1);
    expect(fs.readFileSync(kept, "utf8")).toBe("local changes");
  }
});

it.each([false, true])("keeps output and edits, resumes bad notes and verifies with saved session=%s", async saved => {
  env.editProjectYaml(t => t + "\nverify:\n  commands:\n    - { name: proof, run: 'test -f kept' }\n");
  const opts = fixture();
  const agent = opts.project.agents["fe-member"]!;
  agent.resume = true;
  agent.resumeAcrossMail = false;
  const stop = new AbortController();
  const kept = path.join(env.repo, "kept");
  let badFile = "";
  const interrupt = saved ? vi.spyOn(messages, "finishAttempt").mockImplementationOnce(() => {
    throw Error("interrupted before output_ready");
  }) : undefined;
  const start = runTeam({ ...opts, signal: stop.signal, invoker: async i => {
    write(kept, "local changes");
    badFile = writeBadNotes(i.userPrompt);
    if (saved) return { ok: true, sessionId: "saved", text: "first reply", timedOut: false, exitCode: 0 };
    stop.abort();
    return { ok: false, cancelled: true, text: "", timedOut: false, exitCode: null };
  } });
  try {
    if (saved) await expect(start).rejects.toThrow("interrupted before output_ready");
    else await start;
  } finally {
    interrupt?.mockRestore();
  }
  const resume = loadRunState(dir);
  const rows = checkRecovery(dir, resume);
  const input = rows.find(r => r.source === "input")!;
  const warning = `筆記未匯入 attempt=${input.attempt} line=3 field=related`;
  expect(resume.notes).toContain(warning);
  expect(rows.find(r => r.source === "output")?.attempt).toBe(input.attempt);
  expect(rows.find(r => r.source === "workspace")).toMatchObject({ attempt: input.attempt, data: { notes: "rejected" } });
  if (saved) expect(resume.sessions["fe-member"]).toBe("saved");
  let session: string | undefined;
  const result = await runTeam({ project: opts.project, runDir: dir, resume, log: () => {}, invoker: async i => {
    session = i.sessionId;
    write(/per line to (.*\.jsonl) as work/.exec(i.userPrompt)![1]!, "{private detail");
    write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\nto: fe-member\ntype: done\nsubject: done\noutcome: completed\n---\n\n${FULL_DONE}\n`);
    return { ok: true, exitCode: 0, timedOut: false, text: "retained reply" };
  } });
  expect(result.outcome).toBe("completed");
  expect(session).toBe(saved ? "saved" : undefined);
  expect(fs.readFileSync(badFile, "utf8")).toContain("private detail");
  expect(fs.readFileSync(kept, "utf8")).toBe("local changes");
  const state = loadRunState(dir);
  const final = checkRecovery(dir, state);
  expect(final.filter(r => ["progress", "decision", "error"].includes(r.source))).toEqual([]);
  expect(final.filter(r => r.source === "output").at(-1)?.data.reply).toBe("retained reply");
  expect(final.filter(r => r.source === "workspace")).toHaveLength(2);
  expect(state.verify?.at(-1)?.passed).toBe(true);
  const log = fs.readFileSync(path.join(dir, "log.jsonl"), "utf8");
  expect(log).toContain(warning);
  expect(log).toContain("line=1 field=JSON");
  expect(JSON.stringify(state.notes) + log).not.toContain("private detail");
  expect(log).toContain('"status":"rejected"');
  // The pipeline consumes the completed run via its independently supplied review ledger.
  const reply = "REVIEW_VERDICT: pass";
  const entry = { v: 2 as const, impl_run_id: "solo", review_id: "review", head: "a".repeat(40), base: "b".repeat(40), attempt_no: 1,
    at: "now", input_digest: "d", reply_sha256: sha256Of(reply), verdict: "pass" as const, verify_head: null,
    impl_runtime: "claude-code", reviewer_runtime: "codex", reviewer_model: null };
  write(path.join(dir, "reviews/review.md"), reply);
  checkedLedger(dir, state, { entries: [entry], corrupt: false });
  expect(readRecovery(dir).at(-1)?.source).toBe("review");
});
