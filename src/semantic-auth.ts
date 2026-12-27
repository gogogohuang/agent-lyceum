import fs from "node:fs";
import path from "node:path";

// Trusted local CLI only. Never open, parse or copy the login. A plain symlink
// alone would let a refresh overwrite the user's original credentials.
export function loginLaunch(codex: boolean, root: string, dir: string, cmd: string, args: string[]) {
  const home = process.env.HOME;
  const source = (codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR)
    || (home && path.join(home, codex ? ".codex" : ".claude"));
  const name = codex ? "auth.json" : ".credentials.json";
  try {
    if (!source || !path.isAbsolute(source) || !process.getuid) throw Error();
    const parent = fs.lstatSync(source);
    if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022)) throw Error();
    const file = path.join(fs.realpathSync(source), name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)) throw Error();
    if (process.platform !== "darwin") throw Error();
    const sandbox = "/usr/bin/sandbox-exec";
    fs.accessSync(sandbox, fs.constants.X_OK);
    fs.symlinkSync(file, path.join(dir, name));
    // Keep the login read-only even for in-place updates. Do not interpolate
    // user paths into the profile or pass credential material through argv.
    const profile = [
      "(version 1)(allow default)",
      '(deny file-write* (require-not (subpath (param "SCRATCH"))))',
      '(deny file-read* (require-all (subpath (param "CONFIG")) (require-not (literal (param "LOGIN")))))',
    ].join("\n");
    return {
      cmd: sandbox,
      args: ["-D", "SCRATCH=" + root, "-D", "CONFIG=" + path.dirname(file), "-D", "LOGIN=" + file,
        "-p", profile, "/usr/bin/env", cmd, ...args],
    };
  } catch {
    const reason = process.platform === "darwin" ? "missing or unsafe private login file" : "read-only login guard unavailable";
    const message = "Semantic " + (codex ? "codex" : "claude-code") + ": " + reason;
    // decideSemantics deliberately redacts thrown errors into a phase gap.
    console.warn(message);
    throw Error(message);
  }
}
