import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(here, "../../../..");
export const skill = path.join(root, "skills", "lyceum");
const fake = path.join(here, "fake-lyceum.mjs");

export interface Envelope {
  schema: string;
  ok: boolean;
  op: string;
  home: string | null;
  project: string | null;
  run_id: string | null;
  name: string | null;
  cli: { command: string[]; version: string | null } | null;
  data: { warnings: string[]; next: string[]; commands: { status: string[]; cancel: string[] }; [key: string]: unknown };
  error?: { code: string; message: string; next: string[]; candidates: Record<string, unknown>[] };
}
export interface Result {
  code: number | null;
  json: Envelope;
  stdout: string;
  stderr: string;
}

export const SOLO = { "team.lead": "dev", "agents.dev.runtime": "claude-code" };
export const TEAM = { "team.lead": "lead", "agents.lead.runtime": "claude-code", "agents.dev.runtime": "codex", "agents.qa.runtime": "claude-code" };
export const RUN_A = "20261201T000000000Z-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const RUN_B = "20261202T000000000Z-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/** The caller's environment without what would mark it as a Lyceum worker or point git and npm elsewhere. */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(GIT_|LYCEUM_|AGENT_LYCEUM_)/.test(k)) env[k] = v;
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...extra };
}

export function sandbox(config: Record<string, unknown> = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-skill-")));
  const [home, repo, db, state] = ["home", "repo", "db", "state"].map((n) => path.join(dir, n)) as [string, string, string, string];
  for (const d of [home, repo, path.join(db, "runs")]) fs.mkdirSync(d, { recursive: true });
  const configure = (next: Record<string, unknown>) => {
    config = { projects: [{ name: "demo", dir: repo }], values: SOLO, ...config, ...next };
    fs.writeFileSync(path.join(db, "config.json"), JSON.stringify(config));
  };
  configure({});
  const env = cleanEnv({ AGENT_LYCEUM_DATA_HOME: home, FAKE_LYCEUM_DIR: db, LYCEUM_CLI_JSON: JSON.stringify([process.execPath, fake]), LYCEUM_SKILL_STATE_DIR: state });
  const parse = (code: number | null, stdout: string, stderr: string): Result => {
    if (stdout.trim().split("\n").length !== 1) throw new Error(`expected one JSON line, got:\n${stdout}\n${stderr}`);
    return { code, json: JSON.parse(stdout) as Envelope, stdout, stderr };
  };
  type Opts = { cwd?: string; env?: Record<string, string>; script?: string };
  const start = (script: string, args: string[], opts: Opts) => [[path.join(opts.script ?? skill, "scripts", `${script}.mjs`), ...args], { cwd: opts.cwd ?? repo, env: { ...env, HOME: dir, PWD: opts.cwd ?? repo, ...opts.env } }] as const;
  return {
    dir, home, repo, db, state, env, configure,
    sh(script: string, args: string[], opts: Opts = {}): Result {
      const [argv, o] = start(script, args, opts);
      const r = spawnSync(process.execPath, argv, { ...o, encoding: "utf8" });
      return parse(r.status, r.stdout, r.stderr);
    },
    shAsync(script: string, args: string[], opts: Opts = {}): Promise<Result> {
      const [argv, o] = start(script, args, opts);
      return new Promise((resolve, reject) => {
        const p = spawn(process.execPath, argv, { ...o, stdio: ["ignore", "pipe", "pipe"] });
        let [out, err] = ["", ""];
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("error", reject);
        p.on("close", (code) => {
          try {
            resolve(parse(code, out, err));
          } catch (e) {
            reject(e);
          }
        });
      });
    },
    file(name: string, text: string): string {
      const f = path.join(dir, name);
      fs.writeFileSync(f, text);
      return f;
    },
    /** Every CLI call without the leading --home, as arrays. */
    calls: (): string[][] =>
      (fs.existsSync(path.join(db, "calls.jsonl")) ? fs.readFileSync(path.join(db, "calls.jsonl"), "utf8").trim().split("\n") : []).map((l) => JSON.parse(l) as string[]),
    /** Calls that start agents: `run` and `resume`, not their --help. */
    starts(): string[][] {
      return this.calls().filter((c) => ["run", "resume"].includes(c[2]!) && !c.includes("--help"));
    },
    runs: (): Record<string, unknown>[] => fs.readdirSync(path.join(db, "runs")).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(fs.readFileSync(path.join(db, "runs", f), "utf8"))),
    addRun(run: Record<string, unknown>) {
      const full = { project: "demo", rounds: 1, started_at: "2026-12-01T00:00:00Z", task_summary: "Fix the login bug", solo_agent: "dev", ...run };
      fs.writeFileSync(path.join(db, "runs", `${run.run_id}.json`), JSON.stringify(full));
    },
    git: (cwd: string, ...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }),
  };
}
export type Sandbox = ReturnType<typeof sandbox>;

export async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}
