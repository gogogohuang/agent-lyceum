import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { assembleWake, PIPELINE_MEMORY_DEFAULTS } from "../src/assemble-wake.js";
import { sealManifest, sha256Of, writeManifest } from "../src/context-manifest.js";
import { comparisons, learning, readObservations, type Observations } from "../src/eval-observations.js";
import type { TaskRow } from "../src/eval-tasks.js";
import { proposalsDir, setOsSandboxForTest } from "../src/policy.js";
import { reviewProposals } from "../src/proposals-review.js";
import { record, startRecovery } from "../src/recovery.js";
import { reviewedTidy } from "../src/reviewed-tidy.js";
import { newRunState, saveRunState } from "../src/run-store.js";
import { undoReuse } from "../src/tidy-change.js";
import { git, initGitRepo, makeEnv, plainMemorySnapshot, type TestEnv, write } from "./helpers.js";

let env: TestEnv;
afterEach(() => {
  setOsSandboxForTest(undefined);
  env?.cleanup();
});

it.each(["memory", "skill"] as const)(
  "traces a confirmed correction through reviewed tidy, %s assembly and recurrence",
  async (kind) => {
    // The runtime names are fixture data. An injected invoker returns a fixed review.
    env = makeEnv();
    initGitRepo(env.repo);
    setOsSandboxForTest(true);
    env.editProjectYaml(
      () => `dir: ${env.repo}
team: {lead: lead}
agents: {lead: {memory: {project: agents/lead/memory}}}
reviewers: {fe-member: {runtime: codex}}
`,
    );
    const p = env.project();
    const origin = "20261217T010000000Z-ab12cd34abcd";
    const dir = path.join(p.paths.runs, origin);
    const state = newRunState({
      project: p.name,
      run_id: origin,
      solo_agent: "lead",
      outcome: "partial",
      wakes: [{ round: 0, at: "now", agent: "lead", ok: true, duration_ms: 1, handling: [] }],
    });
    saveRunState(dir, state);
    write(path.join(dir, "task.md"), "fix cache");
    write(path.join(dir, "log.jsonl"), JSON.stringify({ event: "wake", agent: "lead", runtime: "claude-code", ok: true }));
    state.recovery = startRecovery(dir, "policy");
    record(dir, "input", "1", { round: 0 }, { agent: "lead", runtime: "claude-code" });
    const event = record(
      dir,
      "correction",
      "1",
      { round: 0 },
      { status: "confirmed", cause: "cache invalidation", after: ["test passed"] },
    );
    saveRunState(dir, state);
    const id = "lessons/ab12cd34-cache";
    const start = git(env.repo, "rev-parse", "HEAD");
    write(
      path.join(proposalsDir(p), id + ".md"),
      `---
status: proposed
date: 2026-12-17
title: Cache
proposed_by: lead
run: ${origin}
evidence:
  - path: src/web/a.txt:1 @ ${start}
---
Observed a cache miss.
Recovery-ID: ${event}
`,
    );
    const body =
      kind === "memory"
        ? "Use quartzsync for cache misses."
        : "## Skill\ncache\n## Trigger\nCache miss\n## Steps\nRun quartzsync\n## Verification\nSecond read hits";
    const review = await reviewProposals({
      project: p,
      reviewer: "fe-member",
      invoker: async (input) => {
        expect(input.userPrompt).toContain(event);
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          invokedRuntime: "codex",
          text: JSON.stringify([{ id, status: "accepted", reason: "confirmed in source", record: body }]),
        };
      },
    });
    expect(review, review.problems.join(", ")).toMatchObject({ status: "reviewed", accepted: 1 });
    const opts = { reuse: id, agent: "lead" };
    const preview = reviewedTidy(p, opts);
    if (!Array.isArray(preview) || !preview[0] || !("approval" in preview[0]) || typeof preview[0].approval !== "string")
      throw new Error(JSON.stringify(preview));
    const change = reviewedTidy(p, { ...opts, approve: preview[0].approval });
    if (Array.isArray(change)) throw new Error("Missing update");
    const update = change.id;
    const source =
      kind === "memory" ? path.join(p.agents.lead!.memory.project!, "reviewed.md") : path.join(p.paths.skillsDir, "cache", "SKILL.md");
    const version = sha256Of(fs.readFileSync(source, "utf8"));
    const ids = ["before", "used", "dropped", "missing", "different", "shown"];
    const dirs = new Map(ids.map((run) => [run, path.join(p.paths.runs, run)]));
    for (const [run, runDir] of dirs) {
      if (run === "before" || run === "missing") continue;
      const taskText = "quartzsync cache";
      const a = assembleWake({
        project: p,
        agent: p.agents.lead!,
        runDir,
        round: 1,
        taskText,
        query: taskText,
        taskSkills: kind === "skill" ? ["cache"] : [],
        settings: PIPELINE_MEMORY_DEFAULTS,
        repoDir: env.repo,
        deps: { snapshot: plainMemorySnapshot },
      });
      const item = a.manifest.items.find((i) => i.source === source);
      expect(item?.kind).toBe(kind);
      writeManifest(a.stageDir, sealManifest(a.manifest, new Set(run === "dropped" ? [item!.id] : [])));
    }
    // Synthetic outcomes are independent from what was shown. No model behavior is inferred.
    const model = "codex/fixture";
    const tasks = ids.map(
      (run) =>
        ({
          id: run,
          startedAt: run === "before" ? "2000-01-01" : "2099-01-01",
          endedAt: run === "before" ? "2000-01-02" : "2099-01-02",
          stages: [{ stage: "implement", round: 1 }],
          tokens: {},
          reviewTokens: {},
          elapsedMs: run === "before" ? 30 : 10,
          runtimes: [model],
          modelCoverageComplete: true,
          delivery: { knowledge: [], base: start, rework: run === "before" ? 1 : 0 },
        }) as unknown as TaskRow,
    );
    const labels = { case: "cache", model, start, budget: "20", source: "test" as const, evidence: "test" };
    const rows = ids.map((run) => ({
      run,
      update,
      trigger: run === "different" ? "other" : "cache",
      evidence: "test",
      repeated: run === "missing" ? null : run === "dropped",
      behaviorEvidence: run === "used" ? "command-1" : undefined,
    }));
    const obs: Observations = {
      v: 1,
      learning: rows,
      cases: [
        { ...labels, run: "before", arm: "baseline", truth: "fail" },
        { ...labels, run: "used", arm: "candidate", truth: "pass" },
      ],
    };
    const file = path.join(env.home, "obs.json");
    write(file, JSON.stringify(obs));
    const validated = readObservations(file);
    const { pairs } = comparisons(tasks, validated.cases);
    const result = learning(p, tasks, dirs, validated.learning, pairs);
    expect(result.proposals).toMatchObject([{ record: id, accepted: true, events: [event], origin }]);
    expect(result.updates).toMatchObject([{ update, record: id, kind, version, events: [event], origin }]);
    expect(result.unmatched).toBe(1);
    expect(result.loads.map((l) => l.provided)).toEqual([true, false, null, true, true]);
    expect(result.recurrence).toMatchObject([
      {
        trigger: "cache",
        repeated: { passed: 1, total: 3 },
        unknown: 1,
        unknownLoad: 1,
        notLoaded: 1,
        behaviorEvidence: 1,
        insufficientPairs: true,
        beforeAfter: [{ acceptance: ["fail", "pass"], delta: { rework: -1, elapsedMs: -20 } }],
      },
      { trigger: "other", repeated: { passed: 0, total: 1 }, beforeAfter: [] },
    ]);
    expect(JSON.stringify(result)).not.toContain("quartzsync");
    write(file, JSON.stringify({ ...obs, learning: [...rows, rows[1]] }));
    expect(() => readObservations(file)).toThrow(/Duplicate/);
    undoReuse(p, update);
    expect(learning(p, tasks, dirs, rows).unmatched).toBe(rows.length);
  },
);
