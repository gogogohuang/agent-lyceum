import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sha256Of } from "../src/context-manifest.js";
import { readRecovery, record, saveVerification, startRecovery } from "../src/recovery.js";
import { importNotes, saveWorkspace, transfer } from "../src/recovery-wake.js";
import { newRunState } from "../src/run-store.js";
import { makeEnv, type TestEnv, write } from "./helpers.js";

let env: TestEnv;
let dir: string;
const loc = { attempt: "batch", round: 2 };
beforeEach(() => {
  env = makeEnv();
  dir = path.join(env.project().paths.runs, "solo");
  write(path.join(dir, "task.md"), "test");
  const state = newRunState({ run_id: "solo", recovery: startRecovery(dir, sha256Of("policy")) });
  const log = "verify/test.log";
  write(path.join(dir, log), "ok");
  saveVerification(dir, state, { source: "s", at: "now", passed: true, commands: [{ log, name: "test", exit: 0, ms: 1, timed_out: false }] });
});
afterEach(() => env.cleanup());

function batch(id: string) {
  const progress = { kind: "progress", completed: ["checked"], next: "report", cleanup: [], evidence: [] };
  const common = { scope: "test", status: "confirmed", related: [] };
  return [progress, { ...common, kind: "decision", context: "test", options: ["keep"], decision: "keep", reason: "ok", tradeoffs: "none" },
    { ...common, kind: "error", related: [id], expected: "ok", actual: "private detail", trigger: "test", impact: "none", cause: null, before: [], after: [], prevention: "check" }, progress];
}

function writeBatch(lines: unknown[]) {
  write(path.join(env.root, `recovery-${sha256Of(loc.attempt)}.jsonl`), lines.map(line => JSON.stringify(line)).join("\n"));
}

function replay(lines: unknown[]) {
  writeBatch(lines);
  return importNotes(dir, env.root, env.repo, loc);
}

it("rejects line three matching only the first 18 digits of a verify ID without importing a prefix", () => {
  const before = readRecovery(dir);
  const verify = before.find(row => row.source === "verify")!.id;
  const wrong = verify.slice(0, 18) + (verify[18] === "0" ? "1" : "0").repeat(46);
  expect(() => replay(batch(wrong))).toThrow(/related|Unknown recovery reference/i);
  expect(readRecovery(dir)).toEqual(before);
});

function verifyId() {
  return readRecovery(dir).find(row => row.source === "verify")!.id;
}

it("imports corrected notes exactly once and rejects changed content under the same id", () => {
  const lines = batch(verifyId());
  expect(() => replay(batch("0".repeat(64)))).toThrow();
  const before = readRecovery(dir);
  expect(replay(lines)).toBe("recorded");
  expect(replay(lines)).toBe("recorded");
  const rows = readRecovery(dir);
  expect(rows.slice(before.length).map(r => r.source)).toEqual(["progress", "decision", "error", "progress"]);
  expect(() => replay([...lines.slice(0, 3), { ...lines[3], next: "changed" }])).toThrow();
  expect(readRecovery(dir)).toEqual(rows);
});

it("allows the third note to reference the first note", () => {
  const id = sha256Of(JSON.stringify(["solo", "progress", "batch/0"]));
  expect(replay(batch(id))).toBe("recorded");
  expect(readRecovery(dir).at(-4)?.id).toBe(id);
  expect(readRecovery(dir).at(-2)?.data.related).toEqual([id]);
});

it.each([
  ["the fourth note", "progress", 3],
  ["itself", "error", 2],
] as const)("rejects the third note referencing %s without importing any notes", (_, kind, index) => {
  const before = readRecovery(dir);
  const id = sha256Of(JSON.stringify(["solo", kind, `batch/${index}`]));
  expect(() => replay(batch(id))).toThrow(/line 3: related/);
  expect(readRecovery(dir)).toEqual(before);
});

it("keeps the fourth note out of scope on replay even when already recorded", () => {
  const lines = batch(verifyId());
  expect(replay(lines)).toBe("recorded");
  const before = readRecovery(dir);
  expect(() => replay(batch(before.at(-1)!.id))).toThrow(/line 3: related/);
  expect(readRecovery(dir)).toEqual(before);
});

it.each(["JSON", "evidence", "size"])("rejects %s errors without importing earlier notes", problem => {
  const before = readRecovery(dir);
  const lines = batch(verifyId()).map(line => JSON.stringify(line));
  lines[3] = problem === "JSON" ? "{" : problem === "size" ? lines[3] + " ".repeat(32768)
    : JSON.stringify({ ...JSON.parse(lines[3]!), evidence: ["missing"] });
  write(path.join(env.root, `recovery-${sha256Of(loc.attempt)}.jsonl`), lines.join("\n"));
  expect(() => importNotes(dir, env.root, env.repo, loc)).toThrow();
  expect(readRecovery(dir)).toEqual(before);
});

