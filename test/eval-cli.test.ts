import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CAVEAT, formatChanges, formatTrend } from "../src/eval-report.js";
import type { ChangePoint, WindowStat } from "../src/eval-metrics.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");


let env: TestEnv;
afterEach(() => env?.cleanup());

function run(args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", cli, "--home", env.home, ...args], { encoding: "utf8" });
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
  it("labels runs without a snapshot, and says 快照不足 instead of no change with fewer than 2 snapshotted runs", () => {
    const out = formatChanges([], 0, 4, 5);
    expect(out).toMatch(/4 個 run 沒有快照（snapshot missing）/);
    expect(out).toContain("快照不足，無法判斷設定變動");
    expect(out).not.toContain("沒有設定變動");
    expect(formatChanges([], 0, 3, 5)).toContain("沒有設定變動");
    expect(formatChanges([], 0, 0, 0)).toContain("無資料");
    expect(formatChanges([], 0, 0, 0)).not.toContain("沒有設定變動");
    expect(formatChanges([], 2, 0, 0)).toMatch(/略過.*2/);
    expect(formatChanges([], 0, 0, 0)).toContain("相關，非因果");
  });
  it("trend labels missing snapshots", () => {
    expect(formatTrend([ok()], 0, 2)).toMatch(/2 個 run 沒有快照（snapshot missing）/);
    expect(formatTrend([ok()], 0, 0)).not.toContain("snapshot missing");
    const empty = formatTrend([], 2, 0);
    expect(empty).toContain("無資料");
    expect(empty).toMatch(/略過.*2/);
    expect(empty).toContain("相關，非因果");
  });
});

function seedLegacyRun(id: string, started: string) {
  write(
    path.join(env.project().paths.runs, id, "state.json"),
    JSON.stringify({ run_id: id, rounds: 2, wakes: [], end_reason: "done", outcome: "completed", started_at: started, ended_at: started, output_tokens: 10 }),
  );
}

function seedInstrumentedRun(id: string, started: string) {
  const runDir = path.join(env.project().paths.runs, id);
  write(
    path.join(runDir, "state.json"),
    JSON.stringify({
      run_id: id,
      rounds: 1,
      wakes: [{ round: 1, agent: "lead", ok: true }],
      end_reason: "done",
      outcome: "completed",
      started_at: started,
      ended_at: started,
      output_tokens: 10,
    }),
  );
  write(
    path.join(runDir, "wake-metrics.jsonl"),
    `${JSON.stringify({
      kind: "wake",
      runId: id,
      wakeId: `${id}:1`,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 3,
      outcome: "success",
    })}\n`,
  );
}

