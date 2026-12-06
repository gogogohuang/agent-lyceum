import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };

describe("solo review run", () => {
  it("wakes the reviewer after a completed done and ends when they pass", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-review");
    const task = prepareTask({ text: "ship the login story", cwd: env.root, runDir });
    const woken: string[] = [];
    let authorPrompt = "";
    const invoker: Invoker = async (i) => {
      woken.push(i.agent.name);
      if (i.agent.name === "fe-member") {
        authorPrompt = i.systemPrompt;
        write(
          path.join(outboxDir(i.project, "fe-member"), "done.md"),
          `---\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}`,
        );
        return OK;
      }
      expect(i.policy).toBeTruthy();
      expect(i.systemPrompt).toContain("reviewing **fe-member**");
      write(
        path.join(outboxDir(i.project, "qa-member"), "verdict.md"),
        `---\nto: fe-member\ntype: reply\nsubject: looks good\nverdict: pass\n---\n\n${withSections("reply", "pass")}\n`,
      );
      return OK;
    };
    const summary = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: () => {} });
    const state = loadRunState(runDir);
    expect(woken).toEqual(["fe-member", "qa-member"]);
    expect(summary.outcome).toBe("completed");
    expect(summary.endReason).toBe("done");
    expect(state.schema_version).toBe(5);
    expect(state.reviews).toEqual([expect.objectContaining({ reviewer: "qa-member", verdict: "pass" })]);
    expect(state.solo_review?.reviewer).toBe("qa-member");
    expect(state.solo_review?.pending_source).toBeUndefined();
    expect(authorPrompt).toContain("working alone");
  });
});
