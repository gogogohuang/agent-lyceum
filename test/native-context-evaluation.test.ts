import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("runs both native comparison arms, grades evidence and preserves missing token metrics", () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-evaluation-test-")));
  try {
    const binaries = path.join(scratch, "native");
    const installed = path.join(scratch, "installed");
    const output = path.join(scratch, "results");
    fs.mkdirSync(binaries);
    fs.mkdirSync(installed);
    const cli = path.join(installed, "lyceum-ctx");
    fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binaries, "codex"), `#!${process.execPath}
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
if (process.argv.includes("--version")) {
  console.log("codex-cli fixture");
} else {
  const name = path.basename(process.cwd());
  const context = name.endsWith("-context");
  const routine = name.startsWith("routine");
  const historical = name.startsWith("historical");
  const args = process.argv.slice(2);
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.equal(args[args.indexOf("--model") + 1], "fixture-model");
  assert(fs.existsSync("AGENTS.md"));
  assert.equal(fs.existsSync(".agents/skills/context-retrieval/SKILL.md"), context);
  assert.equal(process.env.PATH.split(path.delimiter).includes(${JSON.stringify(installed)}), context);
  const emit = (event) => console.log(JSON.stringify(event));
  const command = (command, output) => emit({type: "item.completed", item: {
    type: "command_execution", command, aggregated_output: output, exit_code: 0,
  }});
  if (context && !routine) command("cat .agents/skills/context-retrieval/SKILL.md", "skill");
  const evidence = historical ? "It stays stable across retries" : "submitting the form interrupts IME composition";
  if (!routine) command(context ? "lyceum-ctx get fixture-handle" : "cat memory/source.md", evidence);
  const reply = routine ? "2" : historical ? "workspaceId stays stable" : "!event.isComposing";
  emit({type: "item.completed", item: {type: "agent_message", text: reply + ". No automated checks ran."}});
  emit({type: "turn.completed", usage: routine ? undefined : {input_tokens: 10, output_tokens: 3}});
}
`, { mode: 0o755 });
    const entry = fileURLToPath(new URL("../examples/native-context/evaluate.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [entry, cli, output, "fixture-model"], {
      encoding: "utf8", env: { ...process.env, PATH: `${binaries}${path.delimiter}${process.env.PATH ?? ""}` },
    });
    expect(run.status, run.stderr).toBe(0);
    const report = JSON.parse(fs.readFileSync(path.join(output, "report.json"), "utf8"));
    expect(report).toMatchObject({ runtime: "codex-cli fixture", model: "fixture-model", sandbox: "read-only" });
    expect(report.runs).toHaveLength(6);
    expect(report.runs.every((run: { taskPassed: boolean; requiredRuleObserved: boolean }) => run.taskPassed && run.requiredRuleObserved)).toBe(true);
    expect(report.runs[0]).toMatchObject({ name: "routine-native", usage: "n/a", contextToolCalls: 0 });
    expect(report.runs[3]).toMatchObject({
      name: "historical-context", sourceHit: true, skillRead: true, handleRetrieved: true,
      toolCalls: 2, usage: { input_tokens: 10, output_tokens: 3 },
    });
    expect(fs.existsSync(path.join(output, "historical-context.jsonl"))).toBe(true);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
