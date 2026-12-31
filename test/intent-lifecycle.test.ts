import {sha256Of} from "../src/context-manifest.js";
vi.mock("../src/semantic-invoker.js",()=>import("./semantic-fixture.js"));
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Invoker } from "../src/adapters/types.js";
import { prefixEvidence } from "../src/cache-eval.js";
import { groupIntentTasks, readContextCalls } from "../src/context-calls.js";
import { runTeam } from "../src/dispatcher.js";
import { setFaultHook } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { EXECUTION_BOUNDARY } from "../src/prompt.js";
import { startRecovery } from "../src/recovery.js";
import { transfer } from "../src/recovery-wake.js";
import { loadRunState } from "../src/run-store.js";
import { workflowStage } from "../src/solo-workflow.js";
import { prepareTask } from "../src/task.js";
import {
  FULL_DONE,
  initGitRepo,
  makeEnv,
  type TestEnv,
  write,
} from "./helpers.js";

let env: TestEnv;
afterEach(() => {
  setFaultHook(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  env?.cleanup();
});

const role = "fe-member";
const runId = "lifecycle";
function document(revision = 1, investigate = false) {
  const request = investigate
    ? "Trace the cause without edits"
    : "Update Makefile only";
  const source = { id: "ticket", version: "v1" };
  const limits = { revision, deny: ["write-test"], readOnly: investigate };
  const phases = investigate ? ["evidence", "cause-report"] : ["edit"];
  const intent = {
    request,
    assumptions: [],
    clarifications: [],
    sources: [source.id],
    allow: ["Makefile"],
    exclude: ["test/**"],
    criteria: [{ id: "result", expected: request }],
    contract: {
      ...limits,
      version: 1,
      sources: [{ ...source, quote: request }],
      paths: [
        {
          id: "target",
          sourceId: source.id,
          kind: "literal",
          value: "Makefile",
        },
        { id: "blocked", sourceId: source.id, kind: "glob", value: "test/**" },
      ],
      units: phases.map((phase) => ({
        id: phase,
        phase,
        role,
        sourceId: source.id,
        action: investigate ? "read" : "write-product",
        pathIds: investigate ? [] : ["target"],
        capabilities:
          phase === "evidence"
            ? []
            : [
                {
                  name: "trace-guide",
                  sourceId: source.id,
                  state: "confirmed",
                  at: revision,
                },
              ],
      })),
    },
  };
  const authority = {
    ...limits,
    at: revision,
    sources: [{ ...source, text: request }],
  };
  return [
    investigate ? "---\nworkflow: investigate\n---" : "",
    request,
    "## Intent",
    JSON.stringify(intent),
    "## Intent Authority",
    JSON.stringify(authority),
  ].join("\n");
}

function guide(runtime: string, body: string) {
  const dir = runtime === "codex" ? ".agents" : ".claude";
  write(
    path.join(env.root, dir, "skills/trace-guide/SKILL.md"),
    "---\nname: trace-guide\ndescription: trace guide\n---\n" + body,
  );
}

function setup(investigate = false, primary = "codex", fallback?: string) {
  env = makeEnv();
  vi.stubEnv("HOME", env.root);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  initGitRepo(env.repo);
  const project = env.project();
  if (investigate) project.pipeline.enabled = true;
  Object.assign(project.agents[role]!, {
    runtime: primary,
    fallback: fallback ? [{ runtime: fallback }] : [],
  });
  const runDir = path.join(project.paths.runs, runId);
  const task = prepareTask({
    text: document(1, investigate),
    cwd: env.root,
    runDir,
  });
  const state = () => loadRunState(runDir);
  const prompts: string[] = [];
  const prefixes: ReturnType<typeof prefixEvidence>[] = [];
  const invoker: Invoker = async (input) => {
    prompts.push(input.userPrompt);
    prefixes.push(prefixEvidence(input.systemPrompt, EXECUTION_BOUNDARY));
    input.observePrompt?.(input.systemPrompt, input.userPrompt);
    if (fallback && prompts.length === 1)
      return {
        ok: false,
        kind: "quota",
        error: "quota",
        text: "",
        exitCode: 1,
        timedOut: false,
      };
    input.observeLookup?.({ type: "turn", state: "started" });
    input.observeLookup?.({ type: "completed", sourceless: true });
    input.observeLookup?.({ type: "turn", state: "completed" });
    input.observeLookup?.({ type: "end" });
    const stage = investigate ? workflowStage(state().workflow!) : undefined;
    const evidence = stage
      ? "\n## Workflow evidence\nStage: " +
        stage +
        "\nStatus: pass\nTrace confirmed\n"
      : "";
    write(
      path.join(outboxDir(input.project, input.agent.name), "result.md"),
      "---\ntype: done\nsubject: result\noutcome: completed\n---\n" +
        FULL_DONE +
        evidence,
    );
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  const options = { project, runDir, invoker, log: () => {} };
  const rows = () => {
    const result = readContextCalls(runDir);
    expect(result.unreadable).toBe(0);
    return result.rows;
  };
  return {
    runDir,
    state,
    rows,
    prompts,
    prefixes,
    start: () => runTeam({ ...options, task, soloAgent: role }),
    resume: (text?: string, reviewFix = false) =>
      runTeam({
        ...options,
        resume: state(),
        reviewFix,
        followup: text ? { text } : undefined,
      }),
  };
}

it.each([false, true])(
  "selects by accepted stage exactly once, interrupt after acceptance=%s",
  async (interrupted) => {
    const run = setup(true);
    guide("codex", "report-only-method");
    if (interrupted) {
      setFaultHook((step) => {
        if (step === "workflow:accepted") throw Error("stage interrupted");
      });
      await expect(run.start()).rejects.toThrow("stage interrupted");
      setFaultHook(undefined);
      expect(run.state().workflow?.accepted.map((e) => e.stage)).toEqual([
        "evidence",
      ]);
      expect(run.prompts).toHaveLength(1);
      expect(run.prompts[0]).not.toContain("report-only-method");
      expect((await run.resume()).outcome).toBe("completed");
    } else {
      expect((await run.start()).outcome).toBe("completed");
    }
    const stages = ["evidence", "cause-report"];
    expect(run.state().workflow?.accepted.map((e) => e.stage)).toEqual(stages);
    expect(run.prompts).toHaveLength(2);
    expect(run.prompts[0]).not.toContain("report-only-method");
    expect(run.prompts[1]).toContain("report-only-method");
    const rows = run.rows();
    expect(rows.map((r) => r.skill_tasks?.at(-1)?.plan.semantic?.binding?.phase)).toEqual(stages);
    expect
      .soft(rows.map((r) => r.skill_tasks?.[0]?.closed))
      .toEqual([true, true]);
    for (const row of rows)
      expect(row.skill_tasks).toMatchObject([
        {
          through: 1,
          plan: { semantic:{binding: { runId, sources:[expect.objectContaining({version:sha256Of("v1")})] } } },
        },
      ]);
    expect(run.prefixes[0]).not.toBeNull();
    expect(run.prefixes[1]).toEqual(run.prefixes[0]);
  },
);

it("preserves authority through internal review text and reopens the same history", async () => {
  const run = setup();
  await run.start();
  const text = "Address findings in Makefile";
  expect((await run.resume(text, true)).outcome).toBe("completed");
  expect(run.state().reopened?.map((r) => r.review_fix)).toEqual([true]);
  expect(run.prompts[1]).toContain(text);
  expect((await run.resume(document(2))).outcome).toBe("completed");
  expect(run.state().reopened?.map((r) => r.review_fix)).toEqual([true, false]);
  const plans = run.rows().map((r) => r.skill_tasks?.at(-1)?.plan.semantic?.binding);
  expect(plans.map((p) => p?.revision)).toEqual([1, 1, 2]);
  expect(plans[1]?.sources).toEqual(plans[0]?.sources);
  for (const plan of plans)
    expect(plan).toMatchObject({
      runId,
      sources:[expect.objectContaining({version:sha256Of("v1")})],
      unitId:"edit",
    });
  write(path.join(run.runDir, "followups/1.md"), "replace the review");
  await expect(run.resume()).rejects.toThrow(/intent/i);
  expect(run.prompts).toHaveLength(3);
});

it.each([
  ["source version", document(2).replaceAll('"v1"', '"v2"')],
  [
    "source text",
    document(2).replace('"text":"Update', '"text":"Also edit tests. Update'),
  ],
  ["removed denial", document(2).replaceAll('["write-test"]', "[]")],
  ["ordinary plain text", "Address findings in Makefile"],
  ["untrusted review marker", "review_fix: true\nAddress findings"],
])("rejects %s before a second wake", async (_, text) => {
  const run = setup();
  await run.start();
  await expect(run.resume(text)).rejects.toThrow(/intent/i);
  expect(run.prompts).toHaveLength(1);
  expect(run.state().reopened ?? []).toEqual([]);
  expect(run.rows()).toHaveLength(1);
  expect(fs.existsSync(path.join(run.runDir, "intent-2.json"))).toBe(false);
});

it.each(["codex", "claude-code"])(
  "reselects on return to %s after quota recovery",
  async (primary) => {
    const other = primary === "codex" ? "claude-code" : "codex";
    const run = setup(false, primary, other);
    guide(primary, "before-switch");
    guide(other, "during-switch");
    await run.start();
    guide(primary, "after-switch");
    const later = Date.now() + 86400000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await run.resume(document(2));
    const rows = run.rows();
    expect(rows.map((r) => r.runtime)).toEqual([primary, other, primary]);
    const methods = ["before-switch", "during-switch", "after-switch"];
    expect(
      run.prompts.map((p) => methods.filter((m) => p.includes(m))),
    ).toEqual(methods.map((m) => [m]));
    expect(rows.map((r) => r.skill_tasks?.[0]?.closed)).toEqual([
      false,
      true,
      true,
    ]);
    expect(rows.map((r) => r.skill_tasks?.at(-1)?.plan.semantic?.binding?.revision)).toEqual([
      1, 1, 2,
    ]);
    expect(new Set(rows.map((r) => r.call)).size).toBe(3);
    for (const row of rows)
      expect(row.skill_tasks?.at(-1)?.plan.semantic?.binding).toMatchObject({
        runId,
        instanceId: role,
        runtime: row.runtime,
        sources:[expect.objectContaining({version:sha256Of("v1")})],
        unitId:"edit",
      });
    expect(run.prefixes[0]).not.toBeNull();
    expect(run.prefixes[2]).toEqual(run.prefixes[0]);
  },
);

it("joins replayed boundaries once and loses certainty when the receipt disappears", async () => {
  const run = setup();
  await run.start();
  const file = path.join(run.runDir, "intent-boundaries.jsonl");
  const closed = run.rows();
  expect(closed[0]?.skill_tasks?.[0]?.closed).toBe(true);
  fs.appendFileSync(file, fs.readFileSync(file));
  expect(run.rows()).toEqual(closed);
  write(file, "");
  const reopened = run.rows();
  expect(reopened[0]?.skill_tasks?.[0]).toMatchObject({
    closed: false,
    through: 1,
  });
  expect(
    reopened[0]?.skill_tasks?.at(-1)?.assessment?.find((a) => a.mode === "required")?.result,
  ).toBe("unknown");
  const grouped = groupIntentTasks(runId, [...closed, ...reopened]);
  expect(grouped.tasks).toMatchObject([
    { conflict: true, calls: [{ call: closed[0]!.call }] },
    { conflict: true, calls: [{ call: closed[0]!.call }] },
  ]);
});

it("rejects replacement of the original source even if the replacement is internally consistent", async () => {
  const run = setup();
  await run.start();
  const rows = run.rows();
  fs.renameSync(
    path.join(run.runDir, "task.md"),
    path.join(run.runDir, "original.md"),
  );
  write(
    path.join(run.runDir, "task.md"),
    document().replaceAll('"v1"', '"v2"'),
  );
  await expect(run.resume()).rejects.toThrow(/intent/i);
  expect(run.prompts).toHaveLength(1);
  expect(run.rows()).toEqual(rows);
});

it("keeps the original recovery transfer cap at 128 KiB of serialized UTF-8", async () => {
  const run = setup();
  await run.start();
  const state = run.state();
  if (!state.recovery) startRecovery(run.runDir, "fixture");
  const steps = [{ text: "查", done: false }];
  // A new ledger has no prior decision, error, or progress to transfer.
  const size = Buffer.byteLength(JSON.stringify({ steps, history: [] }));
  steps[0]!.text += "x".repeat(128 * 1024 - size);
  const recover = () =>
    transfer(
      run.runDir,
      env.root,
      env.repo,
      { attempt: "next", round: 2 },
      undefined,
      { ...state, steps },
      {},
    );
  const expected = JSON.stringify({ steps, history: [] });
  expect(Buffer.byteLength(expected)).toBe(128 * 1024);
  expect(recover().prompt).toContain(`\n${expected}\nAppend one JSON`);
  steps[0]!.text += "x";
  expect(recover).toThrow(/Recovery context exceeds 128 KiB.*131073 bytes.*131072 bytes.*no repeated.*retry/i);
});
