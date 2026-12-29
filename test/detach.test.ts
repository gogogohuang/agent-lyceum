import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { reserveRunName, toReceipt, type Launch, type Observation, type VisibleRun } from "../src/detach.js";
import { listRunLocks } from "../src/project-lock.js";
import { loadRunState } from "../src/run-store.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const loader = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
const fake = path.join(here, "fixtures", "runtime", "fake-claude.mjs");

describe("toReceipt", () => {
  const launch: Launch = { command: "run", home: "/h", project: "p", run_id: "r1", name: null, pid: 7, log: "/h/x.log" };
  const run: VisibleRun = { run_id: "r1", name: "n", mode: "solo", agent: "dev", state: "running" };
  const seen = (o: Partial<Observation>) => toReceipt(launch, { interrupted: false, expired: false, ...o });

  it("waits while there is no proof, and never accepts a run that is only named", () => {
    expect(seen({})).toBeUndefined();
    expect(seen({ report: { phase: "resolved", run_id: "r1" } })).toBeUndefined();
    expect(seen({ report: { phase: "started", run_id: "r1" } })).toBeUndefined(); // status cannot show it yet
    expect(seen({ report: { phase: "started", run_id: "r1" }, run: { ...run, run_id: "other" } })).toBeUndefined();
    expect(seen({ report: { phase: "started", run_id: "other" }, run: { ...run, run_id: "other" }, expired: true })).toMatchObject({ status: "unknown", run_id: "r1" });
  });

  it("accepts a started and visible run, whatever it became meanwhile, without calling it completed", () => {
    const report = { phase: "started", run_id: "r1" } as const;
    expect(seen({ report, run })).toEqual({ schema_version: 1, ok: true, status: "accepted", home: "/h", project: "p", run_id: "r1", name: "n", mode: "solo", agent: "dev", state: "running", pid: 7, log: "/h/x.log" });
    expect(seen({ report, run: { ...run, state: "waiting", outcome: "waiting" } })).toMatchObject({ status: "accepted", state: "waiting" });
    expect(seen({ report, run: { ...run, state: "ended", outcome: "failed", quota_due_at: "2026-01-01T00:00:00Z" } })).toMatchObject({ status: "accepted", state: "ended", outcome: "failed", quota_due_at: "2026-01-01T00:00:00Z" });
    expect(seen({ report, run: { ...run, state: "ended", outcome: "completed" }, exit: { code: 0, signal: null } })).toMatchObject({ status: "accepted", state: "ended", outcome: "completed" });
  });

  it("tells failed, lock_conflict, cancelled and unknown apart", () => {
    expect(seen({ report: { phase: "failed", code: "config_invalid", message: "bad" } })).toMatchObject({ ok: false, status: "failed", run_id: null, error: { code: "config_invalid", message: "bad" } });
    expect(seen({ report: { phase: "failed", code: "lock_conflict", message: "busy" } })).toMatchObject({ status: "lock_conflict" });
    expect(seen({ report: { phase: "failed", code: "run_active", message: "busy" } })).toMatchObject({ status: "lock_conflict" });
    expect(seen({ exit: { code: 1, signal: null } })).toMatchObject({ status: "unknown", run_id: "r1" });
    expect(toReceipt({ ...launch, command: "resume" }, { report: { phase: "resolved", run_id: "r1" }, run, exit: { code: 0, signal: null }, expired: false, interrupted: false })).toMatchObject({ status: "unknown", run_id: "r1" });
    expect(seen({ stateMissing: true, exit: { code: 1, signal: null }, logTail: "boom" })).toMatchObject({ status: "failed", error: { code: "start_failed", message: expect.stringContaining("boom") } });
    expect(seen({ stateMissing: true, exit: { code: null, signal: "SIGKILL" } })).toMatchObject({ status: "failed" });
    expect(seen({ stateMissing: true, exit: { code: null, signal: "SIGTERM" } })).toMatchObject({ status: "cancelled" });
    expect(seen({ stateMissing: true, exit: { code: 130, signal: null } })).toMatchObject({ status: "cancelled" });
    expect(seen({ spawnError: "ENOENT" })).toMatchObject({ status: "failed", error: { code: "spawn_failed" } });
    const unknown = seen({ expired: true });
    expect(unknown).toMatchObject({ ok: false, status: "unknown", run_id: "r1", pid: 7 });
    expect(JSON.stringify(unknown)).toMatch(/do not start it again/i);
  });

  it("a run whose process died after the start is failed, not accepted, and keeps its id", () => {
    const r = seen({ report: { phase: "started", run_id: "r1" }, run: { ...run, state: "interrupted" }, exit: { code: null, signal: "SIGKILL" } });
    expect(r).toMatchObject({ ok: false, status: "failed", run_id: "r1", error: { code: "died_after_start" } });
  });

  it("after a signal it waits for the process to end, then says what really happened", () => {
    const started = { report: { phase: "started", run_id: "r1" } as const, interrupted: true };
    expect(seen({ ...started, run })).toBeUndefined();
    expect(seen({ ...started, run: { ...run, state: "ended", outcome: "cancelled" }, exit: { code: 130, signal: null } })).toMatchObject({ status: "cancelled", run_id: "r1" });
    expect(seen({ ...started, run: { ...run, state: "ended", outcome: "completed" }, exit: { code: 0, signal: null } })).toMatchObject({ status: "accepted", outcome: "completed" });
    expect(seen({ ...started, run, expired: true })).toMatchObject({ status: "unknown", run_id: "r1", error: { code: "cancel_unconfirmed" } });
  });
});

