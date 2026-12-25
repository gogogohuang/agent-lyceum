// #347 AC0. Expected observations are pinned to dc40fae97b1037331e86a18bf085af2caaeec60a.
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Invoker, WakeInput } from "../src/adapters/index.js";
import { callAgent } from "../src/call.js";
import { runTeam } from "../src/dispatcher.js";
import { tidyMemory, tidyStamp } from "../src/memory-tidy.js";
import { outboxDir, recordsDir, writePolicy } from "../src/policy.js";
import { submitReview } from "../src/review-submit.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeMemoryEnv, type TestEnv, write } from "./helpers.js";
import { evidenceReply, makeReviewFixture } from "./review-fixture.js";

const task = "Check quartzsync retry policy PR #347";
const ok = { ok: true, text: "checked", exitCode: 0, timedOut: false };
const quiet = () => {};
let env: TestEnv;
afterEach(() => env?.cleanup());

function capture(inputs: WakeInput[], respond: Invoker = async () => ok): Invoker {
  return async input => {
    inputs.push(input);
    return respond(input);
  };
}

function prompt(inputs: WakeInput[]) {
  expect(inputs).toHaveLength(1);
  const input = inputs[0]!;
  const text = input.systemPrompt + "\n" + input.userPrompt;
  expect(text).not.toContain("DENIED_QUARTZ");
  return text;
}

for (const flow of ["solo", "team", "resume"] as const) {
  for (const budget of [0, 4096]) {
    it(`${flow} keeps rules and scopes optional references at ${budget} bytes`, async () => {
      env = makeMemoryEnv();
      env.editProjectYaml(t => t.replace("wake_timeout_sec: 600",
        `wake_timeout_sec: 600\n  context_providers: [task_references]\n  max_optional_bytes: ${budget}`));
      const project = env.project();
      const runDir = path.join(project.paths.runs, "context-compat");
      const agent = project.agents.lead!;
      const rules = path.join(project.paths.shared, "common/COMMON.md");
      write(rules, "COMMON_QUARTZ");
      write(agent.agentMd, "ROLE_QUARTZ");
      write(project.agents["fe-member"]!.agentMd, "DENIED_QUARTZ");
      const inputs: WakeInput[] = [];
      const invoker = capture(inputs, async i => {
        write(path.join(outboxDir(i.project, i.agent.name), "done.md"),
          `---\nto: lead\ntype: done\nsubject: checked\noutcome: completed\n---\n\n${FULL_DONE}`);
        return ok;
      });
      const options = { project, runDir, invoker, log: quiet };
      const first = await runTeam({ ...options, soloAgent: flow === "solo" ? "lead" : undefined,
        task: prepareTask({ text: task, cwd: env.root, runDir }) });
      expect(first.endReason).toBe("done");
      if (flow === "resume") {
        write(rules, "UPDATED_QUARTZ");
        inputs.length = 0;
        const next = await runTeam({ ...options, resume: loadRunState(runDir), followup: { text: task } });
        expect(next.endReason).toBe("done");
      }
      const text = prompt(inputs);
      expect(text).toContain(task);
      expect(text).toContain("ROLE_QUARTZ");
      expect(text).toContain(flow === "resume" ? "UPDATED_QUARTZ" : "COMMON_QUARTZ");
      expect(text.includes("COMMON_QUARTZ")).toBe(flow !== "resume");
      expect(text.includes("task_references: PR #347")).toBe(budget > 0);
      const i = inputs[0]!;
      const policy = i.policy ?? writePolicy(i.project, i.agent);
      expect(policy.allowDirs.includes(recordsDir(i.project))).toBe(flow !== "solo");
      expect(policy.allowDirs).toContain(outboxDir(i.project, "lead"));

      // A removed optional file must not survive a resume in cached prompt text.
      if (flow === "resume") {
        fs.unlinkSync(rules);
        inputs.length = 0;
        const last = await runTeam({ ...options, resume: loadRunState(runDir), followup: { text: task } });
        expect(last.endReason).toBe("done");
        expect(prompt(inputs)).toContain("ROLE_QUARTZ");
        expect(prompt(inputs)).not.toMatch(/COMMON_QUARTZ|UPDATED_QUARTZ/);
      }
    });
  }
}

it("call needs its global role, no project rules or writable paths", async () => {
  env = makeMemoryEnv();
  const inputs: WakeInput[] = [];
  const file = path.join(env.config, "agents/fe-member/AGENT.md");
  write(file, "ROLE_QUARTZ");
  write(path.join(env.project().paths.shared, "common/COMMON.md"), "DENIED_QUARTZ");
  const options = { home: env.home, dir: env.repo, agent: "fe-member", task, readOnly: true, say: quiet, invoker: capture(inputs) };
  expect((await callAgent(options)).ok).toBe(true);
  expect(prompt(inputs)).toContain(task);
  expect(prompt(inputs)).toContain("ROLE_QUARTZ");
  expect(inputs[0]!.policy).toMatchObject({ allowDirs: [], allowFiles: [] });
  fs.unlinkSync(file);
  await expect(callAgent(options)).rejects.toThrow(/AGENT.md/);
  expect(inputs).toHaveLength(1);
});

it("review pins evidence and excludes implementation-only instructions", async () => {
  const fx = makeReviewFixture({ task });
  env = fx.env;
  write(path.join(fx.runDir, "plan.json"), "DENIED_QUARTZ");
  const inputs: WakeInput[] = [];
  const result = await submitReview({ home: fs.realpathSync(env.home), project: "demo", implRunId: fx.runId,
    reviewer: "fe-member", say: quiet, invoker: capture(inputs, async i => evidenceReply(i.userPrompt, "pass")) });
  expect(prompt(inputs)).toContain(task);
  expect(prompt(inputs)).toContain(fx.head);
  expect(inputs[0]!.policy).toMatchObject({ allowDirs: [], allowFiles: [] });
  expect(result).toMatchObject({ ok: true, entry: { head: fx.head, base: fx.base, verdict: "pass", input_digest: expect.any(String) } });
});

it("tidy skips empty memory and retains both sides even at zero optional budget", async () => {
  env = makeMemoryEnv();
  env.editProjectYaml(t => t.replace("wake_timeout_sec: 600", "wake_timeout_sec: 600\n  max_optional_bytes: 0"));
  const project = env.project();
  const dir = project.agents["fe-member"]!.memory.project!;
  const now = () => new Date("2026-12-18T00:00:00Z");
  const inputs: WakeInput[] = [];
  const options = { project, layer: "project" as const, agent: "fe-member", now, say: quiet,
    invoker: capture(inputs, async () => {
      write(path.join(dir, ".archive", tidyStamp(now()), "tidy-report.md"), "Retained conflict");
      return ok;
    }) };
  expect(await tidyMemory(options)).toMatchObject([{ status: "skipped" }]);
  expect(inputs).toHaveLength(0);
  write(path.join(dir, "MEMORY.md"), task);
  write(path.join(project.agents.lead!.memory.project!, "MEMORY.md"), "DENIED_QUARTZ");
  const notes = { "allow.md": "Retry on timeout", "deny.md": "Never retry on timeout" };
  for (const [file, body] of Object.entries(notes)) write(path.join(dir, file), body);
  expect(await tidyMemory(options)).toMatchObject([{ status: "tidied" }]);
  expect(prompt(inputs)).toContain(task);
  expect(inputs[0]!.policy?.allowDirs).toEqual([dir]);
  for (const [file, body] of Object.entries(notes)) {
    expect(prompt(inputs)).toContain(file);
    expect(fs.readFileSync(path.join(dir, file), "utf8")).toBe(body);
  }
});
