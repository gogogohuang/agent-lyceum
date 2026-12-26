import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

export function defaultHome() {
  return process.env.AGENT_LYCEUM_DATA_HOME || path.join(os.homedir(), ".local", "share", "agent-lyceum");
}
import path from "node:path";

const name = "agent-lyceum";
const latest = ["npx", "--yes", name + "@latest"];
const worker = /\/(?:projects\/[^/]+\/(?:runs|worktrees)|calls)(?:\/|$)/;
const failure = (code = "cli_failed", message = "Cannot verify the CLI installation. Check Node and npm or supply a trusted absolute CLI.") =>
  Object.assign(new Error(message), { code });

export function guardOuter(...targets) {
  const refuse = () => { throw failure("inside_worker", "Use Lyceum from the outer Host."); };
  if ("AGENT_LYCEUM_AGENT" in process.env || "LYCEUM_BUILD_DIR" in process.env) refuse();
  const paths = [process.cwd(), process.env.PWD, ...targets].filter(Boolean);
  if (paths.some(p => worker.test(p) || worker.test(path.resolve(p)))) refuse();
  for (const p of paths) {
    // Keep symlink/.. intact until the OS has resolved the existing prefix.
    let dir = path.isAbsolute(p) ? p : process.cwd() + "/" + p;
    const missing = [];
    for (;;) {
      try {
        const real = fs.realpathSync.native(dir);
        if (worker.test(real) || worker.test(path.join(real, ...missing))) refuse();
        break;
      } catch (e) {
        if (e.code !== "ENOENT" || dir === "/") throw e;
        const part = path.basename(dir);
        if (part === "..") refuse();
        missing.unshift(part);
        dir = path.dirname(dir);
      }
    }
  }
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel);
}

function runtimeEnv(target, home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:npm_|node_|git_|dyld_|ld_|bash_env$|env$|init_cwd$|pwd$|oldpwd$|lyceum_cli_json$)/i.test(key)));
  delete env.AGENT_LYCEUM_HOME;
  env.AGENT_LYCEUM_DATA_HOME = home;
  const checkedPath = value => value.split(":").flatMap(dir => {
    if (!path.isAbsolute(dir)) return [];
    try {
      const real = fs.realpathSync.native(dir);
      if (real.includes(":") || inside(target, real) || real.split("/").includes("node_modules")) return [];
      return [real];
    } catch { return []; }
  }).join(":");
  env.PATH = checkedPath(env.PATH ?? "") || checkedPath("/usr/bin:/bin");
  if (!env.PATH) throw failure();
  return env;
}

// Probes have no task arguments. Never surface their stderr or npm's private paths.
function probe({file, args, cwd, env}, signal, timeout) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(failure("cancelled"));
    const child = spawn(file, args, { cwd, env, detached: true, shell: false, stdio: ["ignore","pipe","pipe"] });
    let bytes = 0, stdout = "", error;
    function stop(code) {
      error ??= failure(code);
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    }
    const cancel = () => stop("cancelled");
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => stop(), timeout);
    const collect = chunk => {
      bytes += chunk.length;
      if (bytes > 256 * 1024) { stop(); return ""; }
      return chunk.toString();
    };
    child.stdout.on("data", b => { stdout += collect(b); });
    child.stderr.on("data", b => { collect(b); });
    child.on("error", () => { error ??= failure("cli_missing"); });
    child.on("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (error) reject(error);
      else if (code === 0) resolve(stdout.trim());
      else reject(failure());
    });
  });
}

function checked(file, directory = false) {
  const st = fs.lstatSync(file);
  if (fs.realpathSync(file) !== file || !(directory ? st.isDirectory() : st.isFile() && st.size > 0)) throw failure();
  return file;
}

