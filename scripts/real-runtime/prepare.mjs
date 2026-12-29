import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const here = fileURLToPath(import.meta.url);
const home = fs.realpathSync(homedir());
const safePath = "/usr/bin:/bin";
const gitEnv = { PATH: safePath, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const stat = p => fs.lstatSync(p, { throwIfNoEntry: false });
class Refusal extends Error {}
export function check(condition, reason = "invalid input") {
  if (!condition) throw new Refusal(reason);
}
export function main(url, fn) {
  try {
    if (!process.argv[1] || fs.realpathSync(fileURLToPath(url)) !== fs.realpathSync(process.argv[1])) return;
    const result = fn(...process.argv.slice(2));
    if (result !== undefined) console.log(JSON.stringify(result));
  } catch (e) {
    console.error(e instanceof Refusal ? e.message : "operation refused");
    process.exitCode = 1;
  }
}
export function inside(base, p) {
  return p === base || p.startsWith(base + sep);
}
export function directory(path) {
  check(stat(path)?.isDirectory(), "missing directory or link");
  return path;
}
export function json(path) {
  const s = stat(path);
  check(s?.isFile() && s.nlink === 1, "unsafe file");
  return JSON.parse(fs.readFileSync(path, "utf8"));
}
export function children(path, suffix) {
  if (!stat(path)) return [];
  directory(path);
  return fs.readdirSync(path).sort().filter(n => !suffix || n.endsWith(suffix)).map(n => {
    const p = join(path, n);
    return suffix ? p : directory(p);
  });
}

function physical(path) {
  if (stat(path)) return fs.realpathSync(path);
  return join(physical(dirname(path)), path.slice(path.lastIndexOf("/") + 1));
}
function locate(name, creating) {
  check(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name ?? ""));
  const root = join(home, ".cache", "real-runtime", name);
  const protectedPaths = [join(home, ".config/agent-lyceum"), join(home, ".local/share/agent-lyceum"),
    resolve(dirname(here), "../..")];
  for (const key of ["CONFIG", "DATA"]) {
    const value = process.env["AGENT_LYCEUM_" + key + "_HOME"];
    if (!value || (!creating && value === join(root, key.toLowerCase()))) continue;
    check(!value.split("/").includes(".."), "ambiguous root");
    protectedPaths.push(resolve(value.replace(/^~(?=\/|$)/, () => home)));
  }
  for (const p of protectedPaths) {
    for (const path of [p, physical(p)]) {
      const a = root.toLowerCase(), b = path.toLowerCase();
      check(!inside(a, b) && !inside(b, a) && b !== "/", "overlap");
    }
  }
  for (const p of [join(home, ".cache"), dirname(root), root]) {
    if (stat(p)) directory(p);
  }
  for (let p = root; p !== "/"; p = dirname(p)) {
    check(!stat(join(p, ".git")), "repo overlap");
  }
  return root;
}

export function openCase(name) {
  const root = locate(name, false);
  for (const d of ["config", "data", "repo", "bin", "evidence", "home", "repo/.git"]) directory(join(root, d));
  const plan = json(join(root, "case.json"));
  check(plan.root === root && ["codex", "claude"].includes(plan.tool));
  directory(join(root, "home/.codex"));
  directory(join(root, "home/.claude"));
  const config = join(root, "repo/.git/config");
  check(stat(config)?.isFile() && stat(config).nlink === 1, "unsafe git config");
  check(!/^[ \t]*\[\s*(remote|include)/im.test(fs.readFileSync(config, "utf8")), "remote or include");
  check(!execFileSync("git", ["remote"], { env: gitEnv, cwd: join(root, "repo"), encoding: "utf8" }).trim(), "remote");
  return root;
}

const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
function prepare(name, tool, binary, ...args) {
  const root = locate(name, true);
  check(["codex", "claude"].includes(tool) && isAbsolute(binary));
  const exe = fs.realpathSync(binary);
  check(fs.statSync(exe).isFile());
  fs.accessSync(exe, fs.constants.X_OK);
  fs.mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
  fs.mkdirSync(root, { mode: 0o700 });
  for (const d of ["config", "data", "repo", "bin", "evidence", "home"]) fs.mkdirSync(join(root, d));
  // Only the runtime sees this empty Home. Never copy credentials or host MCP settings.
  const runtimeHome = join(root, "home");
  fs.mkdirSync(join(runtimeHome, ".codex"));
  fs.writeFileSync(join(runtimeHome, ".codex/config.toml"),
    'web_search = "disabled"\nsandbox_mode = "read-only"\n[sandbox_workspace_write]\nnetwork_access = false\n', { flag: "wx" });
  fs.mkdirSync(join(runtimeHome, ".claude"));
  fs.writeFileSync(join(runtimeHome, ".claude/settings.json"), JSON.stringify({
    permissions: { deny: ["WebFetch", "WebSearch", "mcp__*"] },
    sandbox: { enabled: true, allowUnsandboxedCommands: false, network: { allowedDomains: [], allowLocalBinding: false } },
  }), { flag: "wx" });
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "--template=", "-b", "main"], { cwd: repo, env: gitEnv });
  const env = {
    AGENT_LYCEUM_CONFIG_HOME: join(root, "config"),
    AGENT_LYCEUM_DATA_HOME: join(root, "data"),
    PATH: join(root, "bin") + ":" + safePath,
  };
  const policy = { allow_mcp: [], allow_web: "none", sandbox: { network: [], local_binding: false, unix_sockets: [], write: [] } };
  const launch = { root, exe, tool, policy };
  fs.writeFileSync(join(root, "case.json"), JSON.stringify(launch), { flag: "wx" });
  openCase(name);
  const record = [process.execPath, join(dirname(here), "signal.mjs"), name];
  const clean = ["/usr/bin/env", "-i", "HOME=" + runtimeHome, "CODEX_HOME=" + join(runtimeHome, ".codex"),
    "CLAUDE_CONFIG_DIR=" + join(runtimeHome, ".claude"),
    ...Object.entries(env).map(([k, v]) => k + "=" + v), exe, ...args];
  const wrapper = [
    "#!/bin/sh", "set -eu",
    record.map(quote).join(" ") + ' "$$" record',
    "exec " + clean.map(quote).join(" ") + ' "$@"', "",
  ];
  fs.writeFileSync(join(root, "bin", tool), wrapper.join("\n"), { mode: 0o700, flag: "wx" });
  return { root, repo, env, policy };
}
main(import.meta.url, prepare);