let env: TestEnv;
const pids = new Set<number>();
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
};
const until = async (cond: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return cond();
};
/** Stop a detached run the way a user would, so its agents go with it. */
const stop = async (pid: number) => {
  if (alive(pid)) process.kill(pid, "SIGTERM");
  if (!(await until(() => !alive(pid)))) process.kill(pid, "SIGKILL");
  pids.delete(pid);
};
afterEach(async () => {
  if (env) fs.writeFileSync(path.join(env.root, "go"), "");
  await Promise.all([...pids].map(stop));
  env?.cleanup();
});

describe("reserveRunName", () => {
  it("one live holder at a time; a dead holder and a released name are free again; an existing run wins", () => {
    env = makeEnv();
    const dir = path.join(env.root, "names");
    const first = reserveRunName(dir, "login", "r1", () => undefined);
    expect(first.ok).toBe(true);
    expect(reserveRunName(dir, "login", "r2", () => undefined)).toEqual({ ok: false, runId: "r1" });
    expect(reserveRunName(dir, "other", "r2", () => undefined).ok).toBe(true);
    if (first.ok) first.release();
    expect(reserveRunName(dir, "login", "r3", () => "r1")).toEqual({ ok: false, runId: "r1" });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(path.join(dir, "name-stale.json"), JSON.stringify({ run_id: "r0", pid: dead }));
    expect(reserveRunName(dir, "stale", "r4", () => undefined).ok).toBe(true);
  });
});

