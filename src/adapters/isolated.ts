import fs from "node:fs";
import path from "node:path";
import { checkedTree, isolatedProcess, isolatedTool, isolationScratch } from "../isolation.js";
import { inboxDir, outboxDir, proposalsDir } from "../policy.js";
import { parseProposal, shortIdOf } from "../proposals.js";
import { workspaceRoot } from "../worktree.js";
import { runInvocation } from "../process-runner.js";
import type { Invocation, WakeInput } from "./types.js";

function publish(input: WakeInput, staging: string) {
  const { project, agent } = input;
  const run = project.run!;
  checkedTree(staging);
  for (const kind of ["lessons", "decisions"] as const) {
    const dir = checkedTree(path.join(staging, kind));
    for (const file of fs.readdirSync(dir)) {
      if (!file.startsWith(shortIdOf(run.id) + "-") || !file.endsWith(".md")) throw new Error("Invalid isolated proposal name");
      const proposal = parseProposal(kind, path.join(dir, file));
      if (proposal.problems.length || proposal.status !== "proposed" || proposal.decided || proposal.acceptedAs || proposal.rejectReason || proposal.run !== run.id || proposal.proposedBy !== agent.name) {
        throw new Error("Invalid isolated proposal");
      }
      const dest = path.join(proposalsDir(project), kind);
      fs.mkdirSync(dest, { recursive: true });
      if (fs.realpathSync(dest) !== dest) throw new Error("Unsafe proposal destination");
      fs.copyFileSync(proposal.file, path.join(dest, file), fs.constants.COPYFILE_EXCL);
    }
  }
}

export async function isolatedWake(input: WakeInput, build: (input: WakeInput) => Invocation) {
  const { project, agent, workspace, isolated } = input;
  const review = isolated === "review";
  const run = project.run;
  if (agent.ship || input.classifyOnly || (review ? !input.policy || project.solo !== "call" :
    project.solo !== "run" || !run || run.layout !== "run" || !workspace || workspace.dir !== workspace.root || workspace.root !== workspaceRoot(project, run.id, agent.name))) {
    throw new Error("Launch refused: unsupported isolated wake");
  }
  const repo = checkedTree(review ? project.dir : workspace!.root);
  const tool = isolatedTool(agent.runtime);
  const scratch = isolationScratch();
  try {
    const read: string[] = input.screenshotDir ? [checkedTree(input.screenshotDir)] : [];
    const write: string[] = [];
    const staging = path.join(scratch, "proposals");
    if (!review && run) {
      for (const kind of ["decisions", "lessons"]) fs.mkdirSync(path.join(staging, kind), { recursive: true });
      const followups = path.join(run.dir, "followups");
      if (fs.existsSync(followups)) read.push(checkedTree(followups));
      const out = outboxDir(project, agent.name);
      if (out !== path.join(run.dir, "mail", "outbox", agent.name)) throw new Error("Unexpected isolated outbox");
      write.push(checkedTree(out));
      read.push(checkedTree(inboxDir(project, agent.name)));
      for (const name of fs.readdirSync(run.dir)) {
        if (!/^(task|done-\d+)\.md$/.test(name)) continue;
        const file = path.join(run.dir, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe task input");
        read.push(file);
      }
    }
    const rewrite = (s: string) => review ? s : s.replaceAll(proposalsDir(project), staging);
    const inv = build({ ...input, workDir: scratch, sessionId: undefined,
      systemPrompt: rewrite(input.systemPrompt) + "\nOS isolation is active. Git metadata is unavailable. Use the supplied context and filesystem tools. The dispatcher handles commits. No PR will be opened.",
      userPrompt: rewrite(input.userPrompt) });
    const base = "http://127.0.0.1:" + tool.port;
    // macOS rejects nested sandbox_apply. The one outer sandbox covers the CLI
    // and every child. Never return the inner command to an unwrapped runner.
    const env: NodeJS.ProcessEnv = {};
    if (agent.runtime === "codex") {
      const home = path.join(scratch, "codex");
      fs.mkdirSync(home);
      env.CODEX_HOME = home;
      const mode = inv.args.indexOf("-s");
      if (mode < 0) throw new Error("Unexpected Codex invocation");
      inv.args[mode + 1] = "danger-full-access";
      inv.args.splice(1, 0, "--ignore-user-config", "--ignore-rules", "-c", 'model_provider="relay"',
        "-c", 'model_providers.relay={name="relay",base_url="' + base + '/v1",wire_api="responses"}');
    } else {
      const settings = path.join(scratch, "claude-settings.json");
      const config = JSON.parse(fs.readFileSync(settings, "utf8"));
      config.sandbox = { enabled: false };
      fs.writeFileSync(settings, JSON.stringify(config));
      Object.assign(env, { CLAUDE_CODE_TMPDIR: scratch, CLAUDE_CONFIG_DIR: path.join(scratch, "claude"), ANTHROPIC_BASE_URL: base,
        ANTHROPIC_API_KEY: "relay", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" });
      inv.args.push("--strict-mcp-config", "--setting-sources", "");
    }
    const protectedFiles = workspace ? ["AGENTS.md", "CLAUDE.md"].map(name => path.join(workspace.dir, name)) : [];
    const wrapped = isolatedProcess({ scratch, repo, writable: !review && !input.policy, read, write, tool, protectedFiles, recoveryFile: review ? undefined : input.recoveryFile }, tool.bin, inv.args);
    input.observeSandbox?.(wrapped.applied);
    const result = await runInvocation({ ...inv, ...wrapped, env: { ...wrapped.env, ...env } },
      { timeoutSec: input.timeoutSec, signal: input.signal, logDir: input.logDir ?? path.join(input.workDir, "logs") });
    if (result.ok && !review) publish(input, staging);
    // Each attempt has a new CLI home. Resume uses dispatcher state, never a host session.
    return { ...result, sessionId: undefined };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
