import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loginLaunch } from "../src/semantic-auth.js";
import { icuZoneFile } from "../src/semantic-icu.js";

afterEach(() => vi.unstubAllEnvs());
const mac = it.skipIf(process.platform !== "darwin");

mac("finds the real system ICU zone file", () => {
  const file = icuZoneFile();
  expect(file).toBe(fs.realpathSync(file));
  expect(path.dirname(file)).toBe(fs.realpathSync("/var/db/timezone/icutz"));
});

// The real Seatbelt runs a stand-in for "claude": a script around Apple's own jsc,
// which uses the same system ICU. No CLI, account or model is involved, and the only
// writes attempted on system files open them for append without any content.
const jsc = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc";
const dates = `
  const format = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric",
    month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", timeZoneName: "short" });
  for (const at of [Date.UTC(2026, 0, 2, 20), Date.UTC(2026, 6, 2, 20)]) {
    print("date " + format.formatToParts(at).filter((p) => p.type !== "literal").map((p) => p.value).join(" "));
  }
  print("default " + (new Intl.DateTimeFormat().format(0) ? "ok" : "empty"));`;
// The guard also refuses writes to /dev/null, so discard output inside scratch.
const script = `#!/bin/bash
echo started
try() { local name=$1; shift; if "$@" >"$HOME/null" 2>&1; then echo "$name ok"; else echo "$name refused"; fi; }
append() { : >> "$1"; }
icu=$1; outside=$2
try read-icu /bin/cat "$icu"
try read-zone /bin/cat "\${icu%/icutz/*}/zoneinfo/UTC"
try read-localtime /bin/cat /etc/localtime
try list-icu /bin/ls "\${icu%/*}"
try read-outside /bin/cat "$outside"
try write-icu append "$icu"
try write-outside append "$outside"
try create-outside append "$outside.new"
try write-scratch append "$HOME/probe"
${jsc} -e '${dates}' 2>"$HOME/null"
exit 0
`;

mac.each([true, false])("lets guarded Claude read only the ICU zone file (login file=%s)", (login) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "icu-guard-")));
  const file = (name: string) => path.join(base, name);
  try {
    for (const dir of [".claude", "bin", "scratch", "scratch/claude"]) fs.mkdirSync(file(dir), { mode: 0o700 });
    if (login) fs.writeFileSync(file(".claude/.credentials.json"), "fake", { mode: 0o600 });
    fs.writeFileSync(file("bin/claude"), script, { mode: 0o700 });
    fs.writeFileSync(file("outside"), "kept");
    vi.stubEnv("HOME", base);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    vi.stubEnv("PATH", file("bin"));
    const icu = icuZoneFile();
    const before = fs.statSync(icu);
    // The script itself must be able to do everything the guard refuses, except for
    // writing the system file, so that a refusal below comes from the guard.
    const env = { HOME: file("scratch"), PATH: "/usr/bin:/bin" };
    const run = (cmd: string, args: string[]) => {
      const { stdout, stderr } = spawnSync(cmd, args, { cwd: file("scratch"), env, encoding: "utf8", timeout: 20_000 });
      expect(stdout, stderr).toMatch(/^started\n/);
      return stdout.trim().split("\n").slice(1);
    };
    const zones = ["date 01 02 2026 15 EST", "date 07 02 2026 16 EDT", "default ok"];
    const free = run(file("bin/claude"), [icu, file("outside")]);
    expect(free.filter((line) => line.endsWith("refused") && !line.startsWith("write-icu"))).toEqual([]);
    expect(free).toEqual(expect.arrayContaining(zones));
    fs.rmSync(file("outside.new"));

    const { cmd, args } = loginLaunch(false, file("scratch"), file("scratch/claude"), "claude", [icu, file("outside")]);
    const refused = ["read-zone", "read-localtime", "list-icu", "read-outside", "write-icu", "write-outside", "create-outside"]
      .map((name) => name + " refused");
    expect(run(cmd, args)).toEqual(["read-icu ok", ...refused, "write-scratch ok", ...zones]);
    // Without the one rule the file is unreadable, so the reads above depend on it.
    const without = args.map((arg) => arg.replace('(literal (param "ICU"))', ""));
    expect(run(cmd, without)).toContain("read-icu refused");

    expect(fs.readFileSync(file("outside"), "utf8")).toBe("kept");
    expect(fs.existsSync(file("outside.new"))).toBe(false);
    const { size, mtimeMs, ino } = fs.statSync(icu);
    expect({ size, mtimeMs, ino }).toEqual({ size: before.size, mtimeMs: before.mtimeMs, ino: before.ino });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
