import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectAgentChanges, integrateAgentChanges, prepareAgentWorkspace, snapshotBase } from "../src/worktree.js";
import { initGitRepo, makeEnv, makeParallel, write, type TestEnv } from "./helpers.js";

// Issue #248: a `git apply` that never finished froze the whole run.
let env: TestEnv;
afterEach(() => {
  vi.unstubAllEnvs();
  env?.cleanup();
});

function changedWorkspace() {
  env = makeEnv();
  initGitRepo(env.repo, { "src/web/a.txt": "a\n" });
  makeParallel(env);
  const project = env.project();
  const ws = prepareAgentWorkspace(project, "run-1", "fe-member", snapshotBase(project, "run-1", 1));
  write(path.join(ws.dir, "src/web/a.txt"), "a changed\n");
  return { project, changes: collectAgentChanges(ws, []) };
}

/** Put a `git` first on PATH that runs `onApply` for `git apply` and is the real git otherwise. */
function fakeGit(onApply: string): void {
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = path.join(env.repo, "..", "fake-bin");
  write(path.join(bin, "git"), `#!/bin/sh\nfor a; do if [ "$a" = apply ]; then ${onApply}; fi; done\nexec ${real} "$@"\n`);
  fs.chmodSync(path.join(bin, "git"), 0o755);
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
}

describe.skipIf(process.platform === "win32")("git calls that could hang", () => {
  it("blocks the integration with a clear reason when git apply does not finish in time", () => {
    const { project, changes } = changedWorkspace();
    fakeGit("exec sleep 30");
    vi.stubEnv("AGENT_LYCEUM_GIT_TIMEOUT_MS", "2000");
    const r = integrateAgentChanges(project, changes);
    expect(r.status).toBe("blocked");
    expect(r).toMatchObject({ reason: expect.stringMatching(/git apply .*did not finish within 2000 ms/) });
    expect(fs.readFileSync(path.join(env.repo, "src/web/a.txt"), "utf8")).toBe("a\n");
  });

  it("gives git its input as a file, so end of input does not depend on a pipe being closed", () => {
    const { project, changes } = changedWorkspace();
    fakeGit('[ -f /dev/stdin ] || { echo "stdin is not a file" >&2; exit 1; }');
    expect(integrateAgentChanges(project, changes)).toMatchObject({ status: "integrated", applied: 1 });
  });
});
