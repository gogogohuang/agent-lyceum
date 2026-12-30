import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as ownership from "../src/runtime-ownership.js";
import { requestPause } from "../src/run-pause.js";
import { runTeam } from "../src/dispatcher.js";
import { loadRunState } from "../src/run-store.js";
import { git, initGitRepo, makeEnv } from "./helpers.js";

const posix = it.skipIf(process.platform === "win32");
posix("AC1 AC2 blocks resume after SIGKILL until the runtime exits", () => crash("real"), 30000);
posix("AC1 AC2 resume with simulated start and real group", () => crash("controlled"), 30000);
posix("AC5 SIGKILL before owner publication", () => crash("early"), 30000);
posix("AC9 pause survives group exit", () => crash("pause"), 30000);
posix("AC6 surviving writer blocks resume", () => crash("writer"), 30000);

async function crash(mode: "real" | "controlled" | "early" | "pause" | "writer") {
  const env = makeEnv();
  const stop = path.join(env.root, "stop");
  const ready = path.join(env.root, "ready");
  try {
    initGitRepo(env.repo);
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-crash");
    const writer = `
      const fs = require("fs");
      const [, stop, ready, group] = process.argv;
      fs.writeFileSync(ready, group || String(process.pid));
      setInterval(() => {
        if (fs.existsSync(stop)) process.exit();
        fs.appendFileSync(ready + ".writes", ".");
      }, 25);
      setTimeout(() => process.exit(), 15000);
    `;
    const code = mode === "writer" ? `
      const child = require("child_process").spawn(process.execPath,
        ["-e", ${JSON.stringify(writer)}, ...process.argv.slice(1), String(process.pid)], { stdio: "ignore" });
      child.unref();
    ` : writer;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { runTeam } from "./src/dispatcher.ts";
      import { prepareTask } from "./src/task.ts";
      import { privateDirectory } from "./src/adapters/temporary-lifecycle.ts";
      import { spawn } from "node:child_process";
      import fs from "node:fs";
      const [project, runDir, stop, ready, mode, code] = JSON.parse(process.argv[1]);
      const task = prepareTask({ text: "work", cwd: project.dir, runDir });
      const summary = await runTeam({ project, runDir, task, soloAgent: "lead", log: () => {}, invoker: async input => {
        fs.mkdirSync(input.workDir, { recursive: true });
        const tmp = privateDirectory(input, input.workDir, ".invocation-");
        fs.writeFileSync(input.workspace.dir + "/dirty.txt", "preserve");
        const child = spawn(process.execPath, ["-e", code, stop, ready], { detached: true, stdio: "ignore" });
        if (mode === "real") tmp.started(child.pid);
        else if (mode !== "early") tmp.started(child.pid, { group: child.pid, start: "fixture" });
        if (mode === "writer") await new Promise(r => child.once("exit", r));
        while (!fs.existsSync(ready)) await new Promise(r => setTimeout(r, 10));
        process.kill(process.pid, "SIGKILL");
      }}); console.error(summary.failure, summary.endReason);
    `, JSON.stringify([project, runDir, stop, ready, mode, code])], { encoding: "utf8", timeout: 12000 });
    expect(result.signal, String(result.error) + result.stderr).toBe("SIGKILL");
    const pid = fs.readFileSync(ready, "utf8");
    if (mode === "real" && ownership.leader(Number(pid)) === "unknown") {
      const ps = spawnSync("/bin/ps", ["-p", pid, "-o", "pgid=,lstart="], {
        encoding: "utf8", timeout: 2000, env: { LC_ALL: "C", TZ: "UTC" },
      });
      console.warn("Fixture process observation unavailable", ps.error?.message, ps.status, ps.stderr);
    }
    if (mode !== "real") {
      const status = ownership.runtimeStatus;
      vi.spyOn(ownership, "runtimeStatus").mockImplementation((group, start) =>
        status(group, start, () => "absent"));
    }
    if (mode === "pause") requestPause(runDir, loadRunState(runDir));
    const tree = git(env.repo, "worktree", "list", "--porcelain").split("\n")
      .find(line => line.startsWith("worktree ") && line !== "worktree " + env.repo)!.slice(9);
    const snapshot = () => ({
      files: fs.readdirSync(runDir, { recursive: true, encoding: "utf8" }).sort().map(f =>
        [f, fs.lstatSync(path.join(runDir, f)).isFile() && fs.readFileSync(path.join(runDir, f), "base64")]),
      workspace: [fs.statSync(tree).ino, git(tree, "rev-parse", "HEAD"),
        fs.readFileSync(path.join(tree, "dirty.txt"), "utf8"), git(tree, "status", "--porcelain")],
      trees: git(env.repo, "worktree", "list", "--porcelain"),
      branches: git(env.repo, "show-ref"),
    });
    const before = snapshot();
    expect(before.files.some(([name]) => String(name).startsWith("mail/claims/"))).toBe(true);
    expect(before.files.some(([name]) => name === "state.json")).toBe(true);
    const resume = () => runTeam({ project: env.project(), runDir, resume: loadRunState(runDir),
      log: () => {}, invoker: async () => { throw Error("next check"); } });
    const blocked = mode === "early" ? /missing.*owner/ : new RegExp("PID " + pid + ".*wait", "i");
    await expect(resume()).rejects.toThrow(blocked);
    const writes = () => fs.statSync(ready + ".writes", { throwIfNoEntry: false })?.size ?? 0;
    const count = writes();
    await vi.waitFor(() => expect(writes()).toBeGreaterThan(count));
    expect(snapshot()).toEqual(before);
    fs.writeFileSync(stop, "");
    await vi.waitFor(() => expect(() => process.kill(-Number(pid), 0)).toThrow(), { timeout: 3000 });
    if (mode === "pause" || mode === "early") {
      await expect(resume()).rejects.toThrow(mode === "pause" ? /pause request/ : blocked);
      expect(snapshot()).toEqual(before);
    } else await expect(resume()).resolves.toBeDefined();
  } finally {
    fs.writeFileSync(stop, "");
    vi.restoreAllMocks();
    if (fs.existsSync(ready)) {
      const group = Number(fs.readFileSync(ready, "utf8"));
      await vi.waitFor(() => expect(ownership.groupStatus(group)).toBe("stopped"), { timeout: 3000 });
    }
    env.cleanup();
  }
}

it("AC7 PID reuse is unknown without signalling the replacement", () => {
  const probe = vi.fn(() => "running" as const);
  expect(ownership.runtimeStatus(123, "first", () => ({ group: 123, start: "second" }), probe)).toBe("unknown");
  expect(probe).not.toHaveBeenCalled();
  expect(ownership.runtimeStatus(123, "first", () => "unknown", probe)).toBe("unknown");
  expect(probe).not.toHaveBeenCalled();
  expect(ownership.runtimeStatus(123, "first", () => ({ group: 123, start: "first" }), probe)).toBe("running");
});