it("accepts exactly 32 KiB", () => {
  const line = JSON.stringify(batch(verifyId())[0]);
  write(path.join(env.root, `recovery-${sha256Of(loc.attempt)}.jsonl`), line.padEnd(32768));
  expect(importNotes(dir, env.root, env.repo, loc)).toBe("recorded");
});

it("publishes nothing on a late ID conflict", () => {
  record(dir, "progress", "batch/3", loc, { next: "different" });
  const before = readRecovery(dir);
  const files = fs.readdirSync(path.join(dir, "recovery"));
  expect(() => replay(batch(verifyId()))).toThrow(/line 4: id/);
  expect(readRecovery(dir)).toEqual(before);
  expect(fs.readdirSync(path.join(dir, "recovery"))).toEqual(files);
});

function handover(warn: (message: string) => void) {
  return transfer(dir, env.root, env.repo, { attempt: "next", round: 3 }, loc.attempt,
    newRunState({ run_id: "solo" }), {}, "tree", warn);
}

it("recovers an interruption between blob writes by publishing the entire batch once on transfer", () => {
  record(dir, "input", loc.attempt, loc, { cwd: env.repo });
  const before = readRecovery(dir);
  writeBatch(batch(verifyId()));
  const original = fs.writeFileSync;
  let blobs = 0;
  const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
    if (/\/[a-f0-9]{64}$/.test(String(file)) && ++blobs === 3) throw Error("interrupted");
    original(file, data, options);
  });
  try {
    expect(() => saveWorkspace(dir, env.root, env.repo, loc, { tree: "tree" }, vi.fn())).toThrow("interrupted");
  } finally {
    fault.mockRestore();
  }
  expect(readRecovery(dir)).toEqual(before);
  const warn = vi.fn();
  expect(handover(warn).status).toBe("provided");
  expect(handover(warn).status).toBe("provided");
  expect(warn).not.toHaveBeenCalled();
  expect(readRecovery(dir).slice(before.length).map(r => r.source)).toEqual(["workspace", "progress", "decision", "error", "progress"]);
});

it("saves the interrupted workspace before reporting rejected notes and retries a corrected file", () => {
  record(dir, "input", loc.attempt, loc, { cwd: env.repo });
  const file = path.join(env.root, `recovery-${sha256Of(loc.attempt)}.jsonl`);
  write(file, "\n" + batch("0".repeat(64)).map(line => JSON.stringify(line)).join("\n"));
  const warnings: string[] = [];
  const warn = (message: string) => {
    expect(readRecovery(dir).at(-1)).toMatchObject({ source: "workspace", attempt: "batch", data: { tree: "tree", notes: "rejected" } });
    warnings.push(message);
  };
  for (let n = 0; n < 2; n++) {
    const result = handover(warn);
    expect(result.status).toBe("rejected");
    expect(result.prompt).not.toContain("private detail");
  }
  expect(warnings).toEqual(Array(2).fill("筆記未匯入 attempt=batch line=4 field=related"));
  write(file, batch(verifyId()).map(line => JSON.stringify(line)).join("\n"));
  expect(handover(warn).status).toBe("provided");
  expect(readRecovery(dir).filter(r => r.source === "progress")).toHaveLength(2);
});

it("does not treat a conflicting workspace as a note warning", () => {
  record(dir, "workspace", loc.attempt, loc, { tree: "old" });
  writeBatch(batch(verifyId()));
  const warn = vi.fn();
  expect(() => saveWorkspace(dir, env.root, env.repo, loc, { tree: "new" }, warn)).toThrow(/Conflicting recovery event: workspace/);
  expect(warn).not.toHaveBeenCalled();
  expect(readRecovery(dir).at(-1)?.data.tree).toBe("old");
});

it("never reports a legacy partial prefix as provided on repeated transfer", () => {
  record(dir, "input", loc.attempt, loc, { cwd: env.repo });
  const lines = batch(verifyId());
  replay(lines.slice(0, 2));
  writeBatch(batch("0".repeat(64)));
  const warn = vi.fn();
  const retries = [handover(warn), handover(warn)];
  expect(retries.map(r => r.status)).toEqual(["rejected", "rejected"]);
  for (const result of retries) expect(result.prompt).not.toContain('"decision":"keep"');
  writeBatch(lines);
  expect(handover(warn).status).toBe("provided");
  expect(readRecovery(dir).filter(r => r.attempt === loc.attempt).map(r => r.source))
    .toEqual(["input", "progress", "decision", "workspace", "error", "progress"]);
});
