import { SemanticFailure } from "./semantic-diagnostic.js";
import fs from "node:fs";
import path from "node:path";
import { icuZoneFile } from "./semantic-icu.js";

// Trusted local CLI only. Resolve the executable before hiding the user's home.
// Native installs may live under ~/.local, but their siblings are private.
export function executable(cmd: string, env = process.env) {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, cmd);
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return fs.realpathSync(file);
    } catch {
      // A stale shim, broken link or inaccessible entry cannot shadow later installations.
    }
  }
  throw new SemanticFailure("missing or invalid executable");
}

export function loginRefusal(codex: boolean, reason: string) {
  const failure = new SemanticFailure(reason, "Semantic " + (codex ? "codex" : "claude-code") + ": " + reason);
  console.warn(failure.message);
  return failure;
}

function linuxLogin(root: string, target: string, file: string, bin: string, args: string[], home: string | undefined) {
  const sandbox = "/usr/bin/bwrap";
  fs.accessSync(sandbox, fs.constants.X_OK);
  // Start with an empty mount namespace. Never bind /, the original home,
  // config directory or host /proc. A failed mount prevents exec.
  const system = ["/usr", "/bin", "/lib", "/lib64", "/etc/ssl", "/etc/pki",
    "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/ld.so.cache"];
  if (system.some(dir => [home, file].some(value => value === dir || value?.startsWith(dir + "/")))) throw Error();
  const local = !bin.startsWith("/usr/");
  return {
    cmd: sandbox,
    args: [
      "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--cap-drop", "ALL",
      ...system.flatMap(dir => ["--ro-bind-try", dir, dir]),
      "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
      "--bind", root, root, "--ro-bind", file, target,
      ...(local ? ["--ro-bind", bin, "/run/runtime"] : []),
      "--chdir", path.join(root, "empty"), "--", local ? "/run/runtime" : bin, ...args,
    ],
  };
}

// Never open, parse or copy the login. A plain symlink alone would let
// a refresh overwrite the user's original credentials.
export function loginLaunch(codex: boolean, root: string, dir: string, cmd: string, args: string[], env = process.env) {
  const home = env.HOME;
  const configured = codex ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
  const source = configured || (home && path.join(home, codex ? ".codex" : ".claude"));
  const name = codex ? "auth.json" : ".credentials.json";
  let reason = "unsafe or inaccessible login directory permissions";
  try {
    if (!source || !path.isAbsolute(source) || !process.getuid) throw Error();
    const parent = fs.lstatSync(source);
    fs.accessSync(source, fs.constants.X_OK);
    if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022)) throw Error();
    const file = path.join(fs.realpathSync(source), name);
    reason = "missing or unsafe private login file";
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)) throw Error();
      fs.accessSync(file, fs.constants.R_OK);
    } else if (codex || configured || process.platform !== "darwin") {
      throw Error();
    }
    const target = path.join(dir, name);
    reason = "missing or invalid executable";
    const bin = executable(cmd, env);
    reason = "sandbox guard unavailable";
    const childEnv: NodeJS.ProcessEnv = {
      HOME: root, TMPDIR: root, PATH: env.PATH, [codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: dir,
    };
    if (process.platform === "linux") return { ...linuxLogin(root, target, file, bin, args, home), env: childEnv };
    if (process.platform !== "darwin") throw Error();
    const sandbox = "/usr/bin/sandbox-exec";
    fs.accessSync(sandbox, fs.constants.X_OK);
    // The guarded Codex client needs an explicit system trust bundle. Never
    // forward caller overrides or grant additional reads to discover certificates.
    if (codex) childEnv.SSL_CERT_FILE = "/etc/ssl/cert.pem";
    const icu = codex ? undefined : icuZoneFile();
    if (stat) fs.symlinkSync(file, target);
    const profile = [
      "(version 1)(allow default)",
      '(deny file-write* (require-not (subpath (param "SCRATCH"))))',
      '(deny file-read-data (require-not (require-any',
      '  (literal "/")',
      '  (subpath (param "SCRATCH")) (literal (param "BIN"))',
      '  (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/dev")',
      '  (subpath "/private/etc") (subpath "/opt/homebrew")',
      // /etc/resolv.conf is a symlink. Seatbelt checks the resolved file.
      ...(codex ? ['  (literal "/private/var/run/resolv.conf")'] : []),
      stat ? '  (literal (param "LOGIN"))' : "",
      ...(icu ? ['  (literal (param "ICU"))'] : []),
      ")))",
      // Standalone Codex installs live below CONFIG/packages. Preserve only
      // the exact resolved executable, never its siblings or the package tree.
      codex
        ? '(deny file-read* (require-all (subpath (param "CONFIG")) (require-not (require-any (literal (param "LOGIN")) (literal (param "BIN"))))))'
        : stat
          ? '(deny file-read* (require-all (subpath (param "CONFIG")) (require-not (literal (param "LOGIN")))))'
          : '(deny file-read* (subpath (param "CONFIG")))',
    ].join("\n");
    return {
      cmd: sandbox, env: childEnv,
      // Leave CLAUDE_CONFIG_DIR unset for the default Keychain namespace.
      // The CLI still resolves its files against the fresh scratch HOME.
      args: ["-D", "SCRATCH=" + root, "-D", "BIN=" + bin, "-D", "CONFIG=" + path.dirname(file),
        ...(stat ? ["-D", "LOGIN=" + file] : []), ...(icu ? ["-D", "ICU=" + icu] : []), "-p", profile,
        ...(stat ? [] : ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR"]), bin, ...args],
    };
  } catch {
    throw loginRefusal(codex, reason);
  }
}
