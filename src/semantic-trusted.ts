import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executable, loginRefusal } from "./semantic-auth.js";

/** A default macOS Claude login lives in the Keychain, keyed to the account's own HOME and
 * an unset CLAUDE_CONFIG_DIR. Unlike a login file it cannot be exposed on its own. */
export function keychainLogin(env = process.env): boolean {
  const home = env.HOME;
  if (process.platform !== "darwin" || env.CLAUDE_CONFIG_DIR || !home || !path.isAbsolute(home)) return false;
  try {
    return !fs.lstatSync(path.join(home, ".claude", ".credentials.json"), { throwIfNoEntry: false });
  } catch {
    throw loginRefusal(false, "inaccessible login directory permissions");
  }
}

/** Trusted Runtime only: the caller must have checked runtime_access consent. The CLI runs as
 * the account and can read what it can, but Seatbelt keeps file writes inside the scratch. */
export function trustedLaunch(root: string, cmd: string, args: string[], env = process.env) {
  let reason = "unsafe login directory permissions, guard unavailable";
  try {
    const home = env.HOME!;
    for (const dir of [home, path.join(home, ".claude")]) {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o022)) throw Error();
    }
    reason = "missing or invalid executable";
    const bin = executable(cmd, env);
    reason = "sandbox guard unavailable";
    const sandbox = "/usr/bin/sandbox-exec";
    fs.accessSync(sandbox, fs.constants.X_OK);
    const profile = [
      "(version 1)(allow default)",
      '(deny file-write* (require-not (subpath (param "SCRATCH"))))',
      // Helpers started with ignored output open this for writing. It stores nothing.
      '(allow file-write-data (literal "/dev/null"))',
    ].join("\n");
    const user = os.userInfo().username;
    return {
      cmd: sandbox,
      // Nothing personal may join the request: no settings, hooks, CLAUDE.md, skills,
      // plugins, memory or MCP servers. The caller already disables the built-in tools.
      args: ["-D", "SCRATCH=" + root, "-p", profile, bin, "--safe-mode", "--disallowedTools", "mcp__*", ...args],
      env: {
        HOME: home, USER: user, LOGNAME: user, TMPDIR: root, PATH: env.PATH,
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_ARTIFACT: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      },
    };
  } catch {
    throw loginRefusal(false, reason);
  }
}
