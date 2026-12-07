import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { endedRuns, parseAge, planMergedCleanup } from "../src/run-cleanup.js";
import { newRunState, saveRunState } from "../src/run-store.js";
import { cleanupAdviceLines } from "../src/status.js";
import { finishLeadBranch, prepareAgentWorkspace, snapshotHead } from "../src/worktree.js";
import { git, initGitRepo, makeConcurrent, makeEnv, makeParallel, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/** A run on disk. `endedDaysAgo` undefined = still running (no end_reason). */
function makeRun(id: string, endedDaysAgo?: number) {
  const p = env.project();
  const runDir = path.join(p.paths.runs, id);
  fs.mkdirSync(runDir, { recursive: true });
  const base = newRunState({ run_id: id, project: "demo", max_rounds: 5, task_summary: "t" });
  saveRunState(runDir, endedDaysAgo === undefined ? base : { ...base, end_reason: "idle", ended_at: ago(endedDaysAgo) });
  write(path.join(runDir, "log.jsonl"), "{}\n");
  return runDir;
}

describe("parseAge", () => {
  it("reads days, hours and a bare number of days", () => {
    expect(parseAge("14d")).toBe(14 * DAY);
    expect(parseAge("12h")).toBe(12 * 3_600_000);
    expect(parseAge("3")).toBe(3 * DAY);
  });
  it("rejects anything else", () => {
    for (const bad of ["", "abc", "-1d", "1w", "1d2h"]) expect(() => parseAge(bad)).toThrow(/--older-than/);
  });
});

describe("endedRuns", () => {
  it("skips runs that have not ended and honours the age", () => {
    env = makeEnv();
    makeRun("running");
    makeRun("old", 30);
    makeRun("fresh", 1);
    const p = env.project();
    expect(endedRuns(p).map((r) => r.state.run_id).sort()).toEqual(["fresh", "old"]);
    expect(endedRuns(p, 7 * DAY).map((r) => r.state.run_id)).toEqual(["old"]);
  });
});

describe("planMergedCleanup", () => {
  it("clears ended runs that hold nothing, and leaves a running one alone", () => {
    env = makeEnv();
    makeRun("done-1", 10);
    makeRun("running");
    const plan = planMergedCleanup(env.project());
    expect(plan.clearable).toEqual(["done-1"]);
    expect(plan.skipped).toEqual([]);
  });

  it("skips a run whose lead branch is not merged, and clears it once it is", () => {
    env = makeEnv();
    initGitRepo(env.repo);
    makeParallel(env);
    makeConcurrent(env, 2);
    const p = env.project();
    makeRun("run-1", 10);
    const lead = prepareAgentWorkspace(p, "run-1", "lead", snapshotHead(p, "run-1"));
    write(path.join(lead.dir, "src/web/lead.txt"), "lead work\n");
    finishLeadBranch(lead, "msg", path.join(env.root, "x.patch"));

    const before = planMergedCleanup(p);
    expect(before.clearable).toEqual([]);
    expect(before.skipped).toHaveLength(1);
    expect(before.skipped[0]!.reason).toMatch(/not in the repo/);

    git(env.repo, "merge", "-q", "--no-edit", lead.branch);
    expect(planMergedCleanup(p).clearable).toEqual(["run-1"]);
  });
});

describe("cleanupAdviceLines", () => {
  it("only counts old ended runs that still have a worktree", () => {
    env = makeEnv();
    initGitRepo(env.repo);
    makeParallel(env);
    makeConcurrent(env, 2);
    const p = env.project();
    makeRun("old-with-tree", 30);
    makeRun("old-no-tree", 30);
    makeRun("fresh-with-tree", 1);
    for (const id of ["old-with-tree", "fresh-with-tree"]) prepareAgentWorkspace(p, id, "lead", snapshotHead(p, id));
    const lines = cleanupAdviceLines(p);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^1 /);
  });
  it("says nothing when there is nothing to clear", () => {
    env = makeEnv();
    makeRun("old-no-tree", 30);
    expect(cleanupAdviceLines(env.project())).toEqual([]);
  });
});

describe("clear --merged (CLI)", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cli = path.join(here, "..", "src", "cli.ts");
  const tsx = path.join(here, "..", "node_modules", ".bin", "tsx");
  const run = (args: string[]) => {
    const r = spawnSync(tsx, [cli, "--home", env.home, ...args], { encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  it("--dry-run deletes nothing; the real run deletes only finished runs, honouring --older-than", () => {
    env = makeEnv();
    const oldDir = makeRun("old", 30);
    const freshDir = makeRun("fresh", 1);
    const runningDir = makeRun("running");

    const dry = run(["clear", "--merged", "-p", "demo", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/would clear 2 run/);
    expect([oldDir, freshDir, runningDir].every((d) => fs.existsSync(d))).toBe(true);

    const real = run(["clear", "--merged", "--older-than", "7d", "-p", "demo"]);
    expect(real.code).toBe(0);
    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(freshDir)).toBe(true);
    expect(fs.existsSync(runningDir)).toBe(true);
  });

  it("refuses bad combinations", () => {
    env = makeEnv();
    makeRun("a", 5);
    expect(run(["clear", "a", "--merged", "-p", "demo"]).code).toBe(1);
    expect(run(["clear", "--older-than", "7d", "-p", "demo"]).code).toBe(1);
    expect(run(["clear", "--merged", "--older-than", "soon", "-p", "demo"]).code).toBe(1);
    expect(fs.existsSync(path.join(env.project().paths.runs, "a"))).toBe(true);
  });
});
