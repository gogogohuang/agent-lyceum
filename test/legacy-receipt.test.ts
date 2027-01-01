import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { deliver, listUnread } from "../src/mailbox.js";
import { abandonClaim, attemptOutboxDir, beginAttempt, claimMessages, finishAttempt, mailDir } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { runInvocation } from "../src/process-runner.js";
import { bindRunProject, loadRunState, newRunState, saveRunState } from "../src/run-store.js";
import { prepareAgentWorkspace, snapshotHead } from "../src/worktree.js";
import { initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";

// Exercise checkRunAccess, the default realInvoker and isolatedWake. Only
// substitute the actual processes. Neither a model nor a relay is contacted.
vi.mock("../src/process-runner.js", () => ({ runInvocation: vi.fn() }));
vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, spawnSync(cmd: string, args: string[], options: object) {
    if (cmd !== "/usr/bin/sandbox-exec") return real.spawnSync(cmd, args, options);
    if (args[2] === "/bin/sh" && args[5] === "probe") return { status: 0, stdout: "enforced" };
    if (args.at(-1) !== "--help") throw Error("Unexpected sandbox process");
    return { status: 0, stdout: "--json --ignore-user-config --ignore-rules --output-last-message danger-full-access " +
      "--settings --strict-mcp-config --setting-sources --permission-mode --output-format" };
  } };
});

let env: TestEnv;
afterEach(() => { vi.unstubAllEnvs(); vi.mocked(runInvocation).mockReset(); env?.cleanup(); });

it.runIf(process.platform === "darwin")("T12: pinned isolated Solo resumes two legacy failed attempts with only the intact draft", async () => {
  env = makeEnv();
  initGitRepo(env.repo);
  const prefs = path.join(env.config, "preferences.yaml");
  fs.writeFileSync(prefs, fs.readFileSync(prefs, "utf8").replace(/^# runtime_access: .*/m, "runtime_access: require-read-isolation"));
  const bin = path.join(env.root, "bin");
  fs.mkdirSync(bin);
  for (const tool of ["codex", "claude"]) fs.writeFileSync(path.join(bin, tool), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
  vi.stubEnv("LYCEUM_CODEX_PORT", "43210");
  vi.stubEnv("LYCEUM_CLAUDE_PORT", "43211");
  const project = env.project();
  const agent = "lead";
  project.agents[agent]!.runtime = "codex";
  project.pipeline = { enabled: true, maxReviewRounds: 2, reviewer: "qa-member" };
  project.verify = { max_rejections: 1, cross_runtime: true, bind_task: false, commands: [{ name: "test", run: "true", timeout_sec: 5 }] };
  const run = "legacy-isolated";
  const dir = path.join(project.paths.runs, run);
  const bound = bindRunProject(project, dir, "run");
  prepareAgentWorkspace(project, run, agent, snapshotHead(project, run));
  saveRunState(dir, newRunState({ run_id: run, project: project.name, solo_agent: agent, isolated: true,
    workspace_mode: "worktree", lead_workspace: true, rounds: 2, max_rounds: 5, task_summary: "job" }));
  deliver(bound, { from: "user", to: agent, type: "task", subject: "job", body: "x" });
  const messages = listUnread(bound, agent);
  const failed = (draft: boolean) => {
    const claim = claimMessages(dir, agent, messages);
    const a = beginAttempt(dir, claim.id);
    if (draft) write(path.join(attemptOutboxDir(dir, a.id), "draft.md"),
      "---\ntype: done\noutcome: partial\nsubject: draft\n---\n\n## Result\nKEPT-LEGACY-DRAFT\n");
    const receipt = finishAttempt(dir, a.id, "failed", { error: "failed", parked: draft ? ["draft.md"] : [] });
    expect(receipt).not.toHaveProperty("effect_scope");
    abandonClaim(dir, claim.id);
    return receipt;
  };
  const good = failed(true);
  const bad = failed(false);
  const broken = path.join(mailDir(dir), "claims", bad.claim_id + ".json");
  fs.writeFileSync(broken, "{ broken");
  vi.mocked(runInvocation).mockImplementation(async () => {
    write(path.join(outboxDir(bound, agent), "result.md"),
      "---\ntype: done\noutcome: partial\nsubject: result\n---\n\n## Result\nRecovered draft\n\n## Not done\nImplementation pending\n");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  });
  const resume = loadRunState(dir);
  expect(resume.isolated).toBe(true);
  const log = vi.fn();
  const result = await runTeam({ project, resume, runDir: dir, log });
  expect(log).toHaveBeenCalledWith(expect.stringContaining('"intent":"unknown"'));
  expect(fs.existsSync(path.join(dir, "task.md"))).toBe(false);
  expect(result.endReason, result.failure?.error).toBe("done");
  expect(result.outcome).toBe("partial");
  expect(runInvocation).toHaveBeenCalledTimes(1);
  const [inv] = vi.mocked(runInvocation).mock.calls[0]!;
  expect(inv.cmd).toBe("/usr/bin/sandbox-exec");
  expect(inv.stdin).toContain("KEPT-LEGACY-DRAFT");
  const events = fs.readFileSync(path.join(dir, "log.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(events.filter(e => e.event === "draft_skip")).toMatchObject([
    { path: "mail/claims/" + bad.claim_id + ".json", reason: "metadata_unreadable" },
  ]);
  expect(events.filter(e => e.event === "redo")).toMatchObject([{ prior: [good.id] }]);
  expect(fs.readFileSync(broken, "utf8")).toBe("{ broken");
});
