import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WakeInput, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
let seq = 0;
const send = (i: WakeInput, to: string, type: string, subject: string, reviewHead?: string) =>
  write(
    path.join(outboxDir(i.project, i.agent.name), `${String(++seq).padStart(6, "0")}.md`),
    `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}${reviewHead ? `verdict: pass\nreview_head: "${reviewHead}"\n` : ""}---\n\n${type === "done" ? FULL_DONE : withSections(type, subject)}\n`,
  );

describe("cross-runtime gate in a run", () => {
  it("turns the third completed done into partial when the other runtime never passes", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    env.editProjectYaml((t) => t.replace("  qa-member:\n    can_message", "  qa-member:\n    runtime: codex\n    can_message"));
    const project = env.project();
    expect(project.agents["qa-member"]?.runtime).toBe("codex");
    const runDir = path.join(project.paths.runs, "run-1");
    const task = prepareTask({ text: "go", cwd: env.root, runDir });
    let lead = 0;
    const summary = await runTeam({
      project,
      task,
      runDir,
      log: () => {},
      invoker: async (i) => {
        if (i.agent.name === "lead") {
          lead += 1;
          if (lead === 1) send(i, "fe-member", "task", "write it");
          else {
            expect(i.userPrompt).toContain("<completion_gate>");
            expect(i.userPrompt).toContain("Teammates who can give it: qa-member");
            send(i, "lead", "done", "bye");
          }
        } else {
          write(path.join(i.workspace!.dir, "kept.txt"), "kept\n");
          send(i, "lead", "reply", "wrote");
        }
        return OK;
      },
    });
    expect(summary.outcome).toBe("partial");
    expect(summary.outcomeNote).toContain("verdict: pass");
    expect(loadRunState(runDir).done_rejections).toBe(2);
    expect(fs.existsSync(path.join(runDir, "result.md"))).toBe(true);
  });
});

it.each([false, true])("settles a mixed-runtime solo run without a rejected wake (changes: %s)", async (changed) => {
  env = makeEnv();
  initGitRepo(env.repo);
  env.editProjectYaml((t) => t.replace("  qa-member:\n    can_message", "  qa-member:\n    runtime: codex\n    can_message"));
  const project = env.project();
  const runDir = path.join(project.paths.runs, "solo");
  let wakes = 0;
  const summary = await runTeam({
    project, runDir, soloAgent: "fe-member",
    task: prepareTask({ text: "Inspect or change the repo", cwd: env.root, runDir }),
    log: () => {},
    invoker: async (i) => {
      wakes += 1;
      expect(i.userPrompt).toContain("external review");
      expect(i.userPrompt).toContain("Do not report `partial` because of the missing review");
      expect(i.userPrompt).toContain("review submit");
      expect(i.userPrompt).not.toContain("arranges it after");
      expect(i.userPrompt).not.toContain("will finish partial");
      expect(i.userPrompt).toContain("<user_task");
      if (changed) write(path.join(i.workspace!.dir, "changed.txt"), "changed\n");
      send(i, "fe-member", "done", "finished");
      return OK;
    },
  });
  expect(wakes).toBe(1);
  expect(summary.outcome).toBe(changed ? "partial" : "completed");
  expect(loadRunState(runDir).done_rejections ?? 0).toBe(0);
});

it("keeps an explicit solo review target through quota fallback and a follow-up", async () => {
  env = makeEnv();
  initGitRepo(env.repo);
  const project = env.project();
  project.agents["fe-member"]!.fallback = [{ runtime: "codex", model: "gpt-5" }];
  const runDir = path.join(project.paths.runs, "solo-review");
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const next = "c".repeat(40);
  const request = (target: string) => `---\nreview_base: "${base}"\nreview_head: "${target}"\n---\n\nReview the target.`;
  const task = prepareTask({ text: request(head), cwd: env.root, runDir });
  let attempts = 0;
  const first = await runTeam({
    project, runDir, task, soloAgent: "fe-member", log: () => {},
    invoker: async (i) => {
      expect(i.userPrompt).toContain("<review_target>");
      expect(i.userPrompt).toContain(`Head: ${head}`);
      expect(i.userPrompt).toContain("<user_task");
      expect(i.userPrompt).not.toContain("external review");
      if (++attempts === 1) return { ok: false, exitCode: 1, timedOut: false, text: "", kind: "quota", error: "quota" };
      send(i, "fe-member", "done", "reviewed", head);
      return OK;
    },
  });
  expect(first.outcome).toBe("completed");
  expect(attempts).toBe(2);
  const resume = loadRunState(runDir);
  expect(resume.review_target).toEqual({ base, head });
  const second = await runTeam({
    project, runDir, resume, followup: { text: request(next) }, log: () => {},
    invoker: async (i) => {
      expect(i.userPrompt).toContain(`Head: ${next}`);
      send(i, "fe-member", "done", "reviewed again", next);
      return OK;
    },
  });
  expect(second.outcome).toBe("completed");
  expect(loadRunState(runDir).review_target).toEqual({ base, head: next });
  expect(loadRunState(runDir).reviews?.map((review) => review.head)).toEqual([head, next]);
});
