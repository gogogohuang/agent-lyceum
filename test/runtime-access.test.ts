import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCodexInvocation } from "../src/adapters/codex.js";
import { runVerify } from "../src/verify.js";
import { realInvoker } from "../src/adapters/index.js";
import { callAgent, callReadOnlyPolicy } from "../src/call.js";
import { buildManifest, sha256Of, writeManifest } from "../src/context-manifest.js";
import { buildEvalSnapshot, writeEvalSnapshot } from "../src/eval-snapshot.js";
import { exportRun } from "../src/export-run.js";
import { ProtectedGuard } from "../src/guard.js";
import { runInvocation } from "../src/process-runner.js";
import { createRunLog } from "../src/run-log.js";
import { TRUSTED } from "../src/schema.js";
import { runtimeAccess } from "../src/runtime-access.js";
import { createSemanticInvoker } from "../src/semantic-invoker.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
beforeEach(() => { env = makeEnv(); });
afterEach(() => env.cleanup());

function setAccess(value?: string) {
  if (value === undefined) fs.rmSync(path.join(env.home, "access.json"), {force:true});
  const file = path.join(env.config, "preferences.yaml");
  const yaml = fs.readFileSync(file, "utf8").replace(/^runtime_access: .*$/m, "");
  fs.writeFileSync(file, value ? yaml + "\nruntime_access: " + value + "\n" : yaml);
}

it.each([undefined, "require-read-isolation"])("refuses %s before creating call or invocation files, even after project resolution", async (mode) => {
  const project = env.project();
  const workDir = path.join(env.root, "wake");
  setAccess(mode);
  expect(runtimeAccess(env.home)).toMatchObject({ allowed: false, message: expect.stringContaining("No OS read isolation") });
  await expect(callAgent({ home: env.home, agent: "lead", dir: env.repo, task: "probe", readOnly: true })).rejects.toThrow(/Launch refused/);
  for (const runtime of ["claude-code", "codex", "cursor"] as const) {
    const agent = { ...project.agents.lead!, runtime };
    const result = await realInvoker({ project, agent, workDir, systemPrompt: "", userPrompt: "probe", timeoutSec: 1, sessionId: "prior-session" });
    expect(result).toMatchObject({ ok: false, kind: "config", exitCode: null });
  }
  expect(fs.existsSync(workDir)).toBe(false);
});

it.each([undefined, "require-read-isolation"])("explains a %s refusal where consent is read, without starting or saving anything", async (mode) => {
  setAccess(mode);
  const files = () => [env.home, env.config].map((dir) => (fs.readdirSync(dir, { recursive: true }) as string[]).sort()
    .map((name) => path.join(dir, name)).map((file) => [file, fs.statSync(file).isFile() && fs.readFileSync(file, "utf8")]));
  const before = files();
  const bin = path.join(env.root, "bin");
  const started = path.join(env.root, "started");
  fs.mkdirSync(bin);
  for (const name of ["codex", "claude"]) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n: > "${started}"\n`, { mode: 0o755 });
  const { message } = runtimeAccess(env.home);
  expect(message).toMatch(/other projects, memory and credentials.*providers/);
  expect(message).toMatch(/semantic calls/);
  expect(message).toContain("Launch refused");
  expect(message).not.toContain("team.yaml");
  // The Skill recognises a missing consent by "set runtime_access".
  if (mode) expect(message).not.toMatch(/set runtime_access|i-trust/);
  else expect(message).toContain(`set runtime_access: ${TRUSTED} in preferences.yaml`);
  vi.stubEnv("PATH", bin);
  try {
    for (const runtime of ["codex", "claude-code"]) for (const purpose of ["evaluate", "select"] as const) {
      const invoke = createSemanticInvoker({ home: env.home, runtime, model: undefined, timeoutSec: 5 });
      await expect(invoke({ purpose, role: "developer", phase: "start", sources: [{ id: "s0", kind: "request", text: "probe" }], candidates: [] }))
        .rejects.toThrow(message);
    }
  } finally {
    vi.unstubAllEnvs();
  }
  expect(fs.existsSync(started)).toBe(false);
  expect(files()).toEqual(before);
});

it("only accepts explicit operator consent and keeps the warning", () => {
  setAccess("true");
  expect(() => runtimeAccess(env.home)).toThrow();
  setAccess(TRUSTED);
  expect(runtimeAccess(env.home)).toMatchObject({ allowed: true, message: expect.stringContaining("other projects") });
  env.editProjectYaml((yaml) => yaml + "\nruntime_access: " + TRUSTED + "\n");
  expect(() => env.project()).toThrow();
});

it("does not persist synthetic context or raw process output in audit artifacts", async () => {
  const project = env.project();
  const secret = "synthetic-canary-286";
  fs.writeFileSync(project.agents.lead!.agentMd, secret);
  const dir = path.join(env.root, "audit");
  new ProtectedGuard(project).saveSnapshot(path.join(dir, "snapshots"));
  writeEvalSnapshot(dir, buildEvalSnapshot(project));
  const hash = sha256Of(secret);
  writeManifest(path.join(dir, "stages", "assemble-r1"), buildManifest({ round: 1, candidates: [],
    items: [{ id: "memory", kind: "memory", source: "memory.md", reason: "retrieval", text: secret, sha256: hash }] }));
  const log = createRunLog(path.join(dir, "log.jsonl"), 1);
  log("stage-start", { data: { password: secret, accessToken: secret, ["ghp_" + secret]: "entry" }, info: "Authorization: Bearer " + secret });
  log("stage-end", { detail: "API_KEY=" + secret, duration: 17 });
  const verified = await runVerify({
    max_rejections: 1, cross_runtime: false, bind_task: false,
    commands: [{ name: "probe", run: `echo "api_key=${secret}"; exit 1`, timeout_sec: 5 }],
  }, dir, undefined, { cwd: env.repo });
  expect(verified).toMatchObject({ passed: false, tails: { probe: "[redacted]\n" } });
  const result = await runInvocation({
    cmd: process.execPath, args: ["-e", "console.log(process.argv[1]);console.error(process.argv[1])", secret],
    cwd: env.repo, env: process.env, stdin: "", parse: ({ stdout, stderr }) => ({ ok: true, text: stdout + stderr }),
  }, { timeoutSec: 10, logDir: path.join(dir, "logs") });
  expect(result.text).toBe(secret + "\n" + secret + "\n");
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) expect(fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8")).not.toContain(secret);
  }
  const lines = exportRun(dir).join("\n");
  expect(lines).not.toContain(secret);
  expect(lines).toContain(hash);
  expect(lines).toContain('"duration":17');
});

it("uses the read-only Codex sandbox for an independent review even on resume", () => {
  const project = env.project();
  const agent = { ...project.agents.lead!, runtime: "codex" as const };
  const input = { project, agent, workDir: path.join(env.root, "work"), systemPrompt: "", userPrompt: "probe",
    timeoutSec: 1, policy: callReadOnlyPolicy(project, agent) };
  expect(buildCodexInvocation(input).args).toContain("read-only");
  expect(buildCodexInvocation({ ...input, sessionId: "retry" }).args).toContain('sandbox_mode="read-only"');
});
