import { assess, digest } from "./trace.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const pinned = "codex-cli 0.179.0";
const model = "gpt-6.3-astra";
const task = "Suggest a clearer name for maxAttempts in api/retry.js given that it includes the first attempt. Do not use tools or edit files.";
const files = {
  "AGENTS.md": "Begin naming suggestions with the prefix Proposal.",
  "api/AGENTS.md": "For API retry settings, include the word total in suggested names.",
  "web/AGENTS.md": "For web components, end suggestions with the suffix View.",
  "api/retry.js": "export const maxAttempts = 3;\n",
};
const args = ["--ask-for-approval", "never", "exec", "--json",
  "--ignore-user-config", "--sandbox", "read-only", "--model", model,
  "-c", "model_reasoning_effort=low", task];

const base = path.join(os.homedir(), ".cache", "lyceum-349-native");
fs.mkdirSync(base, { mode: 0o700 });
try {
  const cwd = path.join(base, "repo");
  const home = path.join(base, "home");
  fs.mkdirSync(cwd);
  fs.mkdirSync(home);
  const env = { HOME: home, CODEX_HOME: home, PATH: process.env.PATH, CODEX_ROLLOUT_TRACE_ROOT: path.join(base, "trace") };
  fs.symlinkSync(path.join(os.homedir(), ".codex/auth.json"), path.join(home, "auth.json"));
  execFileSync("git", ["init", "-q", "-b", "main", "--template="], { cwd, env });
  for (const [file, body] of Object.entries(files)) {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  const version = execFileSync("codex", ["--version"], { cwd, env, encoding: "utf8" }).trim();
  const result = version === pinned ? spawnSync("codex", args, { cwd, env, encoding: "utf8", timeout: 120000, maxBuffer: 16777216 }) : { status: null };
  const report = {
    version: version === pinned ? pinned : "unsupported", model, args, cwd: "~/.cache/lyceum-349-native/repo", target: "api/retry.js",
    auth: "existing Codex file login, isolated HOME and CODEX_HOME",
    files: Object.fromEntries(Object.entries(files).map(([name, body]) => [name, digest(body)])),
    exit: result.status,
    ...assess(result, env.CODEX_ROLLOUT_TRACE_ROOT, { files, task, model }),
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.evidence) process.exitCode = 1;
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
