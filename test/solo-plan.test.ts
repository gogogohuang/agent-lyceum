import { resetReviewOnResume } from "../src/run-session.js";
import { afterEach, expect, it } from "vitest";
import { nextReviewStep } from "../src/solo-pipeline.js";

import fs from "node:fs";
import path from "node:path";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { runPipelineReview, type PipelineRunDeps } from "../src/solo-pipeline-run.js";
import { submitReview } from "../src/review-submit.js";
import { loadRunState } from "../src/run-store.js";
import { evidenceReply, makeReviewFixture, reply, type ReviewFixture } from "./review-fixture.js";

it("#543: after npm ci and conditional install false positives, reassess before editing", () => {
  const entries = ["npm-ci", "conditional-ci"].map((head) => ({
    impl_run_id: "preflight",
    head,
    review_id: "review-" + head,
    verdict: "changes_requested" as const,
  }));
  expect(nextReviewStep(entries, { implRunId: "preflight", head: "conditional-ci", maxRounds: 2 }).step).toBe("plan");
});

let f: ReviewFixture;
afterEach(() => f?.env.cleanup());
const change = "changes_requested";
const design = "Classify by evidence. Warn on uncertain installs and block confirmed missing tools.";
function scenario(last: string[], ask = false) {
  f = makeReviewFixture({ task: "Check dependencies before wake. Block only proven missing tools. Do not install." });
  fs.appendFileSync(
    path.join(f.env.config, "projects", "demo", "project.yaml"),
    "solo:\n  pipeline: { enabled: true, reviewer: fe-member }\n",
  );
  f.setState((s) => {
    s.outcome = "completed";
    s.deliveries = ["a".repeat(64)];
  });
  const verdicts = [change, change, ...last];
  const events: string[] = [];
  const actions: string[] = [];
  const issues = ["npm ci && npm test", "conditional npm ci --offline", "missing compiler", "remaining risk"];
  let i = 0;
  const d: PipelineRunDeps = {
    project: "demo",
    home: f.env.home,
    implRunId: f.runId,
    runDir: f.runDir,
    maxRounds: 2,
    reviewer: "fe-member",
    record: (event, data) => {
      if (event === "stage-start") events.push(String(data.stage));
    },
    submit: (o) =>
      submitReview({
        ...o,
        say: () => {},
        invoker: async (input) => evidenceReply(input.userPrompt, verdicts[i], issues[i++]),
      }),
    planInvoker: async (input) => {
      const prompt = input.userPrompt;
      if (
        !["conditional npm ci --offline", "npm ci && npm test", "diff --git", "Block only proven", "commands"].every((t) =>
          prompt.includes(t),
        )
      )
        return reply("missing evidence");
      return reply(
        JSON.stringify({
          originalPlan: "missing",
          basis: "task limits blocking to proven absence",
          decisions: "no install per task",
          design,
          checks: [{ id: "task", diff: "ci special case", tests: "test exited 0, missing conditional coverage" }],
          findings: ["1.1", "1.2", "2.1", "2.2"].map((id, j) => ({
            id,
            status: j === 0 ? "resolved" : "new",
            cause: "design",
            evidence: issues[Math.floor(j / 2)],
          })),
          decision: ask ? "ask" : "adjust",
          authority: ask ? "major" : "confirmed",
          reason: "special cases miss conditional installs",
          next: design,
          affected: ["task"],
          regression: "conditional install and absent compiler",
          risks: "complex shell",
          options: ask ? ["warn", "stop"] : [],
          recommendation: "warn",
        }),
      );
    },
    followup: async (text) => {
      actions.push(text);
      const solution = text.includes(design) ? design : "allow npm ci";
      f.fix("src/web/preflight.txt", solution + (text.includes("missing compiler") ? " compiler" : ""));
      events.push("verify");
      return { ok: true };
    },
  };
  return { d, events, actions, gate: () => gateWithFacts(collectFacts(d)).ok, state: () => loadRunState(d.runDir) };
}

