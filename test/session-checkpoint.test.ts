import { it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkpoint, checkCheckpoint } from "../src/session-checkpoint.js";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-"));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
it("binds each evidence reference to one attempt, workspace, task, grant and instance", () => {
  const data = {
    run: "r",
    agent: "dev",
    task: "private goal",
    grants: "permission",
    cwd: "private dir",
    round: 1,
    attempt: "a",
    phase: "after" as const,
    head: "abc",
    tree: "def",
    messages: ["secret"],
    session: "private id",
  };
  const ref = checkpoint(root, data);
  expect(checkpoint(root, data)).toEqual(ref);
  expect(() => checkpoint(root, { ...data, tree: "conflict" })).toThrow(/conflict/);
  expect(checkCheckpoint(root, data, ref, "abc", "def")).toBe("verified");
  expect(checkCheckpoint(root, data, ref, "changed", "def")).toBe("stale");
  expect(checkCheckpoint(root, data, ref, "abc", "changed")).toBe("stale");
  expect(checkCheckpoint(root, data, ref)).toBe("unknown");
  for (const part of ["agent", "grants", "task", "cwd", "run"])
    expect(checkCheckpoint(root, { ...data, [part]: "other" }, ref, "abc", "def")).not.toBe("verified");
  const dir = path.join(root, "session-checkpoints");
  const file = path.join(dir, fs.readdirSync(dir)[0]!, ref.key + ".json");
  expect(fs.readFileSync(file, "utf8")).not.toMatch(/private|secret|permission/);
  const next = checkpoint(root, { ...data, attempt: "b" });
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, original.replace('"head":"abc"', '"head":"old","head":"abc"'));
  expect(checkCheckpoint(root, data, ref, "abc", "def")).toBe("invalid");
  fs.writeFileSync(file, "{");
  expect(checkCheckpoint(root, data, ref, "abc", "def")).toBe("invalid");
  expect(checkCheckpoint(root, data, next, "abc", "def")).toBe("verified");
});
