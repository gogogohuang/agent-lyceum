import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { assertRuntimeStopped, privateDirectory, pendingInvocationCleanup } from "../src/adapters/temporary-lifecycle.js";
import type { WakeInput } from "../src/adapters/types.js";
import { workspaceRoot } from "../src/worktree.js";
import * as ownership from "../src/runtime-ownership.js";
import { requestPause } from "../src/run-pause.js";
import { runTeam } from "../src/dispatcher.js";
import { loadRunState } from "../src/run-store.js";
import { git, initGitRepo, makeEnv } from "./helpers.js";

let root = "";
afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true });
  root = "";
});

function fixture() {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "invocation-test-")));
  const home = path.join(root, "data");
  const projectRoot = path.join(home, "projects", "example");
  const dir = path.join(projectRoot, "runs", "demo");
  const workDir = path.join(dir, "agents", "writer");
  const input = {
    project: { name: "example", home, dir: path.join(root, "repo"), paths: { root: projectRoot },
      run: { id: "demo", dir, layout: "run" }, agents: { writer: {} } },
    agent: { name: "writer" }, workDir,
  } as unknown as WakeInput;
  const workspace = workspaceRoot(input.project, "demo", "writer");
  for (const d of [workspace, workDir]) fs.mkdirSync(d, { recursive: true });
  return { input, workspace };
}

it("leaves active and unrecorded directories alone, then closes only its own", () => {
  const { input, workspace } = fixture();
  const keep = fs.mkdtempSync(path.join(workspace, ".lyceum-tmp-"));
  const temp = privateDirectory(input, workspace, ".lyceum-tmp-");
  temp.started(process.pid);
  pendingInvocationCleanup(input.project);
  expect(fs.existsSync(temp.dir)).toBe(true);
  temp.close();
  expect(fs.existsSync(temp.dir)).toBe(false);
  expect(fs.existsSync(keep)).toBe(true);
});

