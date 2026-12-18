import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const dir = path.resolve("docs/evaluations/2026-12-18-235");
const evidence = fs.readFileSync(path.join(dir, "evidence.json"), "utf8");
const skill = fs.readFileSync(path.resolve(dir, "../2026-12-16-282-s2-followup/fixture/skills/verify/verify.mjs"), "utf8");
const privatePath = "/Users/mock/.npm/logs/debug.log";

// Reconstruct only the inputs the collector reads, without accessing real Codex sessions.
function replay(warning = "", extra = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "solo-export-")));
  const write = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  };
  try {
    for (const { sample, run, head, agent, dispatcher, outcome, reason, cliExit } of JSON.parse(evidence)) {
      const project = path.join(root, "home/projects/demo");
      const tree = path.join(project, "worktrees", run, "engineer");
      const record = path.join(project, "runs", run);
      const { passed, output, command, ...check } = dispatcher;
      write(path.join(root, sample + ".head"), head);
      write(path.join(root, sample + ".rc"), cliExit);
      write(path.join(record, "state.json"), {
        run_id: run, solo_agent: "engineer", task_summary: "Acceptance sample " + sample + ".",
        sessions: { engineer: sample }, result_branch: { base: head, head }, outcome, end_reason: reason,
        verify: [{ passed, commands: [{ ...check, ...extra }] }],
      });
      write(path.join(record, "log.jsonl"), { event: "wake", runtime: "codex", ok: true });
      write(path.join(record, check.log), output);
      write(path.join(tree, "check.cjs"), command.slice('node -e "'.length, -1));
      write(path.join(tree, ".agents/skills/verify/verify.mjs"), "console.log('" + agent.marker + "')\n" + skill);
      const { logTail, error: _error, ...stdout } = agent.result;
      write(path.join(tree, ".evidence", agent.artifact), { ...agent.result, logTail: sample === "timeout" ? warning + logTail : logTail, ...extra });
      const item = {
        type: "CommandExecution", command: [agent.command], cwd: pathToFileURL(tree).href, exit_code: agent.exit,
        aggregated_output: agent.marker + "\n" + JSON.stringify({ ...stdout, evidence: ".evidence/" + agent.artifact }),
      };
      write(path.join(root, "sessions", "trace-" + sample + ".jsonl"), [
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-sol" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item } }),
      ].join("\n"));
    }
    return spawnSync("python3", [path.join(dir, "collect.py"), root], { encoding: "utf8", env: { ...process.env, CODEX_HOME: root } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

it("exports the four recorded cases without extra Skill or dispatcher metadata", () => {
  const result = replay("", { debugPath: privatePath });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(JSON.parse(evidence));
});

it("rejects npm warnings before probe without exporting any rows", () => {
  const result = replay("npm warn " + privatePath + "\n");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Unexpected Skill log");
  expect(result.stderr).not.toContain(privatePath);
});
