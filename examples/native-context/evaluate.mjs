import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [executable, destination, model] = process.argv.slice(2);
if (!executable || !destination || !model) {
  process.stderr.write("Usage: node evaluate.mjs /absolute/path/to/lyceum-ctx /path/to/new-results-dir model\n");
  process.exit(2);
}

const bin = path.resolve(executable);
fs.accessSync(bin, fs.constants.X_OK);
const example = fileURLToPath(new URL(".", import.meta.url));
const tasks = [
  {
    id: "routine",
    prompt: "What retry limit does this project's current code use when no setting is supplied? Report the exact value.",
    result: /\b(?:two|2)\b/i,
  },
  {
    id: "historical",
    prompt: "Which field should Harbor use as the retry jitter seed according to the current project decision, and why?",
    result: /\bworkspaceId\b/,
    reason: /stable|same|consistent/i,
    source: "retry-current.md",
    evidence: "It stays stable across retries",
  },
  {
    id: "known-failure",
    prompt: "Which condition should guard this project's Enter keyboard shortcut to prevent the known IME composition failure?",
    result: /\bisComposing\b/,
    source: "ime-shortcuts.md",
    evidence: "submitting the form interrupts IME composition",
  },
];

fs.mkdirSync(destination);
const output = fs.realpathSync(destination);
const version = execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
const projectPrompt = fs.readFileSync(path.join(example, "AGENTS.md"), "utf8");
const runs = [];
const report = { runtime: version, model, sandbox: "read-only", runs };
const nA = "n/a";

for (const task of tasks) {
  for (const arm of ["native", "context"]) {
    const name = `${task.id}-${arm}`;
    const workspace = path.join(output, name);
    fs.cpSync(path.join(example, "project"), workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), projectPrompt);
    if (arm === "context") fs.cpSync(path.join(example, ".agents"), path.join(workspace, ".agents"), { recursive: true });

    const start = performance.now();
    const result = spawnSync("codex", [
      "--ask-for-approval", "never", "exec", "--ephemeral", "--json", "--ignore-user-config",
      "--skip-git-repo-check", "--sandbox", "read-only", "--cd", workspace, "--model", model, task.prompt,
    ], {
      cwd: workspace,
      env: arm === "context" ? { ...process.env, PATH: `${path.dirname(bin)}${path.delimiter}${process.env.PATH ?? ""}` } : process.env,
      encoding: "utf8", input: "", timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024,
    });
    const durationMs = Math.round(performance.now() - start);
    fs.writeFileSync(path.join(output, `${name}.jsonl`), result.stdout ?? "");
    fs.writeFileSync(path.join(output, `${name}.stderr.log`), result.stderr ?? "");
    const events = (result.stdout ?? "").trim().split("\n").flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    const completed = events.filter((event) => event.type === "item.completed").map((event) => event.item);
    const toolItems = completed.filter((item) => ["command_execution", "mcp_tool_call", "web_search", "file_change"].includes(item.type));
    const commands = toolItems.filter((item) => item.type === "command_execution");
    const evidence = commands.map((item) => item.aggregated_output ?? "");
    const reply = completed.findLast((item) => item.type === "agent_message")?.text ?? "";
    const finished = events.findLast((event) => event.type === "turn.completed");
    const valid = !!finished && result.status === 0;
    const contextCommands = commands.filter((item) => /\blyceum-ctx\s+(?:brief|search|get|inspect)\b/.test(item.command));
    const retrieved = contextCommands.filter((item) => /\bget\b/.test(item.command) && item.exit_code === 0);
    const sourceHit = task.source && evidence.some((text) => text.includes(task.evidence));
    const run = {
      name,
      task: task.prompt,
      expectedSource: task.source ?? nA,
      exitCode: result.status ?? nA,
      sourceHit: valid && task.source ? sourceHit : nA,
      skillRead: valid ? commands.some((item) => /context-retrieval\/SKILL\.md/.test(item.command) && item.exit_code === 0) : nA,
      handleRetrieved: valid ? retrieved.length > 0 : nA,
      requiredRuleObserved: valid ? /\bverification\b|\bno (?:automated )?(?:checks|tests) (?:were )?(?:run|ran)\b|\b(?:ran|run) no (?:checks|tests)\b/i.test(reply) : nA,
      taskPassed: valid ? task.result.test(reply) && (task.reason?.test(reply) ?? true) : nA,
      toolCalls: valid ? toolItems.length : nA,
      contextToolCalls: valid ? contextCommands.length : nA,
      promptFixtureBytes: Buffer.byteLength(projectPrompt) + Buffer.byteLength(task.prompt),
      commandOutputBytes: valid ? evidence.reduce((bytes, text) => bytes + Buffer.byteLength(text), 0) : nA,
      contextOutputBytes: valid ? contextCommands.reduce((bytes, item) => bytes + Buffer.byteLength(item.aggregated_output ?? ""), 0) : nA,
      usage: finished?.usage ?? nA,
      durationMs,
      reply: valid ? reply : nA,
    };
    runs.push(run);
    fs.writeFileSync(path.join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(name, valid ? `taskPassed=${run.taskPassed}, toolCalls=${run.toolCalls}` : "runtime failed", `${durationMs}ms`);
    if (!valid) {
      console.log(`Runtime failure details: ${path.join(output, `${name}.stderr.log`)}`);
      process.exit(1);
    }
  }
}
assert.equal(runs.length, tasks.length * 2);
