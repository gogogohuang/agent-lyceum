import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadRunState } from "../src/run-store.js";
import { initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const tsx = path.join(here, "..", "node_modules", ".bin", "tsx");
const fake = path.join(here, "fixtures", "runtime", "fake-claude.mjs");

let env: TestEnv;
afterEach(() => env?.cleanup());

/** The real CLI with a scripted stand-in for `claude`. */
function setup(script: object) {
  env = makeEnv();
  const bin = path.join(env.root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const scriptFile = path.join(env.root, "script.json");
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  const vars = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_SCRIPT: scriptFile };
  const sync = (args: string[]) => {
    const r = spawnSync(tsx, [cli, "--home", env.home, ...args], { encoding: "utf8", env: vars, stdio: ["ignore", "pipe", "pipe"] });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { sync };
}

describe("run --reviewer", { timeout: 90_000 }, () => {
  it("refuses a reviewer without --agent", () => {
    const t = setup({ calls: [] });
    const r = t.sync(["run", "x", "--reviewer", "qa-member", "-p", "demo"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("`--reviewer` needs `--agent <name>`.");
  });

  it("refuses the same member as agent and reviewer", () => {
    const t = setup({ calls: [] });
    const r = t.sync(["run", "x", "--agent", "fe-member", "--reviewer", "fe-member", "-p", "demo"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("`--reviewer` must name a different member than `--agent`.");
  });

  it("names the members for a stranger, and points a global-only agent to `call`", () => {
    const t = setup({ calls: [] });
    write(path.join(env.home, "agents", "pm", "AGENT.md"), "# pm\n");
    fs.appendFileSync(path.join(env.home, "team.yaml"), "  pm:\n    runtime: claude-code\n    agent_md: agents/pm/AGENT.md\n    memory: { global: agents/pm/memory }\n");
    const none = t.sync(["run", "x", "--agent", "fe-member", "--reviewer", "nobody", "-p", "demo"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain('Agent "nobody" is not a member of project "demo" (members: lead, fe-member, qa-member).');
    const pm = t.sync(["run", "x", "--agent", "fe-member", "--reviewer", "pm", "-p", "demo"]);
    expect(pm.code).toBe(1);
    expect(pm.err).toContain('"pm" is in the global library: use `agent-lyceum call pm` to run it outside the project.');
  });

  it("refuses a project folder that is not a git repo (shared mode) before writing a run", () => {
    const t = setup({ calls: [] });
    const r = t.sync(["run", "x", "--agent", "fe-member", "--reviewer", "qa-member", "-p", "demo"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("`--reviewer` needs a git worktree or the project checkout. This run shares the project folder, so a reviewer's edits cannot be put back.");
    expect(fs.existsSync(env.project().paths.runs) ? fs.readdirSync(env.project().paths.runs) : []).toEqual([]);
  });

  it("warns on the same runtime, still starts, and writes schema_version 5 with the reviewer", () => {
    // Only the implementer is scripted: the reviewer's wake then fails, which ends the run but only after it started.
    const t = setup({ calls: [{ agent: "fe-member", writes: { "a.txt": "x" }, mail: [{ type: "done", subject: "r", outcome: "completed" }] }] });
    initGitRepo(env.repo);
    const r = t.sync(["run", "tidy the form", "--agent", "fe-member", "--reviewer", "qa-member", "-p", "demo"]);
    expect(r.err).toContain("warn   fe-member and qa-member use the same runtime (claude-code). The review still runs.");
    const runs = env.project().paths.runs;
    const [id] = fs.readdirSync(runs);
    const s = loadRunState(path.join(runs, id!));
    expect(s.schema_version).toBe(5);
    expect(s.solo_review?.reviewer).toBe("qa-member");
  });

  it("does not warn and writes no solo_review without --reviewer", () => {
    const t = setup({ calls: [{ agent: "fe-member", mail: [{ type: "done", subject: "r", outcome: "completed" }] }] });
    const r = t.sync(["run", "tidy the form", "--agent", "fe-member", "-p", "demo"]);
    expect(r.err).not.toContain("same runtime");
    const runs = env.project().paths.runs;
    const [id] = fs.readdirSync(runs);
    expect(loadRunState(path.join(runs, id!)).solo_review).toBeUndefined();
  });

  it("a reviewed run that ends partial exits 2 (spec 31.6 #3)", () => {
    // The reviewer never sends a verdict: two reminders, then partial.
    const t = setup({
      calls: [
        { agent: "fe-member", writes: { "a.txt": "x" }, mail: [{ type: "done", subject: "r", outcome: "completed" }] },
        { agent: "qa-member" },
        { agent: "qa-member" },
        { agent: "qa-member" },
      ],
    });
    initGitRepo(env.repo);
    const r = t.sync(["run", "tidy the form", "--agent", "fe-member", "--reviewer", "qa-member", "-p", "demo"]);
    expect(r.code).toBe(2);
    const runs = env.project().paths.runs;
    const [id] = fs.readdirSync(runs);
    expect(loadRunState(path.join(runs, id!)).outcome).toBe("partial");
  });
});