it.each([
  { last: ["pass"], count: 1, pass: true },
  { last: [change, "pass"], count: 2, pass: true },
  { last: [change, change], count: 2, pass: false },
])("#543 reworks the design, verifies each correction, and stops at $last", async ({ last, count, pass }) => {
  const { d, events, actions, gate, state } = scenario(last);
  const result = await runPipelineReview(d);
  expect(result).toMatchObject({ review: pass ? "pass" : "exhausted", rounds: 2 + count, needsHumanReview: !pass });
  expect(events).toEqual(["review", "fix", "verify", "review", "plan", ...last.flatMap(() => ["fix", "verify", "review"])]);
  expect(actions[0]).not.toContain(design);
  expect(actions[1]).toContain(design);
  if (count === 2) expect(actions[2]).toContain("missing compiler");
  expect(state().solo_plans?.[0]?.attempts).toHaveLength(count);
  expect(state().solo_plans?.[0]?.assessment?.originalPlan).toBe("missing");
  expect(gate()).toBe(pass);
  if (pass) {
    f.setState((s) => {
      s.solo_plans![0]!.attempts[0]!.review = "unrelated";
    });
    expect(gate()).toBe(false);
  } else {
    expect(result.reason).toContain("remaining risk");
    await expect(runPipelineReview(d)).rejects.toThrow();
    expect(actions).toHaveLength(3);
  }
});

it("#543 waits for a design decision before writing", async () => {
  const { d, actions, state, gate } = scenario([], true);
  expect((await runPipelineReview(d)).reason).toContain("plan-decision");
  expect(state().solo_plans?.[0]).toMatchObject({
    status: "decision",
    attempts: [],
    assessment: { options: ["warn", "stop"] },
  });
  expect(actions).toHaveLength(1);
  expect(gate()).toBe(false);
});

it("#543 resumes after a verified correction without replaying planning or fixing", async () => {
  const { d, events, state, gate } = scenario(["pass"]);
  const submit = d.submit!;
  let calls = 0;
  await expect(
    runPipelineReview({
      ...d,
      submit: (o) => {
        if (++calls === 3) throw Error("interrupted");
        return submit(o);
      },
    }),
  ).rejects.toThrow("interrupted");
  expect(state().solo_plans?.[0]?.attempts).toHaveLength(1);
  expect(gate()).toBe(false);
  expect((await runPipelineReview(d)).review).toBe("pass");
  expect(events.filter((x) => x === "plan")).toHaveLength(1);
  expect(gate()).toBe(true);
});

it("#543 retains the used attempt when verification fails", async () => {
  const { d, state, gate, events } = scenario([]);
  const fix = d.followup;
  await runPipelineReview({
    ...d,
    followup: async (t) => {
      await fix(t);
      if (t.includes(design)) {
        f.setState((s) => {
          s.verify!.at(-1)!.passed = false;
        });
        return { ok: false, detail: "failed verification" };
      }
      return { ok: true };
    },
  });
  expect(state().solo_plans?.[0]?.attempts).toHaveLength(1);
  expect(events.at(-1)).toBe("verify");
  expect(gate()).toBe(false);
});

it("counts only distinct formal returns in one delivery", () => {
  const row = { impl_run_id: "r", review_id: "one", verdict: "changes_requested" as const, head: "h1", delivery_id: "a" };
  const latest = { ...row, head: "h2", review_id: "two" };
  for (const prior of [
    { ...row, delivery_id: "b" },
    { ...row, impl_run_id: "other" },
    { ...row, verdict: "pass" as const },
    { ...row, review_id: "two" },
    { ...row, head: "h2" },
    { ...row, review_id: undefined },
  ]) {
    expect(nextReviewStep([prior, latest], { implRunId: "r", head: "h2", maxRounds: 2 }).step).not.toBe("plan");
  }
  expect(nextReviewStep([row, latest], { implRunId: "r", head: "h2", maxRounds: 1 }).step).toBe("finish");
});

it("#543 cannot reuse a passing verification or authorize an extra review from a plan alone", async () => {
  const { d, state, gate, actions } = scenario(["pass"]);
  const fix = d.followup;
  const result = await runPipelineReview({
    ...d,
    followup: async (t) => {
      await fix(t);
      if (t.includes(design))
        f.setState((s) => {
          s.verify!.pop();
        });
      return { ok: true };
    },
  });
  expect(result.reason).toContain("verify-stale");
  expect(state().solo_plans?.[0]?.attempts).toHaveLength(1);
  expect(actions).toHaveLength(2);
  expect(gate()).toBe(false);
});

it("#543 holds after a missing independent verdict", async () => {
  const { d, state, gate } = scenario([]);
  const submit = d.submit!;
  const result = await runPipelineReview({
    ...d,
    submit: (o) =>
      state().solo_plans ? submitReview({ ...o, say: () => {}, invoker: async () => reply("timeout") }) : submit(o),
  });
  expect(result.reason).toContain("no-verdict");
  expect(state().solo_plans?.[0]).toMatchObject({ status: "blocked" });
  expect(gate()).toBe(false);
});

