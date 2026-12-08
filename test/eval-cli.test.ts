import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { formatChanges, formatTrend } from "../src/eval-report.js";
import type { ChangePoint, WindowStat } from "../src/eval-metrics.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const tsx = path.join(here, "..", "node_modules", ".bin", "tsx");

let env: TestEnv;
afterEach(() => env?.cleanup());

function run(args: string[]) {
  const r = spawnSync(tsx, [cli, "--home", env.home, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function hashTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${path.relative(dir, p)} ${crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")}`);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

const ok = (n = 10): WindowStat => ({ from: "a", to: "b", n, cleanRate: 0.8, medianRounds: 4, medianTokens: 1200, insufficient: false });
const few: WindowStat = { from: "c", to: "d", n: 3, insufficient: true };

describe("formatTrend", () => {
  it("shows 樣本不足 without a percent for thin windows, and always the caveat", () => {
    const out = formatTrend([few], 0);
    expect(out).toContain("樣本不足");
    expect(out).not.toContain("%");
    expect(out).toContain("相關，非因果");
  });
  it("shows the clean rate for sufficient windows and the skipped count", () => {
    const out = formatTrend([ok()], 2);
    expect(out).toContain("80%");
    expect(out).toMatch(/略過.*2/);
    expect(formatTrend([ok()], 0)).not.toContain("略過");
  });
});

describe("formatChanges", () => {
  const cp: ChangePoint = { atRunId: "r5", changed: ["agent:lead", "common", "version"], before: ok(), after: few };
  it("lists all changed items on one line", () => {
    const out = formatChanges([cp], 0);
    expect(out.split("\n").filter((l) => l.includes("agent:lead"))).toHaveLength(1);
    const line = out.split("\n").find((l) => l.includes("agent:lead"))!;
    expect(line).toContain("common");
    expect(line).toContain("version");
    expect(out).toContain("樣本不足");
    expect(out).toContain("相關，非因果");
  });
  it("says there is no config change when there are no change points", () => {
    expect(formatChanges([], 0)).toContain("沒有設定變動");
  });
  it("shows the skipped count", () => {
    expect(formatChanges([], 3)).toMatch(/略過.*3/);
  });
});

function seedLegacyRun(id: string, started: string) {
  write(
    path.join(env.project().paths.runs, id, "state.json"),
    JSON.stringify({ run_id: id, rounds: 2, wakes: [], end_reason: "done", outcome: "completed", started_at: started, ended_at: started, output_tokens: 10 }),
  );
}

describe("eval commands", { timeout: 30_000 }, () => {
  it("trend on legacy runs (no snapshot) exits 0", () => {
    env = makeEnv();
    seedLegacyRun("20260101-000000", "2026-01-01T00:00:00Z");
    const r = run(["eval", "trend", "-p", "demo"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("相關，非因果");
  });

  it("no runs prints 無資料 and exits 0, for both subcommands", () => {
    env = makeEnv();
    for (const sub of ["trend", "changes"]) {
      const r = run(["eval", sub, "-p", "demo"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("無資料");
    }
  });

  it("--playbook filtering to nothing prints 無資料", () => {
    env = makeEnv();
    seedLegacyRun("20260101-000000", "2026-01-01T00:00:00Z");
    const r = run(["eval", "trend", "-p", "demo", "--playbook", "nosuch"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("無資料");
  });

  it("rejects a non-positive-integer --window with exit 1", () => {
    env = makeEnv();
    for (const w of ["0", "-3", "abc", "1.5"]) {
      const r = run(["eval", "trend", "-p", "demo", "--window", w]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("--window");
    }
  });

  it("--json prints arrays plus skipped", () => {
    env = makeEnv();
    seedLegacyRun("20260101-000000", "2026-01-01T00:00:00Z");
    write(path.join(env.project().paths.runs, "broken", "state.json"), "{not json");
    const t = JSON.parse(run(["eval", "trend", "-p", "demo", "--json"]).out);
    expect(Array.isArray(t.windows)).toBe(true);
    expect(t.skipped).toBe(1);
    const c = JSON.parse(run(["eval", "changes", "-p", "demo", "--json"]).out);
    expect(Array.isArray(c.changes)).toBe(true);
    expect(c.skipped).toBe(1);
  });

  it("is strictly read-only on the runs tree", () => {
    env = makeEnv();
    seedLegacyRun("20260101-000000", "2026-01-01T00:00:00Z");
    seedLegacyRun("20260102-000000", "2026-01-02T00:00:00Z");
    const runs = env.project().paths.runs;
    const before = hashTree(runs);
    expect(before.length).toBeGreaterThan(0);
    for (const args of [["trend"], ["changes"], ["trend", "--json"], ["changes", "--playbook", "x"]]) run(["eval", ...args, "-p", "demo"]);
    expect(hashTree(runs)).toEqual(before);
  });
});
