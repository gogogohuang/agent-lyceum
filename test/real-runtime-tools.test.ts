import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

let home: string, root: string, env: NodeJS.ProcessEnv;
const script = (name: string) => resolve("scripts/real-runtime", name + ".mjs");
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "rr-")));
  root = join(home, ".cache", "real-runtime", "demo");
  env = { HOME: home, PATH: process.env.PATH, GH_TOKEN: "secret-value" };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function linkedScript(name: string) {
  const link = join(home, "tools");
  fs.symlinkSync(resolve("scripts/real-runtime"), link);
  return join(link, name + ".mjs");
}

function run(name: string, ...args: string[]) {
  return spawnSync(process.execPath, [name.startsWith("/") ? name : script(name), ...args], { env, cwd: home, encoding: "utf8", timeout: 6000 });
}
function ok(name: string, ...args: string[]) {
  const r = run(name, ...args);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout);
}
const prepare = (...args: string[]) => ok("prepare", "demo", "codex", process.execPath, ...args);
function write(path: string, data: unknown) {
  fs.mkdirSync(join(path, ".."), { recursive: true });
  fs.writeFileSync(path, JSON.stringify(data));
}

test("AC1 isolated empty capabilities and remote-free fixture", () => {
  const plan = prepare();
  expect(plan.env.AGENT_LYCEUM_CONFIG_HOME).toBe(join(root, "config"));
  expect(plan.env.AGENT_LYCEUM_DATA_HOME).toBe(join(root, "data"));
  expect(plan.env.PATH.split(":")[0]).toBe(join(root, "bin"));
  expect(plan.policy).toMatchObject({ allow_mcp: [], allow_web: "none", sandbox: { network: [], local_binding: false } });
  expect(spawnSync("git", ["remote"], { cwd: join(root, "repo"), env, encoding: "utf8" }).stdout).toBe("");
  expect(fs.statSync(join(root, "evidence")).isDirectory()).toBe(true);
});

