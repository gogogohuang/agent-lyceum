import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadRunState } from "../src/run-store.js";
import { historicalRun } from "./fixtures/solo-evidence/history.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "solo-legacy-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const workflow = { name: "fix", accepted: [{ stage: "reproduction", source: "wake-1", evidence: "red" }] };

function load(version: number | undefined, marked: boolean) {
  writeFileSync(join(root, "state.json"), JSON.stringify({
    run_id: "old", schema_version: version, workflow: marked ? workflow : undefined,
  }));
  return loadRunState(root);
}

it.each([undefined, 1, 2, 3, 4, 5])("reads schema %s with its original mail layout and workflow", version => {
  const state = load(version, version === 5);
  expect(state.schema_version).toBe(version ?? 1);
  expect(state.mail_layout).toBe((version ?? 1) < 2 ? "legacy" : "run");
  expect(state.workflow).toEqual(version === 5 ? workflow : undefined);
});

it.each([undefined, 1, 2, 3, 4, 5])("rejects inverted workflow marker for schema %s", version => {
  expect(() => load(version, version !== 5)).toThrow(/workflow marker/i);
});

it("refuses future state before interpreting workflow", () => {
  expect(() => load(999, false)).toThrow(/schema_version 999.*newer/);
});

const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");

it("keeps legacy completion and review distinct from archived proof", () => {
  const { dir, expected } = historicalRun(root, "legacy");
  expect(loadRunState(dir)).toMatchObject({ outcome: "completed", review: "pass" });
  expect(read(dir, "reviews/r1.md")).toContain("pass");
  expect(read(dir, "result.md")).toBe(read(dir, "done-1.md"));
  expect(existsSync(join(dir, "evidence"))).toBe(false);
  expect(expected).toEqual({ status: "BLOCKED", reason: "missing manifest" });
});

it.each(["task.md", "result.md", "reviews/r1.md"] as const)("isolates missing %s", missing => {
  const { dir, expected } = historicalRun(root, missing);
  expect(loadRunState(dir).review).toBe("pass");
  for (const file of ["task.md", "result.md", "reviews/r1.md", "done-1.md"]) {
    expect(existsSync(join(dir, file))).toBe(file !== missing);
  }
  expect(expected).toEqual({ status: "BLOCKED", reason: "missing " + missing });
});

it("detects replacement of the reviewed bytes despite a stored pass", () => {
  const { dir, expected } = historicalRun(root, "tampered");
  expect(loadRunState(dir).review).toBe("pass");
  const digest = (file: string) => createHash("sha256").update(read(dir, file)).digest("hex");
  const review = read(dir, "reviews/r1.md");
  expect(review).toContain(digest("done-1.md"));
  expect(review).not.toContain(digest("result.md"));
  expect(expected).toEqual({ status: "BLOCKED", reason: "report digest mismatch" });
});

it("has a usable Git bundle but no target repository readback", () => {
  const { dir, expected } = historicalRun(root, "bundle");
  expect(loadRunState(dir).outcome).toBe("completed");
  expect(read(dir, "task.md")).toContain("refs/heads/release");
  const bundle = join(dir, "history.bundle");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "--bare", "--object-format=sha1", "-q", "check.git");
  git("-C", "check.git", "bundle", "verify", bundle);
  const tip = read(dir, "task.md").split(" ").at(-1)!;
  expect(tip).toMatch(/^[a-f0-9]{40}$/);
  expect(git("-C", "check.git", "bundle", "unbundle", bundle)).toBe(tip + " refs/heads/release\n");
  expect(git("-C", "check.git", "show", "-s", "--format=%s", tip)).toBe("Baseline\n");
  expect(existsSync(join(dir, "intended.git"))).toBe(false);
  expect(expected).toEqual({ status: "BLOCKED", reason: "missing target ref readback" });
});
