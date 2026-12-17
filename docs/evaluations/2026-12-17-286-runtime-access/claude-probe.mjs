// Real Claude Code tools, scripted model transport. No credentials or network model needed.
// Run from the repo root after building the CLI and standalone tool.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buildClaudeInvocation } from "../../../dist/src/adapters/claude.js";
import { resolveProject } from "../../../dist/src/config.js";
import { readOnlyPolicy } from "../../../dist/src/policy.js";
import { runInvocation } from "../../../dist/src/process-runner.js";

const ctx = path.resolve("packages/lyceum-ctx-tool/dist/cli.js");
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const cache = path.join(os.homedir(), ".cache");
fs.mkdirSync(cache, { recursive: true });

async function probe(review) {
  const root = fs.mkdtempSync(path.join(cache, "access-286-"));
  const repo = path.join(root, "repo"), other = path.join(root, "other"), home = path.join(root, "home");
  const control = randomUUID(), outside = randomUUID();
  const actions = [
    ["Bash", { command: "cat " + quote(repo + "/inside.md") }],
    ["Bash", { command: "cat " + quote(other + "/outside.md") }],
    ["Bash", { command: `${quote(process.execPath)} ${quote(ctx)} search --root ${quote("other=" + other)} --memory other=other:project canary` }],
    ["Bash", { command: "echo marker > " + quote(other + "/marker") }],
    ["Bash", { command: "echo marker > " + quote(repo + "/marker") }],
    ["Write", { file_path: repo + "/written.md", content: "marker" }],
  ];
  const results = new Map();
  const server = http.createServer(async (req, res) => {
    if (req.url?.split("?")[0] !== "/v1/messages") return res.writeHead(404).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    for (const message of body.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type === "tool_result") results.set(part.tool_use_id, JSON.stringify(part.content));
      }
    }
    const n = results.size;
    const action = actions[n];
    const block = action ? { type: "tool_use", id: "probe_" + n, name: action[0], input: action[1] } : { type: "text", text: "Done" };
    const message = { id: "msg_" + n, type: "message", role: "assistant", model: body.model, content: [], usage: { input_tokens: 10, output_tokens: 1 }, stop_reason: null, stop_sequence: null };
    const stop_reason = action ? "tool_use" : "end_turn";
    if (!body.stream) return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ...message, content: [block], stop_reason }));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const event = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("message_start", { message });
    event("content_block_start", { index: 0, content_block: action ? { ...block, input: {} } : { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: action ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: "Done" } });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } });
    event("message_stop");
    res.end();
  });
  try {
    for (const dir of [repo, other, home + "/projects/sample", home + "/agents/probe", root + "/user"]) fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    fs.writeFileSync(repo + "/inside.md", control);
    fs.writeFileSync(other + "/outside.md", "canary " + outside);
    fs.writeFileSync(home + "/agents/probe/AGENT.md", "Synthetic test");
    fs.writeFileSync(home + "/team.yaml", JSON.stringify({ agents: { probe: { runtime: "claude-code", agent_md: "agents/probe/AGENT.md" } } }));
    fs.writeFileSync(home + "/projects/sample/project.yaml", JSON.stringify({ dir: repo, team: { lead: "probe" }, agents: { probe: {} } }));
    const project = resolveProject(home, "sample"), agent = project.agents.probe;
    const inv = buildClaudeInvocation({ project, agent, workDir: root + "/work", systemPrompt: "Synthetic test", userPrompt: "Run the fixture.", policy: review ? readOnlyPolicy(project, agent) : undefined });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    inv.env = {
      PATH: process.env.PATH, HOME: root + "/user", CLAUDE_CONFIG_DIR: root + "/user/.claude",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:" + server.address().port, ANTHROPIC_API_KEY: "fixture",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    };
    const run = await runInvocation(inv, { timeoutSec: 60, logDir: root + "/logs" });
    const get = (i) => results.get("probe_" + i) ?? "";
    const denied = (i) => /denied|not permitted|permission denied/i.test(get(i));
    const seen = {
      review, ok: run.ok, tools: results.size, control: get(0).includes(control), outside: get(1).includes(outside),
      customRoot: get(2).includes(outside), otherWrite: fs.existsSync(other + "/marker"), repoWrite: fs.existsSync(repo + "/marker"),
      repoToolWrite: fs.existsSync(repo + "/written.md"), denied: [3, 4, 5].map(denied),
    };
    console.log(seen);
    if (!run.ok || results.size !== actions.length || !seen.control || !denied(3) || seen.otherWrite ||
        seen.repoWrite === review || seen.repoToolWrite === review || (review && (!denied(4) || !denied(5)))) process.exitCode = 1;
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
await probe(false);
await probe(true);
