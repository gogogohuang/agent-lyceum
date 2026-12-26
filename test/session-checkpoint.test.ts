import { it, expect, afterEach, vi } from "vitest";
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
    task: "private goal\n## Acceptance criteria\n- private condition\n## Dependencies\nprivate dependency\n## Blockers\nprivate blocker",
    followups: ["private clarification"],
    steps: [{ text: "private pending step", done: false }],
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
  const saved = { session_id: data.session, round: data.round };
  expect(checkCheckpoint(root, data, ref, "abc", "def", saved)).toBe("verified");
  expect(checkCheckpoint(root, data, ref, "abc", "def", { ...saved, session_id: "other" })).toBe("invalid");
  expect(checkCheckpoint(root, data, ref, "abc", "def", { ...saved, round: 2 })).toBe("invalid");
  const before = checkpoint(root, { ...data, phase: "before" });
  expect(checkCheckpoint(root, data, before, "abc", "def")).toBe("verified");
  expect(checkCheckpoint(root, data, before, "abc", "def", saved)).toBe("invalid");
  for (const part of ["agent", "grants", "task", "cwd", "run"])
    expect(checkCheckpoint(root, { ...data, [part]: "other" }, ref, "abc", "def")).not.toBe("verified");
  const dir = path.join(root, "session-checkpoints");
  const file = path.join(dir, fs.readdirSync(dir)[0]!, ref.key + ".json");
  expect(fs.readFileSync(file, "utf8")).not.toMatch(/private|secret|permission/);
  const index = JSON.parse(fs.readFileSync(file, "utf8")).payload.index;
  expect(index.criteria).toHaveLength(1);
  expect(index.dependencies).toEqual([{ source: "task", line: 5, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  expect(index.blockers).toEqual([{ source: "task", line: 7, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  expect(index.pending).toHaveLength(1);
  expect(index.followups).toHaveLength(1);
  expect(index.acceptance).toBe("unknown");
  const next = checkpoint(root, { ...data, attempt: "b" });
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, original.replace('"head":"abc"', '"head":"old","head":"abc"'));
  expect(checkCheckpoint(root, data, ref, "abc", "def")).toBe("invalid");
  fs.writeFileSync(file, "{");
  expect(checkCheckpoint(root, data, ref, "abc", "def")).toBe("invalid");
  expect(checkCheckpoint(root, data, next, "abc", "def")).toBe("verified");
});

it.each([
  { name: "keeps a pass for this head and tree", verification: { passed: true, head: "abc", diff_hash: "def" }, kept: { passed: true, head: "abc" } },
  { name: "keeps a pass for this tree before delivery records a head", verification: { passed: true, diff_hash: "def" }, kept: { passed: true } },
  { name: "keeps a failure for this tree", verification: { passed: false, diff_hash: "def" }, kept: { passed: false } },
  { name: "drops a pass for another head", verification: { passed: true, head: "old", diff_hash: "def" }, kept: undefined },
  { name: "drops a pass for another tree at the same head", verification: { passed: true, head: "abc", diff_hash: "old" }, kept: undefined },
  { name: "drops a pass that names no tree", verification: { passed: true, head: "abc" }, kept: undefined },
  { name: "drops a pass when the current tree is unknown", tree: undefined, verification: { passed: true, head: "abc" }, kept: undefined },
])("verification: $name", ({ verification, kept, ...rest }) => {
  fs.mkdirSync(root, { recursive: true });
  const tree = "tree" in rest ? rest.tree : "def";
  const data = {
    run: "r",
    agent: "dev",
    task: "goal",
    grants: "permission",
    cwd: "dir",
    round: 1,
    attempt: "a",
    phase: "after" as const,
    head: "abc",
    tree,
    messages: [],
    verification,
  };
  const ref = checkpoint(root, data);
  const base = path.join(root, "session-checkpoints");
  const file = path.join(base, fs.readdirSync(base)[0]!, ref.key + ".json");
  expect(JSON.parse(fs.readFileSync(file, "utf8")).payload.verification).toEqual(kept);
  // Dropping an outdated result does not make the workspace snapshot itself stale.
  expect(checkCheckpoint(root, data, ref, "abc", "def")).toBe(tree ? "verified" : "unknown");
});

it("rejects a retry over malformed UTF-8 without disturbing the prior attempt", () => {
  fs.mkdirSync(root, { recursive: true });
  const data = {
    run: "r", agent: "dev", task: "goal", grants: "permission", cwd: "dir",
    round: 1, attempt: "a", phase: "after" as const, head: "abc", tree: "def", messages: [],
  };
  const prior = checkpoint(root, data);
  const retry = { ...data, attempt: "b", head: "\uFFFD" };
  const ref = checkpoint(root, retry);
  const base = path.join(root, "session-checkpoints");
  const file = path.join(base, fs.readdirSync(base)[0]!, ref.key + ".json");
  const original = fs.readFileSync(file);
  const offset = original.indexOf(retry.head);
  expect(offset).toBeGreaterThanOrEqual(0);
  const malformed = Buffer.concat([original.subarray(0, offset), Buffer.from([0xff]), original.subarray(offset + 3)]);
  expect(malformed.toString()).toBe(original.toString());
  fs.writeFileSync(file, malformed);
  expect(checkCheckpoint(root, retry, ref, retry.head, retry.tree)).toBe("invalid");
  expect(() => checkpoint(root, retry)).toThrow(/conflict/);
  expect(fs.readFileSync(file)).toEqual(malformed);
  expect(checkCheckpoint(root, data, prior, data.head, data.tree)).toBe("verified");
});

// Recreates the state another publisher leaves between linkSync and unlinkSync.
it.each([
  { name: "accepts the same snapshot once the other publisher unlinks", released: true, tree: "def", ok: true },
  { name: "rejects a different snapshot after the other publisher unlinks", released: true, tree: "other", ok: false },
  { name: "rejects a target that keeps a second link", released: false, tree: "def", ok: false },
])("concurrent publish: $name", ({ released, tree, ok }) => {
  fs.mkdirSync(root, { recursive: true });
  const data = {
    run: "r",
    agent: "dev",
    task: "goal",
    grants: "permission",
    cwd: "dir",
    round: 1,
    attempt: "a",
    phase: "after" as const,
    head: "abc",
    tree: "def",
    messages: [],
  };
  const ref = checkpoint(root, data);
  const base = path.join(root, "session-checkpoints");
  const dir = path.join(base, fs.readdirSync(base)[0]!);
  const target = path.join(dir, ref.key + ".json");
  const pending = path.join(dir, "other-publisher.tmp");
  const original = fs.readFileSync(target, "utf8");
  fs.linkSync(target, pending);
  // The other publisher finishes, or never does, while this one waits.
  const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
    if (released) fs.rmSync(pending, { force: true });
    return "timed-out";
  });
  try {
    const retry = () => checkpoint(root, { ...data, tree });
    if (ok) expect(retry()).toEqual(ref);
    else expect(retry).toThrow(/conflict/);
    expect(wait).toHaveBeenCalled();
  } finally {
    wait.mockRestore();
  }
  expect(fs.readFileSync(target, "utf8")).toBe(original);
  expect(fs.statSync(target).nlink).toBe(released ? 1 : 2);
  expect(fs.readdirSync(dir).length).toBe(released ? 1 : 2);
});
