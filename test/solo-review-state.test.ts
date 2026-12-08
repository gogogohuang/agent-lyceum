import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { RunSession } from "../src/run-session.js";
import { assertSupportedVersion, loadRunState, newRunState, saveRunState, type RunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { planWorkspace, type WorkspacePlan } from "../src/worktree.js";
import { FULL_DONE, initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";

// Spec 31 slice 2: solo_review state, schema v5, and the project view a reviewer run is constructed with.
// `--reviewer` is not on the CLI; these tests enter through runTeam({ soloAgent, soloReviewer }).

let env: TestEnv;
afterEach(() => env?.cleanup());

const OK = { ok: true, text: "", exitCode: 0, timedOut: false };
const sendDone: Invoker = async (i) => {
  write(
    path.join(outboxDir(i.project, i.agent.name), `${Date.now()}-${Math.random()}.md`),
    `---\nto: ${i.agent.name}\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
  );
  return OK;
};

const CHECKOUT: WorkspacePlan = {
  mode: "worktree",
  leadWorktree: false,
  taskBranch: "agent-lyceum/run-1/lead",
  baseRef: "origin/main",
  baseSha: "a".repeat(40),
  originUrl: "git@example.com:o/r.git",
};

const rawText = (runDir: string) => fs.readFileSync(path.join(runDir, "state.json"), "utf8");
const rawState = (runDir: string) => JSON.parse(rawText(runDir)) as Record<string, unknown>;

const enable = (session: RunSession, role: string) => (session as unknown as { routing(): { enable(role: string): void } }).routing().enable(role);

function open(plan: WorkspacePlan, runId: string, extra: { soloAgent?: string; soloReviewer?: string } = {}) {
  const project = env.project();
  const runDir = path.join(project.paths.runs, runId);
  const task = prepareTask({ text: "build the thing", cwd: env.root, runDir });
  const session = new RunSession({ project, plan, task, runDir, log: () => {}, invoker: async () => OK, ...extra });
  return { project, runDir, session };
}

describe("solo review run state", () => {
  it("v5 loads with solo_review", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solo-review-state-"));
    try {
      const solo_review = {
        reviewer: "qa-member",
        send_backs: 2,
        nudges: 1,
        counted: ["a", "b"],
        pending_source: "src-1",
        keep_session: true,
      };
      const s = newRunState({ run_id: "r" });
      s.schema_version = 5;
      s.solo_review = solo_review;
      saveRunState(dir, s);
      expect(loadRunState(dir).schema_version).toBe(5);
      expect(loadRunState(dir).solo_review).toEqual(solo_review);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("assertSupportedVersion refuses 5 when 4 is the max", () => {
    // An installed old CLI lists a v5 run as "not found" instead: its listRuns skips unreadable states.
    const file = path.join(os.tmpdir(), "state.json");
    expect(() => assertSupportedVersion(5, 4, file)).toThrow(
      new Error(`Run state ${file} uses schema_version 5, newer than this agent-lyceum understands (4). Upgrade agent-lyceum.`),
    );
  });

  it("checkout+reviewer writes 5", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-1");
    const task = prepareTask({ text: "build the thing", cwd: env.root, runDir });
    await runTeam({
      project,
      plan: CHECKOUT,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      log: () => {},
      invoker: sendDone,
    });
    const raw = rawState(runDir);
    expect(raw.schema_version).toBe(5);
    expect(raw.solo_review).toEqual({ reviewer: "qa-member", send_backs: 0, nudges: 0, counted: [] });
  });

  it("checkout without reviewer writes 4", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-1");
    const task = prepareTask({ text: "build the thing", cwd: env.root, runDir });
    await runTeam({ project, plan: CHECKOUT, task, runDir, log: () => {}, invoker: sendDone });
    expect(rawState(runDir).schema_version).toBe(4);
    expect(rawText(runDir)).not.toContain("solo_review");
  });

  it("new run without reviewer writes 2 and has no solo_review key", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-1");
    const task = prepareTask({ text: "Build login", cwd: env.root, runDir });
    await runTeam({ project, task, runDir, log: () => {}, invoker: sendDone });
    expect(rawState(runDir).schema_version).toBe(2);
    expect(rawText(runDir)).not.toContain("solo_review");
  });

  it("instances never lower 4 or 5", () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const v4 = open(CHECKOUT, "run-4");
    expect(rawState(v4.runDir).schema_version).toBe(4);
    enable(v4.session, "fe-member");
    expect(rawState(v4.runDir).schema_version).toBe(4);

    const v2 = open({ mode: "worktree", leadWorktree: true }, "run-2");
    expect(rawState(v2.runDir).schema_version).toBe(2);
    enable(v2.session, "fe-member");
    expect(rawState(v2.runDir).schema_version).toBe(3);

    const started = open(CHECKOUT, "run-5");
    const state = loadRunState(started.runDir);
    state.schema_version = 5;
    const project = env.project();
    const session5 = new RunSession({
      project,
      plan: planWorkspace(project, state),
      resume: state,
      runDir: started.runDir,
      log: () => {},
      invoker: async () => OK,
    });
    enable(session5, "fe-member");
    expect(rawState(started.runDir).schema_version).toBe(5);
  });

  it("reopen resets counts and keeps reviews", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-1");
    const task = prepareTask({ text: "Build login", cwd: env.root, runDir });
    const first = await runTeam({
      project,
      task,
      runDir,
      soloAgent: "fe-member",
      soloReviewer: "qa-member",
      log: () => {},
      invoker: sendDone,
    });
    expect(first.endReason).toBe("done");
    const review = { reviewer: "qa-member", verdict: "pass" as const, subject: "looks good", at: "2020-01-02T03:04:05.000Z" };
    const saved: RunState = loadRunState(runDir);
    saved.solo_review = {
      reviewer: "qa-member",
      send_backs: 2,
      nudges: 1,
      counted: ["x"],
      pending_source: "done-source",
      keep_session: true,
    };
    saved.reviews = [review];
    saveRunState(runDir, saved);

    const second = await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      log: () => {},
      followup: { text: "Also add rate limiting" },
      invoker: sendDone,
    });
    expect(second.endReason).toBe("done");
    const text = rawText(runDir);
    const raw = JSON.parse(text) as { solo_review?: Record<string, unknown>; reviews?: unknown };
    expect(raw.solo_review).toEqual({ reviewer: "qa-member", send_backs: 0, nudges: 0, counted: [] });
    expect(raw.reviews).toEqual([review]);
    expect(text).not.toContain("pending_source");
    expect(text).not.toContain("keep_session");
  });

  it("soloReviewer without soloAgent is refused before any file is written", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-refused");
    const task = prepareTask({ text: "build the thing", cwd: env.root, runDir });
    await expect(
      runTeam({ project, soloReviewer: "qa-member", task, runDir, log: () => {}, invoker: async () => OK }),
    ).rejects.toThrow(/soloAgent/);
    expect(fs.existsSync(path.join(runDir, "state.json"))).toBe(false);
  });

  it("soloReviewer with empty soloAgent is refused before any file is written", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-refused-empty");
    const taskDir = path.join(env.root, "task-outside-run");
    const task = prepareTask({ text: "build the thing", cwd: env.root, runDir: taskDir });
    expect(path.relative(runDir, taskDir).startsWith("..")).toBe(true);
    let calls = 0;
    await expect(
      runTeam({
        project,
        soloAgent: "",
        soloReviewer: "qa-member",
        task,
        runDir,
        log: () => {},
        invoker: async () => {
          calls += 1;
          return OK;
        },
      }),
    ).rejects.toThrow("soloReviewer requires soloAgent");
    expect(fs.existsSync(runDir)).toBe(false);
    expect(calls).toBe(0);
  });

  it("v5 with negative or fractional counters is refused", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solo-review-counters-"));
    try {
      const saved = (solo_review: RunState["solo_review"]) => {
        const s = newRunState({ run_id: "r" });
        s.schema_version = 5;
        s.solo_review = solo_review;
        saveRunState(dir, s);
      };
      saved({ reviewer: "qa-member", send_backs: -1, nudges: 0, counted: [] });
      expect(() => loadRunState(dir)).toThrow(/Run state is invalid \(.*state\.json\): solo_review\.send_backs: /);
      saved({ reviewer: "qa-member", send_backs: 0, nudges: 0.5, counted: [] });
      expect(() => loadRunState(dir)).toThrow(/Run state is invalid \(.*state\.json\): solo_review\.nudges: /);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
