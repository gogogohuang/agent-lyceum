import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { changePoints, windows, type EvalRun } from "../src/eval-metrics.js";
import { formatTrend } from "../src/eval-report.js";
import { readEvalSnapshot } from "../src/eval-snapshot.js";
import { outboxDir } from "../src/policy.js";
import { newRoundOverride, parseMaxRounds, type RoundOverride } from "../src/round-limit.js";
import { loadRunState, saveRunState } from "../src/run-store.js";
import { buildStatusReport, formatStatusWithLog, formatTaskList } from "../src/status.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeEnv, write, type TestEnv } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const fake = path.join(here, "fixtures", "runtime", "fake-claude.mjs");

let env: TestEnv;
afterEach(() => env?.cleanup());

const yamlFile = () => path.join(env.config, "projects", "demo", "project.yaml");
const limitProject = (n: number) => env.editProjectYaml((t) => t.replace("max_rounds: 0 ", `max_rounds: ${n} `));

const TASK = (n: number) => `Part ${n}\n\n## Goal\nx\n\n## Acceptance criteria\n- \`npm test\`\n\n## Scope\nNone\n\n## Upstream\nNone\n`;
const REPLY = (n: number) => `Part ${n}\n\n## Changes\n- done\n\n## Verification\nok\n\n## Open items\nNone\n\n## Risks\nNone\n`;
/** Call n: the lead hands out work on odd calls, the member answers on even ones. It never ends by itself. */
const pingPong = Array.from({ length: 12 }, (_, i) =>
  i % 2 === 0
    ? { agent: "lead", mail: [{ to: "fe-member", type: "task", subject: `task ${i}`, body: TASK(i) }] }
    : { agent: "fe-member", mail: [{ to: "lead", type: "reply", subject: `reply ${i}`, body: REPLY(i) }] },
);
const leadDone = (subject: string) => ({ agent: "lead", mail: [{ type: "done", subject, outcome: "completed" }] });

