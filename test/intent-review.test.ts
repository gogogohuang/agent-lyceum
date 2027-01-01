import { script } from "./semantic-fixture.js";
vi.mock("../src/semantic-invoker.js",()=>import("./semantic-fixture.js"));
import { write } from "./helpers.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openIntent } from "../src/intent-session.js";
import { bindRunProject } from "../src/run-store.js";
import { readContextCalls } from "../src/context-calls.js";
import { submitReview } from "../src/review-submit.js";
import {
  makeReviewFixture,
  evidenceReply,
  type ReviewFixture,
} from "./review-fixture.js";
import type { Invoker } from "../src/adapters/types.js";

let fx: ReviewFixture;
afterEach(() => {
  fx?.env.cleanup();
  vi.unstubAllEnvs();
});
function setup(deny: string[] = ["write-test"], inlinePolicy = true) {
  const request = "更新src/web/a.txt。implementation regression-test";
  const limits = { revision: 1, deny, readOnly: false };
  const source = { id: "ticket", version: "v7" };
  const intent = {
    request,
    clarifications: [],
    assumptions: [],
    sources: ["ticket"],
    allow: ["src/web/a.txt"],
    exclude: [],
    criteria: [{ id: "a", expected: request }],
    contract: {
      ...limits,
      version: 1,
      sources: [{ ...source, quote: request }],
      paths: [
        {
          value: "src/web/a.txt",
          id: "p",
          sourceId: "ticket",
          kind: "literal",
        },
      ],
      units: [
        {
          id: "author",
          role: "lead",
          phase: "edit",
          action: "write-product",
          sourceId: "ticket",
          pathIds: ["p"],
          capabilities: [],
        },
      ],
    },
  };
  const task = [
    request,
    ...(inlinePolicy ? ["## Review policy", "cross_runtime: inherit", "source: ticket"] : []),
    "## Intent",
    JSON.stringify(intent),
    "## Intent Authority",
    JSON.stringify({
      ...limits,
      at: 1,
      sources: [{ ...source, text: request }],
    }),
  ].join("\n");
  fx = makeReviewFixture({ task });
  vi.stubEnv("HOME", fx.env.root);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  const session = openIntent(
    bindRunProject(fx.env.project(), fx.runDir, "run"),
    0,
    task,
  )!;
  const submit = (invoker: Invoker) =>
    submitReview({
      home: fx.env.home,
      project: "demo",
      implRunId: fx.runId,
      reviewer: "fe-member",
      invoker,
      say: () => {},
      idGen: () => "rev-1",
    });
  return { submit, session, task };
}
const answer: Invoker = async (i) => {
  i.observePrompt?.(i.systemPrompt, i.userPrompt);
  i.observeLookup?.({ type: "turn", state: "started" });
  i.observeLookup?.({ type: "completed", sourceless: true });
  i.observeLookup?.({ type: "turn", state: "completed" });
  i.observeLookup?.({ type: "end" });
  return evidenceReply(i.userPrompt);
};
it("records a read-only review plan before selection", async () => {
  const { submit, session } = setup();
  const skills = fx.env.project().paths.skillsDir;
  for (const name of ["change-review", "implementation", "regression-test"])
    write(
      path.join(skills, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Review code changes\nlyceum: {reviewers: [fe-member]}\n---\ninspect-${name}`,
    );
  expect(await submit(answer)).toMatchObject({ ok: true });
  const { rows } = readContextCalls(fx.runDir);
  expect(rows[0]?.skill_tasks?.at(-1)?.plan.semantic?.binding).toMatchObject({
    revision: session.root.intent.contract.revision,
    sources: [expect.objectContaining({kind:"request"}),expect.objectContaining({kind:"dispatch"})],
    phase: "review",
    runtime: "codex",
    instanceId: "fe-member",
    taskId: "rev-1",
  });
  expect(rows[0]?.sources).toContainEqual(expect.objectContaining({ id: "skill:change-review", sent: "full" }));
  expect(rows[0]?.skill_expectation?.role).toBe("reviewer");
  expect(rows[0]?.skill_plan?.map((s) => s.id)).toEqual([
    "skill:change-review",
  ]);
});
it("closes the recorded review task only after ledger acceptance", async () => {
  const { submit } = setup();
  expect(await submit(answer)).toMatchObject({ ok: true });
  const { rows } = readContextCalls(fx.runDir);
  expect(rows[0]?.skill_tasks?.[0]?.closed).toBe(true);
  expect(fs.existsSync(path.join(fx.runDir, "intent-boundaries.jsonl"))).toBe(
    true,
  );
});
it("refuses a missing pin before the reviewer runs", async () => {
  const { submit } = setup();
  fs.unlinkSync(path.join(fx.runDir, "intent-1.json"));
  const call = vi.fn(answer);
  expect((await submit(call)).ok).toBe(false);
  expect(call).not.toHaveBeenCalled();
});
it("rejects a read prohibition without invoking or writing a verdict", async () => {
  const { submit } = setup(["read"]);
  const call = vi.fn(answer);
  expect((await submit(call)).ok).toBe(false);
  expect(call).not.toHaveBeenCalled();
  expect(fs.existsSync(fx.ledger)).toBe(false);
});
it("voids a changed pin before committing a verdict or receipt", async () => {
  const { submit } = setup();
  const result = await submit(async (i) => {
    const response = await answer(i);
    fs.writeFileSync(path.join(fx.runDir, "intent-1.json"), "{}");
    return response;
  });
  expect(result.ok).toBe(false);
  expect(fs.existsSync(fx.ledger)).toBe(false);
  expect(fs.existsSync(path.join(fx.runDir, "intent-boundaries.jsonl"))).toBe(
    false,
  );
});
it("leaves the expectation unknown without an authorized reviewer method", async () => {
  const { submit } = setup();
  write(
    path.join(fx.env.project().paths.skillsDir, "change-review", "SKILL.md"),
    "---\nlyceum: {reviewers: [other]}\n---\nprivate-method",
  );
  expect(await submit(answer)).toMatchObject({ ok: true });
  const row = readContextCalls(fx.runDir).rows[0]!;
  expect(row.skill_plan).toBeUndefined();
  expect(row.skill_tasks?.at(-1)?.plan.groups).toMatchObject([{ mode: "unknown" }]);
});

it("blocks a pass when a required review skill never reaches the prompt", async () => {
  const { submit } = setup();
  write(path.join(fx.env.project().paths.skillsDir, "change-review", "SKILL.md"),
    "---\ndescription: Review code changes\nlyceum: {reviewers: [fe-member]}\n---\ncheck the diff");
  const result = await submit(i => answer({ ...i, observePrompt: (system) => i.observePrompt?.(system, "") }));
  expect(result).toMatchObject({ ok: false, skillIssue: "未載入 Skill（必要 Skill 未載入）" });
  expect(fs.existsSync(fx.ledger)).toBe(false);
});

it("refuses a review without a selection receipt before invoking the reviewer", async () => {
  const { submit } = setup();
  script.fault = "selection failure";
  const call = vi.fn(answer);
  const result = await submit(call);
  expect(result).toMatchObject({ ok: false, skillIssue: expect.stringContaining("未載入 Skill（選取失敗，select") });
  expect(call).not.toHaveBeenCalled();
  expect(fs.existsSync(fx.ledger)).toBe(false);
});

it("distinguishes a final insufficient selection from no_match", async () => {
  script.fault = "insufficient";
  const { submit } = setup();
  const call = vi.fn(answer);
  expect(await submit(call)).toMatchObject({ ok: false, skillIssue: "未載入 Skill（必要 Skill 不足）" });
  expect(call).not.toHaveBeenCalled();
});

it("preserves the original structured task through review selection without an inline policy", async () => {
  script.fault = "insufficient";
  const { submit, task } = setup([], false);
  expect(fs.readFileSync(path.join(fx.runDir, "task.md"))).toEqual(Buffer.from(task));
  const call = vi.fn(answer);
  expect(await submit(call)).toMatchObject({ ok: false, skillIssue: "未載入 Skill（必要 Skill 不足）" });
  expect(call).not.toHaveBeenCalled();
  expect(fs.existsSync(fx.ledger)).toBe(false);
});
