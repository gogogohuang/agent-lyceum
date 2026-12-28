import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configPath, configRoot, expandEnv, resolveHome } from "../src/paths.js";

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

describe("Data root selection", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-home-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubEnv("AGENT_LYCEUM_DATA_HOME", "");
    vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", "");
    vi.stubEnv("AGENT_LYCEUM_HOME", "");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("uses the new default Data directory for an empty environment value", () => {
    expect(resolveHome()).toBe(path.join(home, ".local", "share", "agent-lyceum"));
  });

  it.each(["", " \t "])("rejects an explicit blank --home (%j)", (value) => {
    expect(() => resolveHome(value)).toThrow(/--home/);
  });

  it.each([".local", ".local/share/agent-lyceum", ".local/share/agent-lyceum/config"])(
    "rejects Config at %s overlapping the default Data root",
    (config) => {
      vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(home, config));
      expect(() => resolveHome()).toThrow(/Config and Data/);
    },
  );

  it("rejects the filesystem root as Data", () => {
    expect(() => resolveHome(path.parse(home).root)).toThrow(/Config and Data/);
  });

  it.each(["AGENT_LYCEUM_CONFIG_HOME", "AGENT_LYCEUM_DATA_HOME", "--home"])(
    "rejects ambiguous symlink/.. in %s even for a new root",
    (source) => {
      const target = path.join(home, "other", "child");
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(target, path.join(home, "link"), "dir");
      const raw = source === "--home" ? `${home}/link/../new` : "~/link/../new";
      if (source !== "--home") vi.stubEnv(source, raw);
      const readRoot = source === "AGENT_LYCEUM_CONFIG_HOME" ? configRoot : () => resolveHome(source === "--home" ? raw : undefined);
      expect(readRoot).toThrow(/symlink/);
    },
  );

  it("keeps plain .. and symlink/.. with the same destination working", () => {
    const child = path.join(home, "child");
    fs.mkdirSync(child);
    fs.symlinkSync(child, path.join(home, "link"), "dir");
    vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", "~/child/../config");
    expect(configRoot()).toBe(path.join(home, "config"));
    expect(resolveHome("~/link/../data")).toBe(path.join(home, "data"));
  });

  it.each(["--home", "AGENT_LYCEUM_DATA_HOME", "AGENT_LYCEUM_CONFIG_HOME"])(
    "rejects %s at the physical legacy root behind a symlink and parent traversal",
    (source) => {
      const physical = path.join(home, "old");
      fs.mkdirSync(path.join(physical, "child"), { recursive: true });
      fs.symlinkSync(path.join(physical, "child"), path.join(home, "alias"), "dir");
      vi.stubEnv("AGENT_LYCEUM_HOME", "~/alias/../history");
      for (const suffix of ["", "runs"]) {
        const target = path.join(physical, "history", suffix);
        if (source !== "--home") vi.stubEnv(source, target);
        expect(() => resolveHome(source === "--home" ? target : undefined)).toThrow(/symlink|legacy Home/);
      }
      expect(fs.existsSync(path.join(physical, "history"))).toBe(false);
    },
  );

  it("checks the default Data directory against the legacy Home override", () => {
    vi.stubEnv("AGENT_LYCEUM_HOME", path.join(home, ".local"));
    expect(() => resolveHome()).toThrow(/legacy Home/);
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