/** The real CLI with a scripted stand-in for `claude`. */
function setup(calls: object[]) {
  env = makeEnv();
  const bin = path.join(env.root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const scriptFile = path.join(env.root, "script.json");
  fs.writeFileSync(scriptFile, JSON.stringify({ calls }));
  const vars = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_SCRIPT: scriptFile };
  return (args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", cli, "--home", env.home, ...args, "-p", "demo"], { encoding: "utf8", env: vars, stdio: ["ignore", "pipe", "pipe"] });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
}
const runDirs = () => (fs.existsSync(env.project().paths.runs) ? fs.readdirSync(env.project().paths.runs) : []);
const onlyRun = () => {
  expect(runDirs()).toHaveLength(1);
  const id = runDirs()[0]!;
  return { id, dir: path.join(env.project().paths.runs, id) };
};
const events = (dir: string, name: string) =>
  fs.readFileSync(path.join(dir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.event === name);

describe("--max-rounds on the command line", { timeout: 180_000 }, () => {
  it("stops a run at the override, continues it to a new total, and records value and reason everywhere", () => {
    const sh = setup(pingPong);
    limitProject(20);
    const yaml = fs.readFileSync(yamlFile(), "utf8");

    const first = sh(["run", "Long job", "--max-rounds", "3", "--reason", "try it small"]);
    expect(first.code, first.err).toBe(2);
    const { id, dir } = onlyRun();
    expect(loadRunState(dir)).toMatchObject({ rounds: 3, max_rounds: 3, end_reason: "max_rounds", outcome: "partial" });

    // Without the option it is refused as before, although project.yaml allows 20.
    const before = fs.readFileSync(path.join(dir, "state.json"), "utf8");
    const plain = sh(["resume", id]);
    expect(plain.code).toBe(1);
    expect(plain.err).toContain("used 3/3 rounds");
    expect(plain.err).toContain("--max-rounds");

    for (const [args, why] of [
      [["--max-rounds", "-1"], /--max-rounds expects.*"-1"/],
      [["--max-rounds", "2.5"], /--max-rounds expects.*"2\.5"/],
      [["--max-rounds", "many"], /--max-rounds expects.*"many"/],
      [["--max-rounds", "2"], /already used 3 rounds/],
      [["--max-rounds", "3"], /already used 3 rounds/],
      [["--reason", "alone"], /--reason only goes with/],
      [["--max-rounds", "5", "--reason", " "], /--reason is empty/],
      [["--max-rounds", "5", "--wait-quota"], /--max-rounds/],
    ] as const) {
      const r = sh(["resume", id, ...args]);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err).toMatch(why);
      expect(fs.readFileSync(path.join(dir, "state.json"), "utf8")).toBe(before);
    }

    const second = sh(["resume", id, "--max-rounds", "5", "--reason", "needs two more"]);
    expect(second.code, second.err).toBe(2);
    expect(second.out).toContain("at round 3/5");
    expect(onlyRun().id).toBe(id);
    const state = loadRunState(dir);
    expect(state).toMatchObject({ rounds: 5, max_rounds: 5, end_reason: "max_rounds", outcome: "partial" });
    const recorded = [
      { value: 3, limit: 3, project_max_rounds: 20, segment: 0, reason: "try it small" },
      { value: 5, limit: 5, project_max_rounds: 20, segment: 0, reason: "needs two more" },
    ];
    expect(state.max_rounds_overrides).toMatchObject(recorded);
    expect(events(dir, "max_rounds_override")).toMatchObject(recorded);
    expect(readEvalSnapshot(dir)?.max_rounds_overrides).toMatchObject(recorded);
    expect(fs.readFileSync(yamlFile(), "utf8")).toBe(yaml);

    const text = sh(["eval", "tasks", "--run", id]).out;
    expect(text).toContain("maxRounds=5 (run override; project 20)");
    expect(text).toContain("needs two more");
    const json = JSON.parse(sh(["eval", "tasks", "--run", id, "--json"]).out);
    expect(json.tasks[0].roundLimit).toMatchObject({ rounds: 5, limit: 5, source: "run", overrides: recorded });
    expect(sh(["status"]).out).toContain("5/5（run 覆寫）");
  });

  it("a follow-up gets rounds at reopen + n; without the option the project's max_rounds counts again", () => {
    const sh = setup([leadDone("one"), leadDone("two"), leadDone("three")]);
    limitProject(20);
    expect(sh(["run", "Job", "--max-rounds", "4"]).code).toBe(0);
    const { id, dir } = onlyRun();
    const before = fs.readFileSync(path.join(dir, "state.json"), "utf8");
    const bare = sh(["resume", id, "--max-rounds", "9"]);
    expect(bare.code).toBe(1);
    expect(bare.err).toMatch(/already finished.*follow-up/);
    expect(fs.readFileSync(path.join(dir, "state.json"), "utf8")).toBe(before);

    expect(sh(["resume", id, "more work", "--max-rounds", "7"]).code).toBe(0);
    expect(loadRunState(dir)).toMatchObject({ round_floor: 1, rounds: 2, max_rounds: 8 });
    expect(sh(["resume", id, "even more"]).code).toBe(0);
    const last = loadRunState(dir);
    expect(last).toMatchObject({ round_floor: 2, rounds: 3, max_rounds: 22 });
    expect(last.max_rounds_overrides).toMatchObject([{ value: 4, limit: 4, segment: 0 }, { value: 7, limit: 8, segment: 1 }]);
    expect(sh(["status"]).out).not.toContain("run 覆寫");
  });

  it("run refuses a bad value or a lone --reason before a run exists", () => {
    const sh = setup([leadDone("one")]);
    for (const args of [["--max-rounds", "-1"], ["--max-rounds", "1.5"], ["--max-rounds", ""], ["--reason", "x"]]) {
      const r = sh(["run", "Job", ...args]);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/--max-rounds/);
    }
    expect(runDirs()).toEqual([]);
  });
});

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
const sendDone = (i: WakeInput, subject: string) =>
  write(path.join(outboxDir(i.project, i.agent.name), `${Date.now()}-${Math.random()}.md`), `---\nto: ${i.agent.name}\ntype: done\nsubject: ${subject}\noutcome: completed\n---\n\n${FULL_DONE.replace("Shipped.", subject)}\n`);
const done = (subject: string): Invoker => async (i) => {
  sendDone(i, subject);
  return OK;
};
async function start(maxRounds?: { value: number; reason?: string }) {
  const project = env.project();
  const runDir = path.join(project.paths.runs, "run-1");
  await runTeam({ project, task: prepareTask({ text: "Job", cwd: env.root, runDir }), runDir, log: () => {}, invoker: done("first"), maxRounds });
  return { project, runDir };
}