function manifest(dir) {
  const file = checked(path.join(dir, "package.json"));
  if (fs.statSync(file).size > 1024 * 1024) throw failure();
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function installed(cache, spec) {
  const parent = checked(path.join(cache, "_npx"), true);
  const ids = fs.readdirSync(parent);
  if (ids.length !== 1) throw failure();
  const modules = checked(path.join(parent, ids[0], "node_modules"), true);
  const pkg = path.join(modules, name);
  const {name: id, version, bin} = manifest(pkg);
  if (id !== name || bin?.[name] !== "dist/cli.js" || typeof version !== "string" ||
      !(spec === latest[2] ? /^\d+\.\d+\.\d+$/ : /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/).test(version) || (spec !== latest[2] && spec !== name + "@" + version)) throw failure();
  const entry = checked(path.join(pkg, "dist/cli.js"));
  const link = path.join(checked(path.join(modules, ".bin"), true), name);
  if (!fs.lstatSync(link).isSymbolicLink() || fs.realpathSync(link) !== entry) throw failure();
  return { entry: checked(path.join(pkg, "dist/src/cli.js")), version };
}

async function install(node, spec, scratch, run) {
  const npm = checked(path.resolve(path.dirname(node), "../lib/node_modules/npm"), true);
  const pkg = manifest(npm);
  if (pkg.name !== "npm" || pkg.bin?.npx !== "bin/npx-cli.js") throw failure();
  const npx = checked(path.join(npm, "bin/npx-cli.js"));
  const mkdir = dir => { fs.mkdirSync(dir, {mode:0o700}); return dir; };
  const cwd = mkdir(path.join(scratch, "work"));
  mkdir(path.join(cwd, "node_modules"));
  fs.writeFileSync(path.join(cwd, "package.json"), '{"private":true}');
  const cache = mkdir(path.join(scratch, "cache"));
  const env = {
    HOME: mkdir(path.join(scratch, "home")), TMPDIR: scratch,
    PATH: path.dirname(node) + ":/usr/bin:/bin", SHELL: "/bin/sh",
    npm_config_cache: cache, npm_config_registry: "https://registry.npmjs.org/",
    npm_config_userconfig: path.join(scratch, "user.npmrc"), npm_config_globalconfig: path.join(scratch, "global.npmrc"),
    npm_config_script_shell: "/bin/sh", npm_config_ignore_scripts: "true", npm_config_workspaces: "false",
  };
  fs.writeFileSync(env.npm_config_userconfig, "");
  fs.writeFileSync(env.npm_config_globalconfig, "");
  await run({file:node, args:[npx, "--yes", "--ignore-scripts", "--package=" + spec, "--call=true"], cwd, env});
  return installed(cache, spec);
}

const privateCli = new WeakMap();
export function invocation(handle, args) {
  const state = privateCli.get(handle);
  if (!state) throw failure();
  const {file, base, cwd, home, env} = state;
  return {file, args:[...base, "--home", home, ...args], cwd, env:{...env}};
}

export async function resolveCli({command = latest, cwd = process.cwd(), home, help = [], signal, timeoutMs = 60000, apply = false, acceptRuntimeAccess = false}) {
  guardOuter(cwd, home);
  const customConfig = process.env.AGENT_LYCEUM_CONFIG_HOME;
  function canonical(p) {
    const rest = [];
    while (!fs.existsSync(p)) {
      if (fs.lstatSync(p, {throwIfNoEntry:false}) || path.dirname(p) === p) throw failure("unsafe_home");
      rest.unshift(path.basename(p));
      p = path.dirname(p);
    }
    return path.join(fs.realpathSync.native(p), ...rest);
  }
  function roots(dir) {
    const expanded = dir.replace(/^~(?=$|\/)/, () => os.homedir());
    const raw = path.isAbsolute(expanded) ? expanded : process.cwd() + "/" + expanded;
    const lexical = path.resolve(raw);
    const real = canonical(lexical);
    // Core normalizes first. Reject link/.. if the OS would reach another directory.
    if (raw.split("/").includes("..") && canonical(raw) !== real) throw failure("unsafe_home");
    return { lexical, real };
  }
  const config = roots(customConfig || path.join(os.homedir(), ".config", "agent-lyceum"));
  const data = home && roots(home);
  const overlaps = (a, b) => inside(a, b) || inside(b, a);
  function separate(a, b) {
    if (a && (overlaps(a.lexical, b.lexical) || overlaps(a.real, b.real))) {
      throw failure("unsafe_home", "Choose a separate v1 data directory outside the legacy Home.");
    }
  }
  separate(data, config);
  for (const old of [path.join(os.homedir(), "agent-lyceum-config"), process.env.AGENT_LYCEUM_HOME]) {
    if (!old) continue;
    const legacy = roots(old);
    separate(data, legacy);
    separate(config, legacy);
  }
  if (apply && acceptRuntimeAccess !== true) throw failure("consent_required", "Confirm runtime access before applying setup.");
  if (signal?.aborted) throw failure("cancelled");
  if (!Array.isArray(command) || !command.length || command.some(a => typeof a !== "string" || !a || a.includes("\0")) ||
      !home || !path.isAbsolute(home)) throw failure("usage", "Supply an absolute home and trusted CLI argv.");
  const [file, ...base] = command;
  const useNpm = file === "npx" && base.length === 2 && base[0] === "--yes" && (base[1] === latest[2] || /^agent-lyceum@\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(base[1]));
  if (!useNpm && !path.isAbsolute(file)) throw failure("usage", "Use the default CLI source or a trusted absolute executable.");
  let scratch, directory, retained = false;
  const handle = {
    cli: {command:[...command], version:null},
    retain() { retained = true; },
    close() {
      if (!privateCli.delete(handle) || directory === undefined) return;
      try {
        if (retained) return;
        const original = fs.fstatSync(directory, { bigint: true });
        const current = fs.lstatSync(scratch, { bigint: true });
        if (current.dev !== original.dev || current.ino !== original.ino) throw failure();
        fs.rmSync(scratch, {recursive:true,force:true});
      } catch {
        throw failure("cli_failed", "The isolated CLI directory changed or could not be cleaned safely.");
      } finally {
        fs.closeSync(directory);
      }
    },
  };
  const run = options => probe(options, signal, Math.min(60000, timeoutMs));
  try {
    cwd = fs.realpathSync.native(cwd);
    guardOuter(cwd);
    const env = runtimeEnv(cwd, home);
    // The child runs in the target cwd, so pass the checked path, not the raw relative or ~ value.
    if (customConfig) env.AGENT_LYCEUM_CONFIG_HOME = config.real;
    privateCli.set(handle, {file,base,cwd,home,env});
    let expected;
    if (useNpm) {
      const tmp = fs.realpathSync("/tmp");
      const node = fs.realpathSync(process.execPath);
      if (inside(cwd,tmp) || inside(cwd,node)) throw failure();
      for (let dir = tmp;; dir = path.dirname(dir)) {
        if (["package.json","node_modules",".npmrc"].some(f => fs.existsSync(path.join(dir,f)))) throw failure();
        if (dir === "/") break;
      }
      scratch = fs.mkdtempSync(path.join(tmp, "lyceum-cli-"));
      directory = fs.openSync(scratch, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      const pkg = await install(node, base[1], scratch, run);
      expected = pkg.version;
      privateCli.set(handle, {file:node,base:[pkg.entry],cwd,home,env, latestEntry: base[1] === latest[2] ? pkg.entry : null});
    }
    handle.help = await run(invocation(handle, [...help,"--help"]));
    if (!handle.help) throw failure();
    const reported = await run(invocation(handle, ["--version"]));
    const version = /^v?(\d+\.\d+\.\d+(?:[-+]\S+)?)$/.exec(reported)?.[1];
    if (version === undefined || (expected && version !== expected)) throw failure();
    handle.cli.version = version;
    return handle;
  } catch (e) {
    handle.close();
    throw ["cli_failed","cli_missing","cancelled","inside_worker"].includes(e.code) ? e : failure();
  }
}

// Only the isolated registry resolver can supply the package, never a checkout or CLI override.
export function registryInstaller(handle) {
  const entry = privateCli.get(handle)?.latestEntry;
  if (!entry) return null;
  const script = path.resolve(path.dirname(entry), "../../skills/lyceum/scripts/install.mjs");
  return fs.existsSync(script) ? checked(script) : null;
}
