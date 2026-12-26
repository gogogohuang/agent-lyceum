import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import { configPath, expandEnv, resolveHome } from "../src/paths.js";

describe("config path env expansion", () => {
  const env = { WORK: "/mnt/work", EMPTY: "" } as NodeJS.ProcessEnv;
  it("expands plain and braced environment variables", () => {
    expect(expandEnv("$WORK/a", env)).toBe("/mnt/work/a");
    expect(expandEnv(`\${WORK}/a`, env)).toBe("/mnt/work/a");
  });
  it("throws on unset or empty variables", () => {
    expect(() => expandEnv("$NOPE/a", env)).toThrow(/NOPE is not set/);
    expect(() => expandEnv(`\${EMPTY}/a`, env)).toThrow(/EMPTY is not set/);
  });
  it("leaves plain paths alone and still supports ~ and relative", () => {
    expect(expandEnv("/a/b", env)).toBe("/a/b");
    expect(configPath("~/x", "/base", env)).toBe(path.join(os.homedir(), "x"));
    expect(configPath("rel", "/base", env)).toBe("/base/rel");
    expect(configPath(`\${WORK}/repo`, "/base", env)).toBe("/mnt/work/repo");
  });
});

it.each(["runs", "not-created", "independent"])("checks data symlink isolation (%s)", (child) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-paths-"));
  try {
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubEnv("AGENT_LYCEUM_HOME", "");
    vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(home, "config"));
    const legacy = path.join(home, "agent-lyceum-config");
    fs.mkdirSync(path.join(legacy, "runs"), { recursive: true });
    const link = path.join(home, "data-link");
    if (child === "independent") {
      fs.mkdirSync(path.join(home, child));
      fs.symlinkSync(path.join(home, child), link, "dir");
      expect(resolveHome(link)).toBe(link);
    } else {
      fs.symlinkSync(path.join(legacy, child), link, "dir");
      expect(() => resolveHome(link)).toThrow();
    }
    expect(fs.readdirSync(legacy)).toEqual(["runs"]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
