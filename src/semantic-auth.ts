import fs from "node:fs";
import path from "node:path";
import { icuZoneFile } from "./semantic-icu.js";

// Trusted local CLI only. Resolve the executable before hiding the user's home.
// Native installs may live under ~/.local, but their siblings are private.
export function executable(cmd: string) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, cmd);
    if (!fs.existsSync(file)) continue;
    fs.accessSync(file, fs.constants.X_OK);
    if (fs.statSync(file).isFile()) return fs.realpathSync(file);
  }
  throw Error();
}

export function loginRefusal(codex: boolean) {
  const message = "Semantic " + (codex ? "codex" : "claude-code")
    + ": missing or unsafe private login file, runtime or read-only login guard unavailable";
  console.warn(message);
  return Error(message);
}

function linuxLogin(root: string, target: string, file: string, bin: string, args: string[]) {
  const sandbox = "/usr/bin/bwrap";
  fs.accessSync(sandbox, fs.constants.X_OK);
  // Start with an empty mount namespace. Never bind /, the original home,
  // config directory or host /proc. A failed mount prevents exec.
  const system = ["/usr", "/bin", "/lib", "/lib64", "/etc/ssl", "/etc/pki",
    "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/ld.so.cache"];
  const home = process.env.HOME;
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
export function loginLaunch(codex: boolean, root: string, dir: string, cmd: string, args: string[]) {
  const home = process.env.HOME;
  const configured = codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
  const source = configured || (home && path.join(home, codex ? ".codex" : ".claude"));
  const name = codex ? "auth.json" : ".credentials.json";
  try {
    if (!source || !path.isAbsolute(source) || !process.getuid) throw Error();
    const parent = fs.lstatSync(source);
    if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022)) throw Error();
    const file = path.join(fs.realpathSync(source), name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)) throw Error();
    } else if (codex || configured || process.platform !== "darwin") {
      throw Error();
    }
    const target = path.join(dir, name);
    const bin = executable(cmd);
    if (process.platform === "linux") return linuxLogin(root, target, file, bin, args);
    if (process.platform !== "darwin") throw Error();
    const sandbox = "/usr/bin/sandbox-exec";
    fs.accessSync(sandbox, fs.constants.X_OK);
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
      stat ? '  (literal (param "LOGIN"))' : "",
      ...(icu ? ['  (literal (param "ICU"))'] : []),
      ")))",
      stat
        ? '(deny file-read* (require-all (subpath (param "CONFIG")) (require-not (literal (param "LOGIN")))))'
        : '(deny file-read* (subpath (param "CONFIG")))',
    ].join("\n");
    return {
      cmd: sandbox,
      // Leave CLAUDE_CONFIG_DIR unset for the default Keychain namespace.
      // The CLI still resolves its files against the fresh scratch HOME.
      args: ["-D", "SCRATCH=" + root, "-D", "BIN=" + bin, "-D", "CONFIG=" + path.dirname(file),
        ...(stat ? ["-D", "LOGIN=" + file] : []), ...(icu ? ["-D", "ICU=" + icu] : []), "-p", profile,
        ...(stat ? [] : ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR"]), bin, ...args],
    };
  } catch {
    throw loginRefusal(codex);
  }
}