it.skipIf(process.platform === "win32")("reports pending writer and control directories even after the child group exits", () => {
  const { input, workspace } = fixture();
  expect(spawnSync("git", ["init", "-q", input.project.dir]).status).toBe(0);
  const keep = fs.mkdtempSync(path.join(workspace, ".lyceum-tmp-"));
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { privateDirectory } from "./src/adapters/temporary-lifecycle.ts";
    import fs from "node:fs";
    import { spawnSync } from "node:child_process";
    const input = JSON.parse(process.argv[1]);
    const group = spawnSync(process.execPath, ["-e", ""], { detached: true }).pid;
    for (const d of [privateDirectory(input, input.workDir, ".invocation-"),
                     privateDirectory(input, process.argv[2], ".lyceum-tmp-")]) {
      d.started(group);
      fs.writeFileSync(d.dir + "/buffer", "ordinary temporary data");
    }
    process.exit(17);
  `, JSON.stringify(input), workspace], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(17);
  expect(fs.readdirSync(workspace)).toHaveLength(2);
  expect(fs.readdirSync(input.workDir)).toHaveLength(1);
  for (let i = 0; i < 2; i++) {
    expect(pendingInvocationCleanup(input.project)).toBe(2);
    expect(fs.existsSync(keep)).toBe(true);
    for (const parent of [workspace, input.workDir]) {
      const dirs = fs.readdirSync(parent).filter(name => name !== path.basename(keep));
      expect(dirs).toHaveLength(1);
      expect(fs.readFileSync(path.join(parent, dirs[0]!, "buffer"), "utf8")).toBe("ordinary temporary data");
    }
  }
});

it.skipIf(process.platform === "win32")("keeps interrupted allocations but closes unexposed ones", () => {
  const { input, workspace } = fixture();
  const fresh = privateDirectory(input, workspace, ".lyceum-tmp-");
  fresh.close(true);
  expect(fs.existsSync(fresh.dir)).toBe(false);
  const active = privateDirectory(input, workspace, ".lyceum-tmp-");
  active.started(process.pid);
  expect(active.close(true)).toBe("pending");
  expect(fs.existsSync(active.dir)).toBe(true);
  expect(pendingInvocationCleanup(input.project)).toBe(1);
});

for (const prefix of [".invocation-", ".lyceum-tmp-"] as const) {
  it.skipIf(process.platform === "win32").each(["unwritable", "lost", "intact"])(
    `reports ${prefix} once with a %s owner receipt`, (condition) => {
      const { input, workspace } = fixture();
      const parent = prefix === ".invocation-" ? input.workDir : workspace;
      const receipts = path.join(input.project.paths.root, "invocation-receipts");
      const temp = privateDirectory(input, parent, prefix);
      const buffer = path.join(temp.dir, "buffer");
      fs.writeFileSync(buffer, "retain");
      if (condition === "unwritable") fs.writeFileSync(receipts, "unrelated file");
      temp.started(process.pid);
      if (condition === "unwritable") {
        expect(fs.readFileSync(receipts, "utf8")).toBe("unrelated file");
        fs.unlinkSync(receipts); // restore access before the restart check
      } else {
        const owner = path.join(receipts, fs.readdirSync(receipts)[0]!, path.basename(temp.dir) + ".owner");
        expect(fs.existsSync(owner)).toBe(true);
        if (condition === "lost") fs.unlinkSync(owner);
      }
      expect(temp.close(true)).toBe("pending");
      const restored = JSON.parse(JSON.stringify(input.project));
      expect(pendingInvocationCleanup(restored)).toBe(1);
      expect(pendingInvocationCleanup(restored)).toBe(1);
      restored.run.id = "another";
      restored.run.dir = path.join(restored.paths.root, "runs", "another");
      expect(pendingInvocationCleanup(restored)).toBe(0);
      expect(fs.readFileSync(buffer, "utf8")).toBe("retain");
    },
  );

  it.skipIf(process.platform === "win32")(`clears ${prefix} after normal close even with no owner`, () => {
    const { input, workspace } = fixture();
    const parent = prefix === ".invocation-" ? input.workDir : workspace;
    const unknown = fs.mkdtempSync(path.join(parent, prefix));
    const temp = privateDirectory(input, parent, prefix);
    temp.started(process.pid);
    const receipts = path.join(input.project.paths.root, "invocation-receipts");
    fs.unlinkSync(path.join(receipts, fs.readdirSync(receipts)[0]!, path.basename(temp.dir) + ".owner"));
    temp.close();
    expect(fs.existsSync(temp.dir)).toBe(false);
    expect(fs.existsSync(unknown)).toBe(true);
    expect(pendingInvocationCleanup(input.project)).toBe(0);
  });
}

it.skipIf(process.platform === "win32")("stops before exposure when the allocation cannot be registered", () => {
  const { input, workspace } = fixture();
  const store = path.join(input.project.paths.root, "invocation-allocations");
  fs.symlinkSync(workspace, store);
  expect(() => privateDirectory(input, input.workDir, ".invocation-")).toThrow();
  expect(fs.readdirSync(input.workDir)).toEqual([]);
  expect(fs.readdirSync(workspace)).toEqual([]);
  expect(fs.lstatSync(store).isSymbolicLink()).toBe(true);
});

it.skipIf(process.platform === "win32")("counts a legacy owner alone and leaves its files unchanged", () => {
  const { input } = fixture();
  const temp = privateDirectory(input, input.workDir, ".invocation-");
  temp.started(process.pid);
  const store = path.join(input.project.paths.root, "invocation-allocations");
  fs.unlinkSync(path.join(store, fs.readdirSync(store)[0]!, path.basename(temp.dir) + ".pending"));
  const receipts = path.join(input.project.paths.root, "invocation-receipts");
  const marker = path.join(receipts, fs.readdirSync(receipts)[0]!, path.basename(temp.dir) + ".owner");
  const original = fs.readFileSync(marker);
  expect(pendingInvocationCleanup(input.project)).toBe(1);
  expect(fs.readFileSync(marker)).toEqual(original);
  expect(fs.existsSync(temp.dir)).toBe(true);
});

it.skipIf(process.platform === "win32")("does not remove a substituted allocation on normal close", () => {
  const { input } = fixture();
  const temp = privateDirectory(input, input.workDir, ".invocation-");
  temp.started(process.pid);
  const store = path.join(input.project.paths.root, "invocation-allocations");
  const marker = path.join(store, fs.readdirSync(store)[0]!, path.basename(temp.dir) + ".pending");
  fs.writeFileSync(marker, "unrelated");
  temp.close();
  expect(fs.readFileSync(marker, "utf8")).toBe("unrelated");
  expect(pendingInvocationCleanup(input.project)).toBe(1);
});

it.skipIf(process.platform === "win32").each([
  "legacy", "missing start", "missing owner", "missing both", "corrupt", "symlink", "hard link", "bad stop",
])("AC5 AC8 refuses %s and retains control files", mode => {
  const { input } = fixture();
  const temp = privateDirectory(input, input.workDir, ".invocation-");
  temp.started(123, mode === "missing start" ? "unknown" : { group: 123, start: "fixture" });
  const marker = (store: string, suffix: string) => {
    const base = path.join(input.project.paths.root, store);
    return path.join(base, fs.readdirSync(base)[0]!, path.basename(temp.dir) + suffix);
  };
  const owner = marker("invocation-receipts", ".owner");
  const original = fs.readFileSync(owner, "utf8");
  if (mode === "legacy") {
    const { dir, id, receipt, parent, group } = JSON.parse(original);
    fs.writeFileSync(owner, JSON.stringify({ dir, id, receipt, parent, group }));
  }
  if (mode === "corrupt") fs.writeFileSync(owner, original.replace('"group":123', '"group":456'));
  if (mode === "missing owner" || mode === "missing both") fs.unlinkSync(owner);
  if (mode === "missing both") fs.unlinkSync(marker("invocation-allocations", ".pending"));
  if (mode === "symlink") {
    fs.renameSync(owner, path.join(root, "other"));
    fs.symlinkSync(path.join(root, "other"), owner);
  }
  if (mode === "hard link") fs.linkSync(owner, path.join(root, "other"));
  if (mode === "bad stop") fs.writeFileSync(owner + ".stopped", "{");
  fs.writeFileSync(path.join(temp.dir, "buffer"), "retain");
  expect(() => assertRuntimeStopped(input.project)).toThrow(/Cannot confirm runtime stopped/);
  expect(fs.readFileSync(path.join(temp.dir, "buffer"), "utf8")).toBe("retain");
});

it.skipIf(process.platform === "win32").each([true, false])(
  "AC3 AC4 AC10 verifies a bound stop receipt (normal=%s) and rejects replacement", normal => {
    const { input } = fixture();
    const temp = privateDirectory(input, input.workDir, ".invocation-");
    temp.started(123, { group: 123, start: "fixture" });
    temp.stopped(normal);
    temp.close(!normal);
    expect(() => assertRuntimeStopped(input.project)).not.toThrow();
    expect(pendingInvocationCleanup(input.project)).toBe(normal ? 0 : 1);
    const root = path.join(input.project.paths.root, "invocation-receipts");
    const stop = path.join(root, fs.readdirSync(root)[0]!, path.basename(temp.dir) + ".owner.stopped");
    fs.writeFileSync(stop, fs.readFileSync(stop, "utf8").replace(String(normal), String(!normal)));
    expect(() => assertRuntimeStopped(input.project)).toThrow(/invalid stop/);
  },
);

it.skipIf(process.platform === "win32")("keeps closed in-process scratch pending without blocking resume", () => {
  const { input, workspace } = fixture();
  const temp = privateDirectory(input, workspace, ".lyceum-tmp-");
  temp.started(process.pid);
  expect(() => assertRuntimeStopped(input.project)).toThrow();
  expect(temp.close(true)).toBe("pending");
  expect(pendingInvocationCleanup(input.project)).toBe(1);
  expect(() => assertRuntimeStopped(input.project)).not.toThrow();
  const files = fs.readdirSync(path.join(input.project.paths.root, "invocation-receipts"), { recursive: true, encoding: "utf8" });
  expect(files.some(f => f.endsWith(".stopped"))).toBe(false);
  const external = privateDirectory(input, workspace, ".lyceum-tmp-");
  external.started(123, "unknown");
  external.close(true);
  expect(() => assertRuntimeStopped(input.project)).toThrow(/missing runtime start/);
});

it.skipIf(process.platform === "win32")("validates receipts under an aliased ancestor of Data", () => {
  const { input } = fixture();
  const alias = path.join(root, "alias");
  fs.symlinkSync(root, alias);
  const aliased: WakeInput = JSON.parse(JSON.stringify(input).replaceAll(root, alias));
  const temp = privateDirectory(aliased, input.workDir, ".invocation-");
  temp.started(123, { group: 123, start: "fixture" });
  temp.stopped(true);
  temp.close();
  expect(() => assertRuntimeStopped(aliased.project)).not.toThrow();
});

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
