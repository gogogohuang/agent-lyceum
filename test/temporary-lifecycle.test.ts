import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { privateDirectory, pendingInvocationCleanup } from "../src/adapters/temporary-lifecycle.js";
import type { WakeInput } from "../src/adapters/types.js";
import { workspaceRoot } from "../src/worktree.js";

let root: string;
afterEach(() => { if (root) fs.rmSync(root, { recursive: true }); });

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