describe("run/resume --detach --json", { timeout: 60_000 }, () => {
  function setup() {
    env = makeEnv();
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && !k.startsWith("AGENT_LYCEUM")));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: env.repo, env: clean, stdio: "ignore" });
    git("init", "-b", "main");
    write(path.join(env.repo, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-m", "init");
    const bin = path.join(env.root, "bin");
    fs.mkdirSync(bin);
    // Keep the probe alive through the cancellation assertion, but bound the wait even if teardown never runs.
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh
if [ "$1" = --version ] && [ -n "$HOLD" ]; then
  echo $$ > "$HOLD.pid"
  touch "$HOLD.waiting"
  remaining=600
  while [ ! -e "$HOLD" ]; do
    [ -d "${env.root}" ] && [ "$remaining" -gt 0 ] || exit 1
    remaining=$((remaining - 1))
    sleep 0.1
  done
fi
exec "${process.execPath}" "${fake}" "$@"
`, { mode: 0o755 });
    // npm_execpath: as started by npx, whose exit must not stop a detached run.
    const base = { ...clean, AGENT_LYCEUM_CONFIG_HOME: env.config, PATH: `${bin}:${process.env.PATH}`, npm_execpath: "/npx", FAKE_MODE: "sleep" };
    const start = (args: string[], extra: Record<string, string> = {}) => {
      const child = spawn(process.execPath, ["--import", loader, cli, "--home", env.home, ...args], { cwd: env.root, env: { ...base, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      type Output = { pid: number; run_id: string; log: string; status: string; error: { message: string }; run: unknown };
      const result = new Promise<{ code: number | null; out: string; err: string; json: Output }>((resolve) =>
        child.on("close", (code) => {
          let json = {} as Output;
          try {
            json = JSON.parse(out);
            if (json.pid) pids.add(json.pid);
          } catch {}
          resolve({ code, out, err, json });
        }),
      );
      return { child, result };
    };
    const run = (args: string[], extra?: Record<string, string>) => start(args, extra).result;
    const detach = (args: string[], extra?: Record<string, string>) => run([...args, "-p", "demo", "--detach", "--json"], extra);
    const runDir = (id: string) => path.join(env.project().paths.runs, id);
    const runIds = () => (fs.existsSync(env.project().paths.runs) ? fs.readdirSync(env.project().paths.runs).filter((id) => fs.existsSync(path.join(runDir(id), "state.json"))) : []);
    return { start, run, detach, runDir, runIds, hold: { HOLD: path.join(env.root, "go") } };
  }

  it("accepts a run that holds its lock and is in status, survives the parent, and resumes under the same id", async () => {
    const t = setup();
    const r = await t.detach(["run", "do it", "--name", "login"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ schema_version: 1, ok: true, status: "accepted", home: env.home, project: "demo", name: "login", mode: "team", agent: "lead", state: "running" });
    expect(alive(r.json.pid)).toBe(true); // the parent is gone
    expect(listRunLocks(env.project().paths.root)).toMatchObject([{ run_id: r.json.run_id, pid: r.json.pid }]);
    const status = await t.run(["status", "-p", "demo", "--task-id", r.json.run_id, "--json"]);
    expect(status.json.run).toMatchObject({ run_id: r.json.run_id, state: "running" });
    expect(fs.readFileSync(r.json.log, "utf8")).toContain("Project demo");

    const [again, taken] = await Promise.all([t.detach(["resume", r.json.run_id]), t.detach(["run", "do it", "--name", "login"])]);
    expect(again.code).toBe(1);
    expect(again.json).toMatchObject({ ok: false, status: "lock_conflict", run_id: r.json.run_id });
    expect(taken.code).toBe(1);
    expect(taken.json).toMatchObject({ ok: false, status: "failed", run_id: null, error: { code: "name_taken", run_id: r.json.run_id, message: expect.stringContaining(r.json.run_id) } });
    expect(t.runIds()).toEqual([r.json.run_id]);

    await new Promise((done) => setTimeout(done, 1500)); // longer than the parent watch interval
    expect(alive(r.json.pid)).toBe(true);
    await stop(r.json.pid);
    expect(loadRunState(t.runDir(r.json.run_id)).end_reason).toBe("cancelled");

    const slow = await t.detach(["resume", "login"], { ...t.hold, AGENT_LYCEUM_DETACH_TIMEOUT_MS: "1" });
    expect(slow.json).toMatchObject({ status: "unknown", run_id: r.json.run_id, name: "login" });
    await stop(slow.json.pid);
    fs.writeFileSync(t.hold.HOLD, "");
    const resumed = await t.detach(["resume", "login"], { FAKE_MODE: "completed" });
    expect(resumed.code).toBe(0);
    expect(resumed.json).toMatchObject({ schema_version: 1, ok: true, status: "accepted", run_id: r.json.run_id,
      name: "login", project: "demo", mode: "team", agent: "lead", state: expect.stringMatching(/^(running|ended)$/) });
    const afterResume = await t.run(["status", "-p", "demo", "--task-id", resumed.json.run_id, "--json"]);
    expect(afterResume.json.run.run_id).toBe(r.json.run_id);
    expect(await until(() => loadRunState(t.runDir(r.json.run_id)).end_reason === "done")).toBe(true);
    expect(await until(() => !alive(resumed.json.pid))).toBe(true);

    const nothing = await t.detach(["resume", r.json.run_id]);
    expect(nothing.code).toBe(1);
    expect(nothing.json).toMatchObject({ status: "failed", run_id: r.json.run_id, error: { code: "nothing_to_resume" } });
    const reopened = await t.detach(["resume", r.json.run_id, "one more thing"]);
    expect(reopened.json).toMatchObject({ status: "accepted", run_id: r.json.run_id, state: "running" });
    expect(t.runIds()).toEqual([r.json.run_id]);
  });

  it("parallel starts return their own ids; a solo run names its agent", async () => {
    const t = setup();
    const [a, b] = await Promise.all([t.detach(["run", "one"]), t.detach(["run", "two", "--agent", "fe-member"])]);
    expect([a.json.status, b.json.status]).toEqual(["accepted", "accepted"]);
    expect(b.json).toMatchObject({ mode: "solo", agent: "fe-member" });
    expect(t.runIds().sort()).toEqual([a.json.run_id, b.json.run_id].sort());
    expect(loadRunState(t.runDir(a.json.run_id))).toMatchObject({ task_summary: "one", pid: a.json.pid });
    expect(loadRunState(t.runDir(b.json.run_id))).toMatchObject({ task_summary: "two", pid: b.json.pid });
  });

  it("no proof before the deadline is unknown with the id; the same name is then refused while that start is alive", async () => {
    const t = setup();
    const lost = await t.detach(["run", "slow", "--name", "slow"], { ...t.hold, AGENT_LYCEUM_DETACH_TIMEOUT_MS: "3000" });
    expect(lost.code).toBe(1);
    expect(lost.json).toMatchObject({ ok: false, status: "unknown", name: "slow", error: { code: "launch_unknown" } });
    expect(t.runIds()).toEqual([]);
    const again = await t.detach(["run", "slow", "--name", "slow"]);
    expect(again.json).toMatchObject({ status: "failed", error: { code: "name_taken", run_id: lost.json.run_id } });
    fs.writeFileSync(t.hold.HOLD, "");
    expect(await until(() => t.runIds().length > 0)).toBe(true);
    expect(t.runIds()).toEqual([lost.json.run_id]); // the id in the receipt is the run that started
  });

  it("keeps reconciliation evidence if the started rename fails and the run exits successfully", async () => {
    const t = setup();
    const hook = path.join(env.root, "lost.cjs");
    write(hook, `const fs = require("node:fs");
const context = JSON.parse(process.env.AGENT_LYCEUM_DETACH_CHILD || "null");
const rename = fs.renameSync;
fs.renameSync = (src, dst) => {
  if (context && dst === context.report && JSON.parse(fs.readFileSync(src, "utf8")).phase === "started") throw Error("lost started rename");
  return rename(src, dst);
};`);
    const extra = { NODE_OPTIONS: `--require="${hook}"`, FAKE_MODE: "completed" };
    const first = await t.detach(["run", "first", "--name", "lost"], extra);
    const [id] = t.runIds();
    expect(loadRunState(t.runDir(id!)).outcome).toBe("completed");
    expect(fs.readFileSync(first.json.log, "utf8")).toContain("lost started rename");
    expect(first).toMatchObject({ code: 1, json: { status: "unknown", run_id: id, name: "lost" } });
    expect(first.json.error.message).toContain("exit code 0");
    expect(first.out).toContain("--task-id");
    const again = await t.detach(["resume", "lost", "second"], extra);
    expect(again).toMatchObject({ code: 1, json: { status: "unknown", run_id: id } });
    expect(fs.readFileSync(again.json.log, "utf8")).toContain("lost started rename");
    expect(t.runIds()).toEqual([id]);
  });

  it.each(["BAD", "taken", "free"])("keeps foreground preflight diagnostics before name checks for %s", async (name) => {
    const t = setup();
    const id = "20261225T000000000Z-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    write(path.join(t.runDir(id), "state.json"), JSON.stringify({ run_id: id, name: "taken", rounds: 1, max_rounds: 10, last_wake: {}, wakes: [], end_reason: "cancelled", outcome: "cancelled" }));
    const args = ["run", "x", "-p", "demo", "--name", name];
    const missing = await t.run(args, { HOME: env.root, PATH: "/usr/bin:/bin" });
    expect(missing).toMatchObject({
      code: 1, out: "",
      err: "ERROR  claude not found on PATH (needed by lead, fe-member, qa-member).\nFix the above (see `agent-lyceum doctor`).\n",
    });
    const dir = path.join(env.project().paths.root, "detached");
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    if (name === "free") return;
    const bin = path.join(env.root, "bin", "claude");
    const script = fs.readFileSync(bin, "utf8");
    fs.writeFileSync(bin, script.replace("#!/bin/sh", '#!/bin/sh\nif [ "$1" = --version ]; then echo probe >> "$HOME/probes"; fi'));
    const ready = await t.run(args, { HOME: env.root, FAKE_MODE: "completed" });
    expect(ready).toMatchObject({ code: 1, out: "", err: name === "BAD"
      ? 'Invalid run name "BAD": use lowercase letters, digits and "-", at most 30 characters.\n'
      : 'A run named "taken" already exists in project demo.\n' });
    expect(fs.readFileSync(path.join(env.root, "probes"), "utf8")).toBe("probe\n");
    expect(t.runIds()).toEqual([id]);
  });

  it.each([true, false])("reserves across CLI modes during preflight (detached first: %s)", async (background) => {
    const t = setup();
    const args = ["run", "work", "--name", "mixed", "-p", "demo"];
    const detached = [...args, "--detach", "--json"];
    const finish = { FAKE_MODE: "completed" };
    const first = t.start(background ? detached : args, { ...finish, ...t.hold });
    const waiting = await until(() => fs.existsSync(t.hold.HOLD + ".waiting"));
    const second = await t.run(background ? args : detached, finish);
    fs.writeFileSync(t.hold.HOLD, "");
    const winner = await first.result;
    expect(waiting).toBe(true);
    expect(second.code).toBe(1);
    if (background) expect(second.err).toBe('A run named "mixed" already exists in project demo.\n');
    else expect(second.json).toMatchObject({ error: { code: "name_taken" } });
    expect(winner.code).toBe(0);
    expect(t.runIds()).toHaveLength(1);
  });

  it("still suffixes an unfinished foreground tidy name", async () => {
    const t = setup();
    const id = "20260101-000000";
    write(path.join(t.runDir(id), "state.json"), JSON.stringify({ run_id: id, name: "cleanup", tidy: true, rounds: 1, max_rounds: 10, last_wake: {}, wakes: [], end_reason: "cancelled", outcome: "cancelled" }));
    const r = await t.run(["run", "work", "--tidy", "--name", "cleanup", "-p", "demo"], { FAKE_MODE: "completed" });
    expect(r.code).toBe(0);
    expect(r.err).toContain('this run is named "cleanup-2"');
    expect(t.runIds().map(i => loadRunState(t.runDir(i)).name).sort()).toEqual(["cleanup", "cleanup-2"]);
  });

  it("a signal before acceptance cancels the start: exit 130, no run left behind", async () => {
    const t = setup();
    const s = t.start(["run", "x", "-p", "demo", "--detach", "--json"], t.hold);
    expect(await until(() => fs.existsSync(`${t.hold.HOLD}.waiting`))).toBe(true);
    const probePid = Number(fs.readFileSync(`${t.hold.HOLD}.pid`, "utf8"));
    expect(probePid).toBeGreaterThan(0);
    expect(alive(probePid)).toBe(true);
    s.child.kill("SIGINT");
    const r = await s.result;
    expect(r.code).toBe(130);
    expect(r.json).toMatchObject({ ok: false, status: "cancelled", run_id: null });
    expect(await until(() => !alive(r.json.pid))).toBe(true);
    expect(await until(() => !alive(probePid), 2000)).toBe(true);
    expect(t.runIds()).toEqual([]);
  });

  it("a start that is refused is failed JSON: project, config, runtime access, waiting answers, unknown run", async () => {
    const t = setup();
    const waiting = t.runDir("20260101-000000");
    write(path.join(waiting, "state.json"), JSON.stringify({ schema_version: 2, mail_layout: "run", run_id: "20260101-000000", rounds: 1, max_rounds: 10, last_wake: {}, wakes: [], end_reason: "waiting", outcome: "waiting", task_summary: "ask" }));
    const [ghost, nope, ask] = await Promise.all([t.run(["run", "x", "-p", "ghost", "--detach", "--json"]), t.detach(["resume", "nope"]), t.detach(["resume", "20260101-000000"])]);
    expect(ghost).toMatchObject({ code: 1, json: { status: "failed", project: "ghost", run_id: null, error: { code: "not_registered" } } });
    expect(nope).toMatchObject({ code: 1, json: { status: "failed", error: { code: "run_not_found" } } });
    expect(ask).toMatchObject({ code: 1, json: { status: "failed", run_id: "20260101-000000", error: { code: "waiting_answer" } } });

    env.editProjectYaml((y) => y.replace("  lead: lead", "  lead: nobody"));
    const bad = await t.detach(["run", "x"]);
    expect(bad.code).toBe(1);
    expect(bad.json).toMatchObject({ ok: false, status: "failed", project: "demo" });
    expect(bad.json.error.message).toMatch(/nobody/);
    env.editProjectYaml(() => "lead: [");
    expect((await t.detach(["run", "x"])).json).toMatchObject({ ok: false, status: "failed", project: "demo" });
  });

  it("usage errors start nothing", async () => {
    const t = setup();
    const cases = [
      ["run", "x", "-p", "demo", "--json"],
      ["resume", "-p", "demo", "--json"],
      ["resume", "-p", "demo", "--detach", "--json"],
      ["resume", "-p", "demo", "--detach", "--json", "--answer"],
      ["resume", "x", "-p", "demo", "--detach", "--json", "--wait-quota"],
      ["resume", "x", "-p", "demo", "--detach", "--json", "--cancel-quota"],
    ];
    for (const r of await Promise.all(cases.map((c) => t.run(c)))) {
      expect(r.code).toBe(1);
      expect(r.json).toMatchObject({ ok: false, status: "failed", project: "demo", run_id: null, error: { code: "usage" } });
    }
    const text = await t.run(["run", "x", "-p", "demo", "--detach"]);
    expect(text).toMatchObject({ code: 1, out: "", err: "--detach needs --json.\n" });
    expect(fs.existsSync(path.join(env.project().paths.root, "detached"))).toBe(false);
  });
});