describe("eval commands", { timeout: 30_000 }, () => {
  it("masks a credential in a legacy run id in both task exports", () => {
    env = makeEnv();
    const id = "ghp_286SyntheticCredential";
    seedLegacyRun(id, "2026-01-01T00:00:00Z");
    for (const flags of [[], ["--json"]]) {
      const r = run(["eval", "tasks", "-p", "demo", ...flags]);
      expect(r.code).toBe(0);
      expect(r.out).not.toContain(id);
      expect(r.out).toContain("[redacted]");
      if (flags.length) expect(JSON.parse(r.out).tasks[0].id).toBe("[redacted]");
    }
  });

  it("trend on legacy runs (no snapshot) exits 0", () => {
    env = makeEnv();
    seedLegacyRun("20260101-000000", "2026-01-01T00:00:00Z");
    const r = run(["eval", "trend", "-p", "demo"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("相關，非因果");
    expect(r.out).toMatch(/1 個 run 沒有快照（snapshot missing）/);
    const c = run(["eval", "changes", "-p", "demo"]);
    expect(c.code).toBe(0);
    expect(c.out).toMatch(/1 個 run 沒有快照（snapshot missing）/);
    expect(c.out).toContain("快照不足，無法判斷設定變動");
    expect(c.out).not.toContain("沒有設定變動");
    expect(JSON.parse(run(["eval", "trend", "-p", "demo", "--json"]).out).snapshotMissing).toBe(1);
    expect(JSON.parse(run(["eval", "changes", "-p", "demo", "--json"]).out).snapshotMissing).toBe(1);
  });

  it("no runs prints 無資料 and exits 0, for both subcommands", () => {
    env = makeEnv();
    for (const sub of ["trend", "changes"]) {
      const r = run(["eval", sub, "-p", "demo"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("無資料");
      expect(r.out).toContain("相關，非因果");
    }
  });

  it("all runs skipped prints 無資料, the skipped count and the caveat, exit 0", () => {
    env = makeEnv();
    const runs = env.project().paths.runs;
    write(path.join(runs, "a", "state.json"), JSON.stringify({ schema_version: 99, run_id: "a" }));
    write(path.join(runs, "b", "state.json"), "{not json");
    for (const sub of ["trend", "changes"]) {
      const r = run(["eval", sub, "-p", "demo"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("無資料");
      expect(r.out).toMatch(/略過.*2/);
      expect(r.out).toContain("相關，非因果");
      expect(r.out).not.toContain("沒有設定變動");
      const j = run(["eval", sub, "-p", "demo", "--json"]);
      expect(j.out).toContain("\n  "); // pretty-printed
      expect(JSON.parse(j.out).skipped).toBe(2);
    }
  });

  it("--playbook filtering to nothing prints 無資料", () => {
    env = makeEnv();
    seedLegacyRun("20260101-000000", "2026-01-01T00:00:00Z");
    for (const sub of ["trend", "changes"]) {
      const r = run(["eval", sub, "-p", "demo", "--playbook", "nosuch"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("無資料");
      expect(r.out).toContain("相關，非因果");
    }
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

  it("leaves a live run out, says so in text and JSON, and keeps the old JSON keys", () => {
    env = makeEnv();
    for (let i = 1; i <= 5; i++) seedLegacyRun(`2026010${i}-000000`, `2026-01-0${i}T00:00:00Z`);
    write(path.join(env.project().paths.runs, "live", "state.json"), JSON.stringify({ run_id: "live", pid: process.pid, rounds: 0, wakes: [], started_at: "2026-01-09T00:00:00Z" }));
    const text = run(["eval", "trend", "-p", "demo"]).out;
    expect(text).toContain("1 個進行中，未計入");
    expect(text).toContain("n=5");
    expect(text).not.toContain("live");
    const t = JSON.parse(run(["eval", "trend", "-p", "demo", "--json"]).out);
    expect(Object.keys(t).sort()).toEqual(["caveat", "inFlight", "minSample", "runCount", "skipped", "snapshotMissing", "windows"]);
    expect(t).toMatchObject({ runCount: 5, inFlight: 1, minSample: 5, skipped: 0, snapshotMissing: 5, caveat: CAVEAT });
    expect(t.windows).toEqual([{ from: "20260101-000000", to: "20260105-000000", n: 5, cleanRate: 1, medianRounds: 2, medianTokens: 10, insufficient: false }]);
    const c = JSON.parse(run(["eval", "changes", "-p", "demo", "--json"]).out);
    expect(Object.keys(c).sort()).toEqual(["caveat", "changes", "inFlight", "minSample", "runCount", "skipped", "snapshotMissing"]);
    expect(run(["eval", "changes", "-p", "demo"]).out).toContain("1 個進行中，未計入");
  });

  it("prints no in-flight line when nothing is live", () => {
    env = makeEnv();
    seedLegacyRun("20260101-000000", "2026-01-01T00:00:00Z");
    expect(run(["eval", "trend", "-p", "demo"]).out).not.toContain("進行中");
  });

  it("is strictly read-only on the runs tree", () => {
    env = makeEnv();
    seedLegacyRun("20260101-000000", "2026-01-01T00:00:00Z");
    seedInstrumentedRun("20260102-000000", "2026-01-02T00:00:00Z");
    const runs = env.project().paths.runs;
    const lead = env.project().lead;
    write(path.join(runs, "20260101-000000", "eval-snapshot.json"), JSON.stringify({ version: 1, lyceum_version: "1.0.0", agents: {}, common_md_sha256: null, records: { decisions: [], lessons: [] } }));
    write(path.join(runs, "20260101-000000", "mail", "outbox", lead, "sent", "001-a.md"), "---\nid: m1\nfrom: lead\nto: x\nplaybook: feature\n---\nhello\n");
    const before = hashTree(env.home);
    expect(before.some((l) => l.includes("eval-snapshot.json"))).toBe(true);
    expect(before.some((l) => l.includes("001-a.md"))).toBe(true);
    expect(before.some((l) => l.includes("wake-metrics.jsonl"))).toBe(true);
    for (const args of [["trend"], ["changes"], ["trend", "--json"], ["changes", "--playbook", "x"], ["wakes"], ["wakes", "--json"]]) {
      const r = run(["eval", ...args, "-p", "demo"]);
      expect(r.code, `eval ${args.join(" ")}`).toBe(0);
    }
    expect(hashTree(env.home)).toEqual(before);
  });

  it("eval wakes: text and --json, --playbook, --window, --run, no runs, bad --window", () => {
    env = makeEnv();
    const empty = run(["eval", "wakes", "-p", "demo"]);
    expect(empty.code).toBe(0);
    expect(empty.out).toContain("無資料");

    seedLegacyRun("20260101-000000", "2026-01-01T00:00:00Z");
    seedInstrumentedRun("20260102-000000", "2026-01-02T00:00:00Z");
    const text = run(["eval", "wakes", "-p", "demo"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain("legacyRuns=");
    expect(text.out).toContain("roundsInInstrumentedRuns=");
    expect(text.out).toContain("Legacy rounds count as not covered");
    expect(text.out).toContain("Coverage is measured against recorded wake state");

    const j = JSON.parse(run(["eval", "wakes", "-p", "demo", "--json"]).out);
    expect(j.coverage.legacyRuns).toBe(1);
    expect(j.coverage.roundsInInstrumentedRuns).toBe(1);
    expect(j.outcomes.blocked).toBeNull();
    expect(j.tokens.inputTokens).toMatchObject({ total: null, n: 0 });
    expect(j.tokens.cacheReadTokens).toMatchObject({ total: null, n: 0 });
    expect(j.tokens).not.toHaveProperty("cachedInputTokens");

    expect(run(["eval", "wakes", "-p", "demo", "--playbook", "nosuch"]).out).toContain("無資料");
    expect(run(["eval", "wakes", "-p", "demo", "--window", "1"]).code).toBe(0);
    expect(run(["eval", "wakes", "-p", "demo", "--run", "20260101-000000"]).code).toBe(0);
    expect(run(["eval", "wakes", "-p", "demo", "--run", "missing-id"]).code).toBe(1);
    for (const w of ["0", "-3", "abc"]) {
      const r = run(["eval", "wakes", "-p", "demo", "--window", w]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("--window");
    }
  });

  it("eval context: text and --json, --run, bad --window, read-only", () => {
    env = makeEnv();
    seedInstrumentedRun("20260102-000000", "2026-01-02T00:00:00Z");
    const before = hashTree(env.home);
    const j = JSON.parse(run(["eval", "context", "-p", "demo", "--json"]).out);
    expect(j.significant).toBe(false);
    expect(j.skippedFiles).toBe(0);
    expect(j.injections).toBeNull();
    expect(j.requiredInjections).toBeNull();
    expect(j.wakesWithItems).toBeNull();
    expect(j.agents.map((a: { name: string }) => a.name).sort()).toEqual(Object.keys(env.project().agents).sort());
    for (const a of j.agents) expect(a.samePromptDuplicateBytes).toBe(0);
    const text = run(["eval", "context", "-p", "demo"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain("no significant duplication");
    expect(text.out).toContain("skipped files: 0");
    expect(text.out).not.toContain(env.home);
    expect(run(["eval", "context", "-p", "demo", "--run", "20260102-000000"]).code).toBe(0);
    expect(run(["eval", "context", "-p", "demo", "--run", "missing-id"]).code).toBe(1);
    expect(run(["eval", "context", "-p", "demo", "--playbook", "nosuch", "--json"]).code).toBe(0);
    for (const w of ["0", "-3", "abc"]) {
      const r = run(["eval", "context", "-p", "demo", "--window", w]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("--window");
    }
    expect(hashTree(env.home)).toEqual(before);
  });
});

it("eval solo filters on the recorded plan and never writes the run tree", async () => {
  env=makeEnv();
  const {planId,writePlan}=await import("../src/plan.js");
  const runs=env.project().paths.runs;
  seedLegacyRun("solo","2026-12-17T00:00:00Z");
  const dir=path.join(runs,"solo"), state=path.join(dir,"state.json");
  write(state,JSON.stringify({...JSON.parse(fs.readFileSync(state,"utf8")),solo_agent:"lead"}));
  const plan:import("../src/plan.js").Plan={v:1,run:"solo",at:"2026-12-17T00:00:00Z",source:"common-agent",playbook:"fix",declared_playbook:null,plan_id:"",choice:{persona:null,skills:[],tier:null,memory:{hint:"",scopes:[]}},baseline:{persona:null,skills:[],persona_candidates:[]},playbook_guideline:{},confidence:1,reasons:{},fallback_reason:null};
  plan.plan_id=planId(plan);
  writePlan(dir,plan);
  const before=hashTree(runs);
  const r=run(["eval","solo","-p","demo","--playbook","fix","--run","solo","--json"]);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out).groups).toMatchObject([{playbook:"fix",n:1}]);
  expect(hashTree(runs)).toEqual(before);
});

it("rejects incompatible and modified snapshots offline without echoing file contents", () => {
  env = makeEnv();
  seedLegacyRun("r1", "2026-01-01");
  const snapshot = run(["eval", "snapshot", "-p", "demo", "--json"]);
  expect(snapshot.code, snapshot.err).toBe(0);
  const file = path.join(env.root, "snapshot.json");
  const changed = path.join(env.root, "changed.json");
  write(file, snapshot.out);
  for (const [change, error] of [
    [{ schema: "privateCredential" }, "incompatible snapshot schema"],
    [{ samples: [] }, "snapshot integrity mismatch"],
  ] as const) {
    write(changed, JSON.stringify({ ...JSON.parse(snapshot.out), ...change }));
    const result = run(["eval", "compare", file, changed, "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ error });
    expect(result.err).toBe("");
  }
});
