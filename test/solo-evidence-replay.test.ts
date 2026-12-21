import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { historicalInvestigation } from "./fixtures/solo-evidence/historical.js";

it("replays intact historical investigations offline", async ({ onTestFinished }) => {
  const { dir, cleanup, task } = await historicalInvestigation();
  onTestFinished(cleanup);
  const home = join(dir, "unused");
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts"), "eval", "replay", ...args, "--json"], {
      cwd: dir, encoding: "utf8", env: { HOME: home, AGENT_LYCEUM_HOME: home, PATH: "", TSX_DISABLE_CACHE: "1" },
    });
  const before = readdirSync(dir);
  const success = cli(dir);
  expect(success.status, success.stderr + success.stdout).toBe(0);
  expect(JSON.parse(success.stdout)).toMatchObject({ historical: true, status: "PASS" });
  expect(readdirSync(dir)).toEqual(before);
  expect(existsSync(home)).toBe(false);
  expect(cli().status).toBe(2);
  const { replay } = await import("../src/solo-evidence-replay.js");
  const file = join(dir, "task.md");
  unlinkSync(file);
  const missing = cli(dir);
  expect(missing.status).toBe(1);
  expect(JSON.parse(missing.stdout).blockers.join()).toContain("task.md");
  for (const size of [262144, 262145]) {
    writeFileSync(file, task.padEnd(size));
    expect(replay(dir).blockers.join()).toContain(size === 262144 ? "mismatch" : "limit");
  }
  writeFileSync(file, task);
  const link = join(dir, "alias");
  symlinkSync(dir, link);
  expect(replay(join(link, "evidence")).blockers.join()).toContain("ancestor");
  const state = join(dir, "state.json");
  const raw = readFileSync(state, "utf8");
  writeFileSync(state, JSON.stringify({ ...JSON.parse(raw), reviews: [{ verdict: "pass" }] }));
  expect(replay(dir).blockers.join()).toContain("review");
  writeFileSync(state, JSON.stringify({ ...JSON.parse(raw), review: "pass", reviews: [] }));
  expect(replay(dir).blockers.join()).toContain("review");
  writeFileSync(state, raw);
  writeFileSync(join(dir, "result.md"), "changed");
  expect(replay(dir).blockers.join()).toContain("result.md");
});
