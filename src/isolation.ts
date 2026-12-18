import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedAgent, ResolvedProject } from "./config.js";
import { toplevel } from "./worktree.js";

// The detached review checkout and its diff cover the whole Git tree.
export function isolationScopeProblem(project: ResolvedProject): string | undefined {
  if (project.pipeline.commonAgent) return "Isolation does not support solo.pipeline.common_agent";
  if (fs.realpathSync(project.dir) !== fs.realpathSync(toplevel(project.dir))) return "Isolation requires project.dir to be the Git root";
}

const launcher = "/usr/bin/sandbox-exec";

export function isolationScratch(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-isolated-")));
}

export function isolatedTool(runtime: string | undefined) {
  if (runtime !== "codex" && runtime !== "claude-code") throw new Error("Unsupported isolated runtime: " + runtime);
  const codex = runtime === "codex";
  const key = codex ? "LYCEUM_CODEX_PORT" : "LYCEUM_CLAUDE_PORT";
  const port = Number(process.env[key]);
  if (!/^[0-9]+$/.test(process.env[key] ?? "") || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Set " + key + " to the trusted loopback model relay port.");
  const name = codex ? "codex" : "claude";
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    fs.accessSync(file, fs.constants.X_OK);
    if (fs.statSync(file).isFile()) return { bin: fs.realpathSync(file), port, runtime };
  }
  throw new Error("Missing isolated CLI: " + name);
}

// Only interpolate quoted absolute paths, never shell fragments or user-supplied SBPL.
function quote(file: string) {
  if (!path.isAbsolute(file) || [...file].some(c => c.charCodeAt(0) < 32)) throw new Error("Invalid isolation path");
  return JSON.stringify(file);
}

export function isolatedProcess(opts: {
  scratch: string;
  repo?: string;
  writable?: boolean;
  read?: string[];
  write?: string[];
  recoveryFile?: string;
  protectedFiles?: string[];
  tool?: ReturnType<typeof isolatedTool>;
}, cmd: string, args: string[]) {
  if (process.platform !== "darwin") throw new Error("OS isolation requires macOS sandbox-exec");
  const { scratch, repo, tool, recoveryFile } = opts;
  const node = fs.realpathSync(process.execPath);
  const read = ["/bin", "/usr/bin", ...(repo ? [repo] : []), ...opts.read ?? []];
  const write = [scratch, ...(repo && opts.writable ? [repo] : []), ...opts.write ?? []];
  const trees = (dirs: string[]) => dirs.map(d => "(subpath " + quote(d) + ")").join(" ");
  const profile = [
    '(version 1)(deny default)(import "system.sb")',
    "(allow process-exec process-fork sysctl-read)",
    '(allow file-read-metadata (literal "/private/var/select/sh"))',
    ...[...read, ...write, node, ...(recoveryFile ? [recoveryFile] : []), ...(tool ? [tool.bin] : [])].map(file => "(allow file-read-metadata (path-ancestors " + quote(file) + "))"),
    "(allow file-read* file-map-executable " + trees(read) + " (literal " + quote(node) + "))",
    "(allow file-read* file-write* file-map-executable " + trees(write) + ")",
    ...(recoveryFile ? ["(allow file-read* file-write-data (literal " + quote(recoveryFile) + "))"] : []),
    '(deny file-read* (literal "/private/etc/master.passwd"))',
    '(deny file-write* (subpath "/cores"))',
    ...(repo ? ["(deny file-read* file-write* (subpath " + quote(path.join(repo, ".git")) + "))"] : []),
    ...(opts.protectedFiles ?? []).map(file => "(deny file-write* (subpath " + quote(file) + "))"),
    ...write.map(dir => "(deny file-write-unlink (literal " + quote(dir) + "))"),
    ...(tool ? [
      "(allow file-read* file-map-executable (literal " + quote(tool.bin) + "))",
      '(allow network-outbound (remote tcp "localhost:' + tool.port + '"))',
    ] : []),
    "(deny file-write-create (vnode-type SYMLINK))",
  ].join("\n");
  const tmp = path.join(scratch, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin:" + path.dirname(node), HOME: scratch, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    LANG: "en_US.UTF-8", SHELL: "/bin/sh", LYCEUM_BUILD_DIR: scratch, LYCEUM_TEST_DIR: scratch,
  };
  const applied = {
    profile: "macos-sandbox-exec", write: "os",
    workspace: repo ? opts.writable ? "read-write" : "read-only" : "none",
    writable: ["scratch", ...(repo && opts.writable ? ["workspace"] : []), ...(opts.write?.length ? ["outbox"] : []), ...(recoveryFile ? ["recovery-note"] : [])],
    network: tool ? "loopback-relay" : "off", ...(tool ? { relay_port: tool.port } : {}),
    local_binding: "off", unix_sockets: "off",
  };
  return { cmd: launcher, args: ["-p", profile, cmd, ...args], env, applied };
}

