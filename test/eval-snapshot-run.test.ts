import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { outboxDir } from "../src/policy.js";
import { readEvalSnapshot } from "../src/eval-snapshot.js";
import { runTeam } from "../src/dispatcher.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { makeEnv, write, FULL_DONE, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const OK = { ok: true, text: "", exitCode: 0, timedOut: false };
const sha = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

describe("eval snapshot at run start", () => {
  it("is written for a new run and left untouched by a resume", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-1");
    const done = (p: typeof project) =>
      write(path.join(outboxDir(p, "lead"), `${Math.random()}.md`), `---\nto: lead\ntype: done\nsubject: bye\noutcome: completed\n---\n\n${FULL_DONE}\n`);
    await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      log: () => {},
      invoker: async (i) => {
        done(i.project);
        return OK;
      },
    });
    const snap = readEvalSnapshot(runDir);
    expect(snap).toBeDefined();
    expect(Object.keys(snap!.agents).sort()).toEqual(Object.keys(project.agents).sort());
    const file = path.join(runDir, "eval-snapshot.json");
    const before = sha(file);

    // The agent's file changes between the start and the resume: the snapshot still describes the start.
    fs.appendFileSync(project.agents[project.lead]!.agentMd, "\nchanged\n");
    await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      log: () => {},
      invoker: async (i) => {
        done(i.project);
        return OK;
      },
    });
    expect(sha(file)).toBe(before);
  });
});
