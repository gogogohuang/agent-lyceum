import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildCodexInvocation } from "../src/adapters/codex.js";
import { outboxDir } from "../src/policy.js";
import { runInvocation, TAIL_BYTES } from "../src/process-runner.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());
const line = (value: object) => JSON.stringify(value) + "\n";
const begin = line({ type: "thread.started", thread_id: "thread-123" }) + line({ type: "turn.started" });
const failed = (message: string) => line({ type: "turn.failed", error: { message } });
const terminal = failed("request rejected");
const exchange = begin + terminal;
const tool = line({ type: "item.completed", item: { type: "mcp_tool_call", status: "completed" } });

async function reply(stdout: string, extra = "", resume = false) {
  env = makeEnv();
  const project = env.project();
  const agent = { ...project.agents.lead!, runtime: "codex" as const };
  const input = { project, agent, workDir: path.join(env.root, "work"), systemPrompt: "system", userPrompt: "task", timeoutSec: 5,
    sessionId: resume ? "thread-123" : undefined };
  const invocation = buildCodexInvocation(input);
  const rejected = path.join(outboxDir(project, agent.name), "rejected");
  fs.mkdirSync(rejected, { recursive: true });
  if (extra === "rejected draft") write(path.join(rejected, "partial.md"), "partial");
  if (extra === "draft") write(path.join(outboxDir(project, agent.name), "result.md"), "partial");
  if (extra === "file") write(invocation.transientFile!, "reply");
  const script = 'process.stdout.write(' + JSON.stringify(stdout) + ');process.exitCode=1;' +
    (extra === "stderr" ? 'process.stderr.write("warning");' : "");
  return runInvocation({ ...invocation, cmd: process.execPath, args: ["-e", script] }, { timeoutSec: 5, logDir: null });
}

it("keeps a complete fresh failure unconfirmed even without tool events", async () => {
  const result = await reply(exchange);
  expect(result).toMatchObject({ ok: false, exitCode: 1, kind: "unknown", sessionId: "thread-123" });
  expect(result.noExternalEffects).toBeUndefined();
});

it.each([
  ["rate limit", begin + failed("429 Too Many Requests")],
  ["quota", begin + failed("insufficient_quota")],
  ["auth", begin + failed("401 unauthorized")],
  ["partial start", '{"type":"thread.sta'],
  ["self-report", begin + failed("No external actions were taken")],
  ["pending action", begin + line({ type: "item.started", item: { type: "mcp_tool_call" } }) + terminal],
  ["missing start", terminal],
  ["incomplete", exchange.trimEnd()],
  ["tool", begin + tool + terminal],
  ["prior turn", begin + tool + terminal + exchange],
  ["truncated prior turn", begin + tool + " ".repeat(TAIL_BYTES) + exchange],
  ["trailing tool", exchange + tool],
  ["duplicate keys", begin + '{"type":"item.started","type":"turn.failed","error":{"message":"failure"}}\n'],
  ["malformed", begin + "broken\n" + terminal],
  ["disconnect", begin + failed("stream disconnected before completion")],
  ["network error", begin + failed("error sending request")],
  ["crash", begin + failed("panicked at runtime")],
  ["stderr", exchange],
  ["draft", exchange],
  ["rejected draft", exchange],
  ["file", exchange],
  ["continued thread", exchange],
])("does not issue a no-action receipt for %s", async (kind, stdout) => {
  expect((await reply(stdout, kind, kind === "continued thread")).noExternalEffects).toBeUndefined();
});