export function checkIsolation(agent: ResolvedAgent) {
  if (agent.ship || agent.fallbackInvalid.length) throw new Error("Isolated runs do not support ship or invalid fallback configuration");
  const tools = [...new Set([agent.runtime, ...agent.fallback.map(f => f.runtime)])].map(isolatedTool);
  const scratch = isolationScratch();
  try {
    // Exercise both permissions. A launcher that merely returns success is insufficient.
    const outside = isolationScratch();
    try {
      const control = path.join(outside, "control");
      fs.writeFileSync(control, "private");
      const command = 'echo allowed > ok && test -s ok && ! cat "$1" && ! echo bad > "$1" && echo enforced';
      const probe = isolatedProcess({ scratch }, "/bin/sh", ["-c", command, "probe", control]);
      const child = spawnSync(probe.cmd, probe.args, { cwd: scratch, env: probe.env, encoding: "utf8", timeout: 5000 });
      if (child.status !== 0 || child.stdout.trim() !== "enforced" || fs.readFileSync(control, "utf8") !== "private") {
        throw new Error("Launch refused: sandbox-exec failed read/write isolation probe");
      }
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
    for (const tool of tools) {
      const codex = tool.runtime === "codex";
      const required = codex ? ["--json", "--ignore-user-config", "--ignore-rules", "--output-last-message", "danger-full-access"]
        : ["--settings", "--strict-mcp-config", "--setting-sources", "--permission-mode", "--output-format"];
      const inv = isolatedProcess({ scratch, tool }, tool.bin, codex ? ["exec", "--help"] : ["--help"]);
      const r = spawnSync(inv.cmd, inv.args, { cwd: scratch, env: inv.env, timeout: 10000, encoding: "utf8" });
      if (r.status !== 0) throw new Error("Isolated CLI probe failed: " + tool.bin + " " + (r.error?.message ?? r.signal ?? r.status));
      const missing = required.filter(flag => !r.stdout.includes(flag));
      if (missing.length) throw new Error("Unsupported isolated CLI " + tool.bin + ", missing " + missing.join(", "));
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Reject aliases before granting a subtree. Symlinks inside a checkout remain subject
// to the kernel's target-path checks. Neither Git's shared admin dir nor its pointer is granted.
export function checkedTree(root: string): string {
  const real = fs.realpathSync(root);
  if (path.resolve(root) !== real || real === "/" || !fs.lstatSync(real).isDirectory()) throw new Error("Unsafe isolation root: " + root);
  const device = fs.statSync(real).dev;
  if (device !== fs.statSync(path.dirname(real)).dev) throw new Error("Mount at isolation root");
  function visit(dir: string) {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const st = fs.lstatSync(file);
      if (st.dev !== device || (st.isFile() && st.nlink !== 1) || !(st.isDirectory() || st.isFile() || st.isSymbolicLink())) {
        throw new Error("Mount, hard link or special file in isolated tree: " + file);
      }
      if (st.isDirectory()) visit(file);
    }
  }
  visit(real);
  return real;
}
