import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { fingerprint, listArchives, readTidyState } from "../src/memory-tidy.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { initGitRepo, makeConcurrent, makeEnv, makeMemoryEnv, write, type TestEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const tsx = path.join(here, "..", "node_modules", "tsx", "dist", "loader.mjs");
const fake = path.join(here, "fixtures", "runtime", "fake-claude.mjs");

let env: TestEnv;
afterEach(() => env?.cleanup());

/** A project whose lead has project memory (MEMORY.md, a.md, b.md); `script` gets the lead's memory dir and returns the fake claude's script. */
function setup(script: (memDir: string) => object, makeBase: () => TestEnv = makeMemoryEnv) {
  env = makeBase();
  const memDir = path.join(env.project().paths.root, "memory", "lead");
  write(path.join(memDir, "MEMORY.md"), "- [a](a.md)\n- [b](b.md)\n");
  write(path.join(memDir, "a.md"), "alpha");
  write(path.join(memDir, "b.md"), "beta");
  const bin = path.join(env.root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const scriptFile = path.join(env.root, "script.json");
  fs.writeFileSync(scriptFile, JSON.stringify(script(memDir)));
  const vars = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_SCRIPT: scriptFile };
  const sync = (args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", tsx, cli, "--home", env.home, ...args], { encoding: "utf8", env: vars, stdio: ["ignore", "pipe", "pipe"] });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { sync, memDir, counter: `${scriptFile}.count` };
}

const TIDY = (memDir: string) => ({
  calls: [
    {
      agent: "lead",
      moveAbs: [{ from: path.join(memDir, "b.md"), to: "{ARCHIVE}/b.md" }],
      writeAbs: { [path.join(memDir, "MEMORY.md")]: "- [a](a.md)\n", "{ARCHIVE}/tidy-report.md": "## Merged\nNone\n\n## Archived\nb.md: stale\n\n## Unsure\nNone\n" },
    },
  ],
});

describe("tidy → tidy --undo", { timeout: 60_000 }, () => {
  it("tidies the lead's project memory, archives b.md, then restore brings it back", () => {
    const t = setup(TIDY);
    const r = t.sync(["tidy", "-p", "demo", "--agent", "lead"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/tidied/);
    expect(fs.existsSync(path.join(t.memDir, "b.md"))).toBe(false);
    const [stamp] = listArchives(t.memDir);
    expect(stamp).toBeDefined();
    expect(fs.existsSync(path.join(t.memDir, ".archive", stamp!, "b.md"))).toBe(true);
    expect(readTidyState(t.memDir)?.archive).toBe(stamp);

    expect(r.out).toContain(`agent-lyceum tidy --undo ${stamp} -p demo --agent lead`);
    const back = t.sync(["tidy", "--undo", stamp!, "-p", "demo", "--agent", "lead"]);
    expect(back.code).toBe(0);
    expect(fs.readFileSync(path.join(t.memDir, "b.md"), "utf8")).toBe("beta");
    expect(fs.readFileSync(path.join(t.memDir, "MEMORY.md"), "utf8")).toMatch(/b\.md/);
  });

  it("--dry-run does not wake the agent or change anything", () => {
    const t = setup(() => ({ calls: [] }));
    const before = fingerprint(t.memDir);
    const r = t.sync(["tidy", "-p", "demo", "--agent", "lead", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/lead/);
    expect(fs.existsSync(t.counter)).toBe(false); // fake claude never started
    expect(fingerprint(t.memDir)).toEqual(before);
    expect(fs.existsSync(path.join(t.memDir, ".tidy-state.json"))).toBe(false);
  });

  it("exits 1 and leaves the memory as it was when the agent writes no report", () => {
    const t = setup(() => ({ calls: [{ agent: "lead" }] }));
    const before = fingerprint(t.memDir);
    const r = t.sync(["tidy", "-p", "demo", "--agent", "lead"]);
    expect(r.code).toBe(1);
    expect(r.out + r.err).toMatch(/tidy-report/);
    expect(fingerprint(t.memDir)).toEqual(before);
    expect(readTidyState(t.memDir)).toBeUndefined();
  });

  it("refuses while a run holds the project lock", () => {
    const t = setup(() => ({ calls: [] }));
    const lease = acquireProjectLock(env.project().paths.root, "some-run");
    try {
      const r = t.sync(["tidy", "-p", "demo", "--agent", "lead"]);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/some-run|lock/i);
      expect(fs.existsSync(t.counter)).toBe(false);
    } finally {
      lease.release();
    }
  });

  it("needs the project to itself: refused, undo included, while another run is active", () => {
    const t = setup(() => ({ calls: [] }), () => {
      const e = makeMemoryEnv();
      initGitRepo(e.repo);
      makeConcurrent(e, 2);
      return e;
    });
    const lease = acquireProjectLock(env.project().paths.root, "other", { checkout: false });
    try {
      const r = t.sync(["tidy", "-p", "demo", "--agent", "lead"]);
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/other/);
      expect(r.err).toMatch(/needs the project to itself/);
      const u = t.sync(["tidy", "--undo", "20260101T000000Z", "-p", "demo", "--agent", "lead"]);
      expect(u.code).not.toBe(0);
      expect(u.err).toMatch(/other/);
      expect(u.err).toMatch(/needs the project to itself/);
    } finally {
      lease.release();
    }
  });

  it("keeps new runs out while a tidy holds the project", () => {
    setup(() => ({ calls: [] }));
    const tidy = acquireProjectLock(env.project().paths.root, "tidy-x", { exclusive: true });
    try {
      expect(() => acquireProjectLock(env.project().paths.root, "r", { checkout: false })).toThrow(/tidy-x/);
    } finally {
      tidy.release();
    }
  });

  it("does not touch global memory by default, and rejects other layers", () => {
    const t = setup(TIDY);
    const globalDir = env.project().agents.lead!.memory.global!;
    write(path.join(globalDir, "MEMORY.md"), "g");
    const before = fingerprint(globalDir);
    expect(t.sync(["tidy", "-p", "demo", "--agent", "lead"]).code).toBe(0);
    expect(fingerprint(globalDir)).toEqual(before);
    expect(fs.existsSync(path.join(globalDir, ".tidy-state.json"))).toBe(false);
    expect(t.sync(["tidy", "-p", "demo", "--layer", "task"]).code).not.toBe(0);
  });

  it("skips empty project memory without a runtime", () => {
    const t = setup(() => ({ calls: [] }), makeEnv);
    fs.rmSync(env.project().agents.lead!.memory.project!, {recursive:true});
    const r = t.sync(["tidy", "-p", "demo"]);
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain("no memory files");
    expect(fs.existsSync(t.counter)).toBe(false);
  });

  it("--undo without --agent is refused before anything is touched", () => {
    const t = setup(() => ({ calls: [] }));
    const before = fingerprint(t.memDir);
    const r = t.sync(["tidy", "--undo", "20261008T031500Z", "-p", "demo"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/--agent/);
    expect(fingerprint(t.memDir)).toEqual(before);
  });

  it("--undo with --dry-run is refused", () => {
    const t = setup(() => ({ calls: [] }));
    const before = fingerprint(t.memDir);
    const r = t.sync(["tidy", "--undo", "20261008T031500Z", "-p", "demo", "--agent", "lead", "--dry-run"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/--dry-run/);
    expect(fingerprint(t.memDir)).toEqual(before);
  });

  it("the old `memory` command is gone", () => {
    const t = setup(() => ({ calls: [] }));
    const r = t.sync(["memory", "tidy", "-p", "demo", "--dry-run"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/unknown command/);
  });
});

it("previews, applies and undoes reviewed project memory without a runtime", { timeout: 60_000 }, () => {
  const t = setup(() => ({ calls: [] }));
  const dir = path.join(env.project().paths.runs, "20261217T010000000Z-abc12345");
  write(path.join(dir, "state.json"), JSON.stringify({ outcome: "completed", started_at: "2026-12-17" }));
  write(path.join(dir, "result.md"), "# Cache\n\n## Decisions\nUse a stable cache key.\n");
  const args = ["tidy", "-p", "demo", "--agent", "lead", "--reuse"];
  const before = fingerprint(t.memDir);
  const dry = t.sync([...args, "all", "--dry-run"]);
  expect(dry.code, dry.err).toBe(0);
  const [plan] = JSON.parse(dry.out);
  expect(plan.action).toBe("add");
  expect(fingerprint(t.memDir)).toEqual(before);
  expect(t.sync([...args, plan.id, "--layer", "global", "--approve", plan.approval]).code).toBe(1);
  const applied = t.sync([...args, plan.id, "--approve", plan.approval]);
  expect(applied.code, applied.err).toBe(0);
  expect(fs.readFileSync(path.join(t.memDir, "reviewed.md"), "utf8")).toContain("stable cache key");
  const undo = t.sync(["tidy", "-p", "demo", "--undo-reuse", JSON.parse(applied.out).id]);
  expect(undo.code, undo.err).toBe(0);
  expect(fingerprint(t.memDir)).toEqual(before);
  expect(fs.existsSync(t.counter)).toBe(false);
});


it("selects a reviewer-only persona through CLI preview and undo", () => {
  const t = setup(() => ({}));
  env.editProjectYaml(text => text + "\nreviewers:\n  common-reviewer:\n    runtime: codex\n");
  const root = path.join(env.project().paths.root,"memory/.personas/common-reviewer");
  const stamp = "20261008T031500Z";
  for (const name of ["ci", "frontend"]) {
    const persona = path.join(env.project().paths.agentsDir,"common-reviewer/personas",name);
    write(path.join(persona, "persona.yaml"), "{}");
    write(path.join(persona, "AGENT.md"), name);
    write(path.join(root, name, "memory/live.md"), name);
    write(path.join(root, name, "memory/.archive", stamp, "old.md"), name);
  }
  const args = ["tidy", "-p", "demo", "--agent", "common-reviewer", "--persona", "ci"];
  const dry = t.sync([...args, "--dry-run"]);
  expect(dry.code, dry.err).toBe(0);
  expect(dry.out).toContain("common-reviewer/ci (project)");
  expect(dry.out).not.toContain("frontend");
  const undo = t.sync([...args, "--undo", stamp]);
  expect(undo.code, undo.err).toBe(0);
  expect(fs.readFileSync(path.join(root, "ci/memory/old.md"), "utf8")).toBe("ci");
  expect(fs.existsSync(path.join(root, "frontend/memory/.archive", stamp, "old.md"))).toBe(true);
});
