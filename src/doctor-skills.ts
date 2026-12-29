import fs from "node:fs";
import path from "node:path";
import { resolveCallAgent } from "./call.js";
import type { ResolvedAgent, ResolvedProject } from "./config.js";
import type { DoctorCheck, ProbeOptions } from "./doctor.js";
import { isolatedProcess, isolatedTool, isolationScratch } from "./isolation.js";
import { runInvocation } from "./process-runner.js";
import { executable, loginLaunch } from "./semantic-auth.js";
import { receiptFailure, SemanticFailure } from "./semantic-diagnostic.js";
import { resolveSemanticModel } from "./semantic-invoker.js";
import { keychainLogin, trustedLaunch } from "./semantic-trusted.js";
import { defaultSoloAgent } from "./solo.js";

// Exercise the guard and schema flags without sending a request or reading login data.
async function probe(agent: ResolvedAgent, isolated: boolean, opts: ProbeOptions) {
  const env = opts.env ?? process.env;
  const codex = agent.runtime === "codex";
  resolveSemanticModel(agent.runtime, agent.model);
  const root = isolationScratch();
  try {
    const cwd = path.join(root, "empty");
    const dir = path.join(root, codex ? "codex" : "claude");
    fs.mkdirSync(cwd);
    fs.mkdirSync(dir);
    const cmd = codex ? "codex" : "claude";
    const args = codex ? ["exec", "--help"] : ["--help"];
    const key = codex ? env.CODEX_API_KEY : env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY;
    const tool = isolated ? isolatedTool(agent.runtime) : undefined;
    const launch = tool ? isolatedProcess({ scratch: root, tool }, tool.bin, args)
      : !key && !codex && keychainLogin(env) ? trustedLaunch(root, cmd, args, env)
      : !key ? loginLaunch(codex, root, dir, cmd, args, env)
      : {
          cmd: executable(cmd, env), args,
          env: { HOME: root, TMPDIR: root, PATH: env.PATH, [codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: dir },
        };
    const flags = codex ? ["--output-schema", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--json"]
      : ["--json-schema", "--strict-mcp-config", "--disable-slash-commands", "--tools"];
    const result = await runInvocation({
      cmd: launch.cmd, args: launch.args, env: launch.env, cwd, stdin: "",
      parse: ({ code, stdout, stderr }) => ({
        ok: code === 0 && flags.every(flag => stdout.includes(flag)),
        text: code === 0 ? "missing semantic CLI flags" : receiptFailure(stderr),
      }),
    }, { timeoutSec: (opts.timeoutMs ?? 5000) / 1000, logDir: null });
    return result.ok ? undefined : result.timedOut ? "timeout" : result.text || "launch failed";
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export async function doctorSkills(project: ResolvedProject, opts: ProbeOptions, isolated: boolean, allowed: boolean) {
  const checks: DoctorCheck[] = [];
  const worker = defaultSoloAgent(project) ?? project.lead;
  const reviewer = project.pipeline.reviewer;
  for (const role of ["worker", "reviewer"] as const) {
    const subject = "Skill selection " + role;
    try {
      const agent = role === "worker" ? project.agents[worker]
        : reviewer ? resolveCallAgent(project.home, reviewer, project.name) : undefined;
      if (!agent || !allowed) {
        checks.push({ subject, level: "warn", message: agent ? "runtime access refused" : "not configured" });
        continue;
      }
      const problem = await probe(agent, isolated, opts);
      checks.push({ subject, level: problem ? "warn" : "ok",
        message: agent.runtime + " " + (problem ?? "CLI launch passed. Login and network unknown.") });
    } catch (error) {
      checks.push({ subject, level: "warn", message: error instanceof SemanticFailure ? error.reason : "launch unavailable" });
    }
  }
  return checks;
}
