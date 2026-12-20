import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assess, digest } from "../349-codex/trace.mjs";

const baseline = JSON.parse(fs.readFileSync(new URL("../349-codex/evidence.json", import.meta.url)));
const { version, model, args } = baseline;
const base = path.join(os.homedir(), ".cache", "lyceum-349-native");
const cwd = path.join(base, "repo");
const home = path.join(base, "home");
const cli = fs.realpathSync(process.argv[2]);
const threads = new Set([baseline.evidence.threadSha256]);

function trial(name, arm) {
  const control = name === "root";
  const target = control ? "retry.js" : baseline.target;
  const task = name === "ambiguous" ? "Compare api/retry.js and web/retry.js."
    : args.at(-1).replace(baseline.target, target);
  const files = {
    "AGENTS.md": "Begin naming suggestions with the prefix Proposal.",
    ...(!control && name !== "missing" && {
      "api/AGENTS.md": "For API retry settings, include the word total in suggested names.",
    }),
    "web/AGENTS.md": "For web components, end suggestions with the suffix View.",
    [target]: "export const maxAttempts = 3;\n",
  };
  const hashes = Object.fromEntries(Object.entries(files).map(([key, body]) => [key, digest(body)]));
  if (name === "target") assert.deepEqual(hashes, baseline.files);
  const env = { HOME: home, CODEX_HOME: home, PATH: process.env.PATH,
    CODEX_ROLLOUT_TRACE_ROOT: path.join(base, "trace") };
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  fs.symlinkSync(path.join(os.homedir(), ".codex/auth.json"), path.join(home, "auth.json"));
  execFileSync("git", ["init", "-q", "-b", "main", "--template="], { cwd, env });
  for (const [file, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), body);
  }
  assert(execFileSync("codex", ["--version"], { cwd, env, encoding: "utf8" }).trim() === version);
  // Both arms pass through the same test-only launcher. Only exec gets AC5 flags.
  fs.writeFileSync(path.join(base, "codex"), `#!/bin/sh
PATH="\${PATH#*:}"
export PATH
echo invoked >> "$HOME/calls"
if [ "$1" = "--version" ]; then exec codex --version; fi
[ "$1" = exec ] && [ "$2" = --json ] && [ "$3" = --model ] && [ "$4" = ${model} ] && [ "$#" = 5 ] || exit 2
echo started >> "$HOME/starts"
exec codex --ask-for-approval never exec --json --ignore-user-config --sandbox read-only --model "$4" -c model_reasoning_effort=low "$5"
`, { mode: 0o700 });
  env.PATH = base + ":" + env.PATH;
  const wrapped = arm === "B";
  const result = spawnSync(wrapped ? cli : "codex", wrapped ? ["run", task] :
    ["exec", "--json", "--model", model, task], { cwd, env, encoding: "utf8", timeout: 120000, maxBuffer: 16777216 });
  const count = file => fs.existsSync(path.join(home, file))
    ? fs.readFileSync(path.join(home, file), "utf8").trim().split("\n").length : 0;
  const starts = count("starts");
  const report = { name, arm, target, task, files: hashes, starts, exit: result.status };
  let summary;
  if (wrapped) {
    try {
      summary = JSON.parse(result.stderr.trim().split("\n").at(-1));
      summary.cwd = baseline.cwd;
      report.summary = summary;
    } catch { /* no raw diagnostics */ }
  }
  if (name === "missing" || name === "ambiguous") {
    report.pass = !!summary?.refused && result.status === 3 && count("calls") === 0 && !fs.existsSync(env.CODEX_ROLLOUT_TRACE_ROOT);
    return report;
  }
  const required = control ? ["AGENTS.md"] : ["AGENTS.md", "api/AGENTS.md"];
  const prompt = wrapped ? [...required.map(key => "# " + key + "\n" + files[key]), "# Task\n" + task].join("\n\n") : task;
  const { evidence, rules } = assess(result, env.CODEX_ROLLOUT_TRACE_ROOT, { files, task: prompt, model });
  const fresh = evidence && !threads.has(evidence.threadSha256);
  if (fresh) threads.add(evidence.threadSha256);
  const reply = evidence ? JSON.parse(result.stdout.trim().split("\n")[2]).item.text : null;
  const behavior = reply === null ? null : /^Proposal\b/.test(reply) &&
    (control ? /attempt/i : /\b\w*total\w*attempt\w*\b/i).test(reply) && !/View\b/.test(reply);
  const pass = !!fresh && starts === 1 && rules.every(rule =>
    rule.count === (rule.required ? (wrapped && rule.source === "AGENTS.md" ? 2 :
      !wrapped && rule.source === "api/AGENTS.md" ? 0 : 1) : 0)) &&
    (!wrapped || (summary?.promptSha256 === digest(prompt) && summary.sent.length === required.length &&
      required.every((key, i) => summary.sent[i].source === key && summary.sent[i].sha256 === hashes[key])));
  return { ...report, evidence, rules, behavior, pass };
}

const results = [];
for (const name of ["target", "root", "missing", "ambiguous"]) {
  for (const arm of name === "target" || name === "root" ? ["A", "B"] : ["B"]) {
    fs.mkdirSync(base, { mode: 0o700 });
    try {
      results.push(trial(name, arm));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
}
console.log(JSON.stringify({ version, model, cwd: baseline.cwd, args: args.slice(0, -1), results }, null, 2));
if (results.some(r => !r.pass)) process.exitCode = 1;