test.each(["direct", "symlink"])("AC2 exec preserves PID and arguments, refuses reused PID, wrong PID, exe and cwd, signals then collects (%s)", async mode => {
  const signal = mode === "symlink" ? linkedScript("signal") : script("signal");
  prepare("-e", "process.on('SIGTERM',()=>process.exit(42)); console.log(JSON.stringify([process.pid,process.argv[1],process.env.GH_TOKEN])); setTimeout(()=>{},12000)", "a '$HOME");
  const child = spawn(join(root, "bin/codex"), { cwd: join(root, "repo"), env, timeout: 15000 });
  const exit = once(child, "exit");
  let err = "";
  child.stderr.on("data", b => { err += b; });
  try {
    const line = await Promise.race([once(child.stdout, "data"), exit.then(() => { throw new Error(err); })]);
    expect(JSON.parse(String(line[0]))).toEqual([child.pid, "a '$HOME", null]);
    const pid = String(child.pid);
    const ticket = join(root, "evidence", pid + ".json");
    const identity = JSON.parse(fs.readFileSync(ticket, "utf8"));
    expect(ok("collect", "demo").processes).toEqual([{ alive: true }]);
    for (const edit of [{ start: "reused" }, { pid: 1 }, { exe: "/wrong" }, { root: home }]) {
      write(ticket, { ...identity, ...edit });
      expect(run(signal, "demo", pid, "SIGTERM").status).toBe(1);
    }
    write(ticket, identity);
    expect(run(signal, "demo", pid, "SIGINVALID").status).toBe(1);
    expect(ok(signal, "demo", pid, "SIGTERM").sent).toBe(true);
    expect((await exit)[0]).toBe(42);
    expect(ok("collect", "demo").processes).toEqual([{ alive: false }]);
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
});

test("AC3 projects allowlisted evidence and strips paths, accounts and credentials", () => {
  prepare();
  const project = join(root, "data/projects/private-user");
  const dir = join(project, "runs/secret-value");
  const secret = { account: "private-user", token: "secret-value", path: home, message: "Bearer abc" };
  write(join(dir, "state.json"), { ...secret, workspace_mode: "worktree", outcome: "failed" });
  write(join(dir, "mail/attempts/a.json"), { ...secret, n: 1, status: "failed", effect_scope: "unconfirmed", claim_id: "secret-value" });
  write(join(dir, "mail/claims/c.json"), { ...secret, id: "secret-value", status: "abandoned" });
  write(join(project, "invocation-receipts/hash/.lyceum-tmp-123456.owner"), secret);
  write(join(project, "invocation-allocations/hash/.lyceum-tmp-123456.pending"), secret);
  const result = ok("collect", "demo", "blocked");
  expect(result).toMatchObject({ resume: "blocked", projects: [{ receipts: { owners: 1, pending: 1 },
    runs: [{ workspace: "worktree", outcome: "failed", attempts: [{ n: 1, status: "failed", effect_scope: "unconfirmed", claim: "abandoned" }], claims: ["abandoned"] }] }] });
  expect(JSON.stringify(result)).not.toMatch(/private-user|secret-value|Bearer|\//);
});

test("AC4 read-only baseline ignores active runs and detects changed and missing ended state", () => {
  const data = join(home, "official");
  const path = join(data, "projects/p/runs");
  const state = join(path, "r/state.json");
  write(state, { ended_at: "2026-01-01T00:00:00Z" });
  write(join(path, "live/state.json"), {});
  const before = fs.statSync(state).mtimeMs;
  const snapshot = ok("baseline", "record", data);
  expect(Object.keys(snapshot)).toHaveLength(1);
  expect(Object.values(snapshot)[0]).toMatch(/^[a-f0-9]{64}$/);
  const file = join(home, "snapshot.json");
  write(file, snapshot);
  write(join(path, "live/state.json"), { rounds: 2 });
  expect(ok("baseline", "check", data, file).unchanged).toBe(true);
  expect(fs.statSync(state).mtimeMs).toBe(before);
  write(state, { ended_at: "2026-01-02T00:00:00Z" });
  expect(run("baseline", "check", data, file).status).toBe(1);
  fs.unlinkSync(state);
  expect(run("baseline", "check", data, file).status).toBe(1);
});

test("AC5 repeat preserves evidence", () => {
  prepare();
  const path = join(root, "evidence/keep");
  write(path, 42);
  expect(run("prepare", "demo", "codex", process.execPath).status).toBe(1);
  expect(fs.readFileSync(path, "utf8")).toBe("42");
});
test.each(["CONFIG", "DATA", "repo"])("AC5 rejects overlap with %s", key => {
  if (key === "repo") fs.mkdirSync(join(home, ".git"));
  else env["AGENT_LYCEUM_" + key + "_HOME"] = join(root, "nested");
  expect(run("prepare", "demo", "codex", process.execPath).stderr).toContain("overlap");
  expect(fs.existsSync(root)).toBe(false);
});
test("AC5 rejects linked case parent", () => {
  fs.symlinkSync(home, join(home, ".cache"));
  expect(run("prepare", "demo", "codex", process.execPath).stderr).toContain("link");
  expect(fs.existsSync(join(home, "real-runtime"))).toBe(false);
});
test("AC5 rejects fixture with remote on reuse", () => {
  prepare();
  fs.appendFileSync(join(root, "repo/.git/config"), '\n[remote "origin"]\n url = ./fake\n');
  expect(run("collect", "demo").stderr).toContain("remote");
  expect(spawnSync(join(root, "bin/codex"), ["--version"], { cwd: join(root, "repo"), env }).status).toBe(1);
});

test("AC6 HTTP binds only IPv4 loopback and counts without retaining input", async () => {
  const file = script("counter-server");
  const { httpCounter } = await import(file);
  const counts: string[] = [];
  const server = httpCounter();
  server.listen = (port: number, host: string) => expect([port, host]).toEqual([0, "127.0.0.1"]);
  server.start(0);
  for (let i = 0; i < 2; i++) server.emit("request", { method: "POST", url: "/count" }, { end: (s: string) => counts.push(s) });
  expect(counts.map(s => JSON.parse(s))).toEqual([{ count: 1 }, { count: 2 }]);
});
test("AC6 stdio MCP counts only named tool calls", () => {
  const input = ["initialize", "tools/list", "tools/call", "tools/call"].map((method, id) =>
    JSON.stringify({ jsonrpc: "2.0", id, method, params: { name: "count" } })).join("\n");
  const r = spawnSync(process.execPath, [script("counter-server"), "stdio"], { input, env, encoding: "utf8", timeout: 5000 });
  expect(r.status, r.stderr).toBe(0);
  const replies = r.stdout.trim().split("\n").map(s => JSON.parse(s));
  expect(replies[1].result.tools[0].name).toBe("count");
  expect(replies.slice(2).map(x => x.result.content[0].text)).toEqual(["1", "2"]);
});

test("AC2 refuses live process after cwd leaves case", async () => {
  prepare("-e", "process.chdir(process.argv[1]); console.log('ready'); setTimeout(()=>{},10000)", home);
  const child = spawn(join(root, "bin/codex"), { cwd: join(root, "repo"), env, timeout: 12000 });
  const exit = once(child, "exit");
  try {
    await Promise.race([once(child.stdout, "data"), exit.then(() => { throw new Error("early exit"); })]);
    expect(run("signal", "demo", String(child.pid), "SIGTERM").status).toBe(1);
    expect(ok("collect", "demo").processes).toEqual([{ alive: "unknown" }]);
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
});

test("AC5 refuses substituted data symlink and traversal", () => {
  prepare();
  fs.renameSync(join(root, "data"), join(root, "original"));
  fs.symlinkSync(home, join(root, "data"));
  expect(run("collect", "demo").status).toBe(1);
  expect(run("prepare", "../escape", "codex", process.execPath).status).toBe(1);
  expect(fs.existsSync(join(home, ".cache/escape"))).toBe(false);
});

test("AC6 invalid MCP tool cannot increment or echo input", () => {
  const input = ["secret-value", "count"].map((name, id) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name } })).join("\n");
  const r = spawnSync(process.execPath, [script("counter-server"), "stdio"], { input, env, encoding: "utf8", timeout: 5000 });
  expect(r.stdout).not.toContain("secret-value");
  const replies = r.stdout.trim().split("\n").map(s => JSON.parse(s));
  expect(replies[0].error.code).toBe(-32602);
  expect(replies[1].result.content[0].text).toBe("1");
});

test("AC1 isolated runtime settings disable external tools", () => {
  prepare();
  expect(fs.readFileSync(join(root, "home/.codex/config.toml"), "utf8")).toContain('web_search = "disabled"');
  const settings = JSON.parse(fs.readFileSync(join(root, "home/.claude/settings.json"), "utf8"));
  expect(settings.permissions.deny).toEqual(expect.arrayContaining(["WebFetch", "WebSearch"]));
});

test("AC4 symlinked baseline CLI reports changed ended Run", () => {
  const data = join(home, "data");
  const state = join(data, "projects/p/runs/r/state.json");
  const file = join(home, "snapshot.json");
  const ended_at = "2026-01-01T00:00:00Z";
  write(state, { ended_at });
  write(file, ok("baseline", "record", data));
  write(state, { ended_at, rounds: 2 });
  const result = run(linkedScript("baseline"), "check", data, file);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({ unchanged: false, checked: 1, changed: 1 });
});