describe("an override within the run", () => {
  it("survives an automatic fix and a plain resume of the same request", async () => {
    env = makeEnv();
    limitProject(20);
    const { project, runDir } = await start({ value: 6 });
    const base = { project, runDir, log: () => {} };
    await runTeam({ ...base, resume: loadRunState(runDir), followup: { text: "Address findings" }, reviewFix: true, invoker: done("fixed") });
    expect(loadRunState(runDir).max_rounds).toBe(6);
    saveRunState(runDir, { ...loadRunState(runDir), end_reason: "cancelled" });
    await runTeam({ ...base, resume: loadRunState(runDir), invoker: done("again") });
    expect(loadRunState(runDir).max_rounds).toBe(6);
  });

  it("0 lifts the project's limit for this run only", async () => {
    env = makeEnv();
    limitProject(20);
    const { project, runDir } = await start({ value: 0 });
    expect(loadRunState(runDir)).toMatchObject({ max_rounds: 0, max_rounds_overrides: [{ value: 0, limit: 0, project_max_rounds: 20 }] });
    expect(formatTaskList(project)).toContain("1（run 覆寫）");
    expect(env.project().dispatcher.max_rounds).toBe(20);
  });

  it("refuses a used-up value in the session too, writing nothing", async () => {
    env = makeEnv();
    const { project, runDir } = await start();
    saveRunState(runDir, { ...loadRunState(runDir), end_reason: "cancelled", rounds: 4 });
    const before = fs.readFileSync(path.join(runDir, "state.json"), "utf8");
    await expect(runTeam({ project, runDir, log: () => {}, resume: loadRunState(runDir), maxRounds: { value: 4 }, invoker: done("x") })).rejects.toThrow(/already used 4 rounds/);
    expect(fs.readFileSync(path.join(runDir, "state.json"), "utf8")).toBe(before);
  });

  it("refuses a follow-up whose limit would pass the safe integer range, writing nothing", async () => {
    env = makeEnv();
    const { project, runDir } = await start();
    const before = fs.readFileSync(path.join(runDir, "state.json"), "utf8");
    const { rounds } = loadRunState(runDir);
    const resume = (value: number) =>
      runTeam({ project, runDir, log: () => {}, resume: loadRunState(runDir), followup: { text: "More" }, maxRounds: { value }, invoker: done("x") });
    await expect(resume(Number.MAX_SAFE_INTEGER)).rejects.toThrow(/--max-rounds 9007199254740991: .*too large/);
    expect(fs.readFileSync(path.join(runDir, "state.json"), "utf8")).toBe(before);
    // The largest value that still fits is accepted and can be read back.
    await resume(Number.MAX_SAFE_INTEGER - rounds);
    expect(loadRunState(runDir).max_rounds).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("a run without an override keeps its files as they were, and status --json never gains a field", async () => {
    env = makeEnv();
    const { project, runDir } = await start();
    expect(loadRunState(runDir)).not.toHaveProperty("max_rounds_overrides");
    expect(readEvalSnapshot(runDir)).not.toHaveProperty("max_rounds_overrides");
    const keys = Object.keys(buildStatusReport(project).run!);
    expect(formatStatusWithLog(project)).not.toContain("run 覆寫");
    const o = newRoundOverride({ value: 9, reason: "big" }, { rounds: 1 }, { projectMax: 0 });
    saveRunState(runDir, { ...loadRunState(runDir), max_rounds: 9, max_rounds_overrides: [o] });
    expect(Object.keys(buildStatusReport(project).run!)).toEqual(keys);
    expect(formatStatusWithLog(project)).toMatch(/1\/9（run 覆寫）[\s\S]*big/);
  });

  it("a resume of a run without a snapshot does not invent one", async () => {
    env = makeEnv();
    const { project, runDir } = await start();
    fs.rmSync(path.join(runDir, "eval-snapshot.json"));
    saveRunState(runDir, { ...loadRunState(runDir), end_reason: "cancelled" });
    await runTeam({ project, runDir, log: () => {}, resume: loadRunState(runDir), maxRounds: { value: 5 }, invoker: done("x") });
    expect(fs.existsSync(path.join(runDir, "eval-snapshot.json"))).toBe(false);
    expect(loadRunState(runDir).max_rounds_overrides).toHaveLength(1);
  });
});

describe("parsing and eval", () => {
  it("parseMaxRounds takes whole numbers from 0 and an optional reason", () => {
    expect(parseMaxRounds(undefined, undefined)).toBeUndefined();
    expect(parseMaxRounds("0", undefined)).toEqual({ value: 0 });
    expect(parseMaxRounds("12", " why\nnot ")).toEqual({ value: 12, reason: "why not" });
    for (const v of ["", " ", "-1", "+1", "1.0", "1e3", "007", "99999999999999999999"]) expect(() => parseMaxRounds(v, undefined), v).toThrow(/--max-rounds expects/);
  });

  it("eval trend counts overridden runs; an override is not a config change", () => {
    const o: RoundOverride = { value: 5, limit: 5, project_max_rounds: 3, segment: 0, at: "2026-12-24T00:00:00.000Z" };
    const snapshot = { version: 1 as const, lyceum_version: "1", agents: {}, common_md_sha256: null, records: { decisions: [], lessons: [] } };
    const run = (id: string, over = false): EvalRun => ({ id, clean: true, rounds: 1, outputTokens: 1, wakes: 1, failedWakes: 0, playbook: "x", snapshot: over ? { ...snapshot, max_rounds_overrides: [o] } : snapshot, ...(over ? { maxRoundsOverridden: true } : {}) });
    const [plain] = windows(["a", "b", "c", "d", "e"].map((id) => run(id)));
    expect(plain).not.toHaveProperty("maxRoundsOverridden");
    expect(formatTrend([plain!], 0)).not.toContain("覆寫");
    const runs = ["a", "b", "c", "d", "e"].map((id) => run(id, id === "c"));
    const [mixed] = windows(runs);
    expect(mixed).toMatchObject({ maxRoundsOverridden: 1 });
    expect(formatTrend([mixed!], 0)).toContain("1 個 run 覆寫輪數上限");
    expect(changePoints(runs)).toEqual([]);
  });
});
