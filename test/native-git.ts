import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

// Import for its effect, in tests that start hundreds of git processes.
// On macOS `/usr/bin/git` is a shim that looks up the active developer tools on every call (about 8 ms, against 3 ms for git itself).
// The directory named by `--exec-path` holds the very git the shim would start, so putting it first on PATH changes only the start-up cost.
if (process.platform === "darwin") {
  const dir = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  if (existsSync(join(dir, "git"))) process.env.PATH = dir + delimiter + (process.env.PATH ?? "");
}