it("#543 resumes a persisted plan before reserving the first write", async () => {
  const { d, events, state, gate } = scenario(["pass"]);
  const record = d.record;
  await expect(
    runPipelineReview({
      ...d,
      record: (event, data) => {
        record(event, data);
        if (event === "stage-end" && data.stage === "plan") throw Error("stopped after plan");
      },
    }),
  ).rejects.toThrow("stopped after plan");
  expect(state().solo_plans?.[0]).toMatchObject({ status: "ready", attempts: [] });
  expect(gate()).toBe(false);
  expect((await runPipelineReview(d)).review).toBe("pass");
  expect(events.filter((x) => x === "plan")).toHaveLength(1);
  expect(state().solo_plans?.[0]?.attempts).toHaveLength(1);
});

it("#543 refuses another write when interrupted with a reservation and no new version", async () => {
  const { d, state, gate, actions } = scenario([]);
  const fix = d.followup;
  await expect(
    runPipelineReview({
      ...d,
      followup: async (t) => {
        if (t.includes(design)) throw Error("interrupted");
        return fix(t);
      },
    }),
  ).rejects.toThrow("interrupted");
  expect((await runPipelineReview(d)).reason).toBe("plan-reservation-conflict");
  expect(state().solo_plans?.[0]?.attempts).toHaveLength(1);
  expect(actions).toHaveLength(1);
  expect(gate()).toBe(false);
});

it.each([
  { stop: "cancelled", verdict: "pass", pass: true },
  { stop: "agent_failed", verdict: change, pass: false },
] as const)("#543 resumes interrupted correction 2 after $stop for independent review", async ({ stop, verdict, pass }) => {
  const { d, state, gate, events } = scenario([change, verdict]);
  let pending = "";
  await runPipelineReview({
    ...d,
    followup: async (text) => {
      if (!text.includes("Correction 2/2")) return d.followup(text);
      pending = text;
      f.setState((s) => {
        s.end_reason = stop;
        s.outcome = "partial";
        if (stop === "agent_failed")
          s.quota_resume = { runId: s.run_id, status: "pending", dueAt: new Date().toISOString(), limit: 1 };
      });
      return { ok: false, detail: `the follow-up ended ${stop} with outcome partial` };
    },
  });
  const attempts = state().solo_plans?.[0]?.attempts;
  expect(attempts).toHaveLength(2);
  expect(gate()).toBe(false);
  expect(state()).toMatchObject({ review: "skipped", review_reason: "fix-failed" });
  expect(state().solo_plans?.[0]?.status).toBe("blocked");
  expect(pending).toContain(design);
  expect(pending).toContain("missing compiler");

  // Complete the same pending work, without dispatching another correction.
  f.setState((s) => resetReviewOnResume(s, false));
  expect(state().review).toBeUndefined();
  await d.followup(pending);
  f.setState((s) => {
    s.end_reason = "done";
    s.outcome = "completed";
  });
  expect(gate()).toBe(false);
  expect((await runPipelineReview(d)).review).toBe(pass ? "pass" : "exhausted");
  expect(state().solo_plans?.[0]?.attempts).toEqual(attempts);
  expect(state().solo_plans?.[0]?.status).toBe(pass ? "passed" : "human");
  expect(events).toEqual(["review", "fix", "verify", "review", "plan", "fix", "verify", "review", "fix", "verify", "review"]);
  expect(gate()).toBe(pass);
});

it("#543 keeps a completed second correction with failed verification in human review", async () => {
  const { d, state, gate, events } = scenario([change]);
  await runPipelineReview({
    ...d,
    followup: async (text) => {
      await d.followup(text);
      if (!text.includes("Correction 2/2")) return { ok: true };
      f.setState((s) => {
        s.outcome = "partial";
        s.verify!.at(-1)!.passed = false;
      });
      return { ok: false, detail: "the follow-up ended done with outcome partial" };
    },
  });
  f.setState((s) => resetReviewOnResume(s, false));
  expect(state()).toMatchObject({ review: "skipped", review_reason: "human-review" });
  expect(state().solo_plans?.[0]?.attempts).toHaveLength(2);
  expect(events.at(-1)).toBe("verify");
  expect(gate()).toBe(false);
});
