import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { advanceJournal, readJournal, type Receipt } from "../src/solo-evidence-journal.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const report = "中文\r\n",
  tree = "a".repeat(40),
  parent = "b".repeat(40);
const key = { epoch: 1, nonce: "n", stageDigest: hash("stage"), mailDigest: hash("mail") };
const intent = { phase: "intent", report, verify: null, inputsDigest: hash("inputs"), tree } as const;
const steps = [
  intent,
  { phase: "accepted" },
  { phase: "results", reportDigest: hash(report) },
  { phase: "finalizing", parent, tree, branch: "refs/heads/main", marker: "unique" },
  { phase: "finalized", sha: parent, tree },
  { phase: "manifest", snapshotId: hash("snapshot"), manifestDigest: hash("manifest") },
  { phase: "pointer", snapshotId: hash("snapshot") },
] as const satisfies readonly Receipt[];
const root = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "journal-")));
let dir: string;
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});
const put = (receipt: Receipt) => advanceJournal(dir, 1, key, receipt);
it("reopens and replays every seam exactly once", () => {
  dir = root();
  for (const [i, step] of steps.entries()) {
    put(step);
    put(step);
    expect(readJournal(dir, 1, key)?.receipts).toEqual(steps.slice(0, i + 1));
  }
  expect(() => put({ ...intent, verify: { index: 0, record: "{}" } })).toThrow();
  expect(() => put({ ...intent, report: "changed" })).toThrow();
});
it("rejects skips, stale keys and mismatched receipts", () => {
  dir = root();
  put(intent);
  for (const change of [{ nonce: "x" }, { stageDigest: hash("x") }, { mailDigest: hash("x") }, { epoch: 2 }]) {
    expect(() => advanceJournal(dir, 1, { ...key, ...change }, steps[1])).toThrow();
  }
  expect(() => put(steps[2])).toThrow();
  put(steps[1]);
  expect(() => put({ phase: "results", reportDigest: hash("wrong") })).toThrow();
  for (const step of steps.slice(2, 6)) put(step);
  expect(() => put({ phase: "pointer", snapshotId: hash("wrong") })).toThrow();
  expect(readJournal(dir, 1, key)?.receipts).toEqual(steps.slice(0, 6));
});
it("keeps frozen bytes across interrupted publication", () => {
  dir = root();
  put(intent);
  vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
    throw Error("interrupt");
  });
  expect(() => put(steps[1])).toThrow("interrupt");
  expect(readJournal(dir, 1, key)?.receipts).toEqual([intent]);
  put(steps[1]);
});
it("refuses damaged bytes and symlinks without replacing them", () => {
  dir = root();
  put(intent);
  const file = path.join(dir, "evidence-journal-1.json");
  const bad = fs.readFileSync(file, "utf8").replace("中文", "XX");
  fs.writeFileSync(file, bad);
  expect(() => put(steps[1])).toThrow();
  expect(fs.readFileSync(file, "utf8")).toBe(bad);
  fs.renameSync(file, file + ".saved");
  fs.symlinkSync(file + ".saved", file);
  expect(() => put(intent)).toThrow();
  expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
});
it("freezes configured verify input and rejects tree drift or an aliased journal", () => {
  dir = root();
  const frozen = { ...intent, verify: { index: 3, record: "exact\n" } };
  put(frozen);
  expect(readJournal(dir, 1, key)?.receipts).toEqual([frozen]);
  put(steps[1]);
  put(steps[2]);
  expect(() => put({ ...steps[3], tree: parent })).toThrow();
  put(steps[3]);
  expect(() => put({ ...steps[4], tree: parent })).toThrow();
  const file = path.join(dir, "evidence-journal-1.json");
  fs.linkSync(file, file + ".alias");
  expect(() => put(steps[4])).toThrow();
});
