import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { loadEvalRuns } from "../src/eval-metrics.js";
import { buildTaskReport } from "../src/eval-tasks.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, git, initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

it.each(["fixture", undefined])("pairs single-candidate Solo runs only with recorded model evidence (%s)", async model => {
  env = makeEnv();
  initGitRepo(env.repo);
  const start = git(env.repo, "rev-parse", "HEAD");
  const project = env.project();
  const name = "fe-member";
  Object.assign(project.agents[name]!, { runtime: "codex", model, fallback: [] });
  const arms = ["baseline", "candidate"] as const;
  for (const arm of arms) {
    const runDir = path.join(project.paths.runs, arm);
    await runTeam({
      project,
      runDir,
      soloAgent: name,
      task: prepareTask({ text: "change a", cwd: env.root, runDir }),
      log: () => {},
      invoker: async i => {
        write(path.join(i.workspace!.dir, "src/web/a.txt"), "changed\n");
        write(path.join(outboxDir(i.project, name), "done.md"),
          `---\nto: ${name}\ntype: done\nsubject: done\noutcome: completed\n---\n\n${FULL_DONE}\n`);
        return { ok: true, text: "", exitCode: 0, timedOut: false };
      },
    });
    const state = loadRunState(runDir);
    expect(state.result_branch?.base).toBe(start);
    const log = fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    for (const record of [state.wakes[0], state.last_wake[name], log.find(row => row.event === "wake")]) {
      expect.soft(record.model).toBe(model);
      expect(record).not.toHaveProperty("fallback_from");
    }
  }
  const cases = arms.map(arm => ({
    run: arm, arm, start, case: "change", budget: "20", model: "codex/fixture", source: "test" as const, evidence: "fixture",
  }));
  const report = buildTaskReport({
    ...loadEvalRuns(project.paths.runs, project.lead),
    observations: { v: 1, cases, learning: [] },
  });
  expect(report.comparison.n).toBe(model ? 1 : 0);
});
