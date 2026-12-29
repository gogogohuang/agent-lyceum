import { collectSnapshot, compareSnapshots, sealSnapshot } from "../src/eval-portable.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as calls from "../src/context-calls.js";
import { contextCall } from "../src/context-calls.js";
import { assessSkills } from "../src/skill-assessment.js";
import { makeEnv, type TestEnv, write } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

function seed(run: string, count: number) {
  const dir = path.join(env.project().paths.runs, run);
  write(path.join(dir, "state.json"), JSON.stringify({ run_id: run, wakes: [], ended_at: "2026-01-01", review: "pass" }));
  write(
    path.join(dir, "eval-snapshot.json"),
    JSON.stringify({
      version: 1,
      lyceum_version: "1",
      agents: { secretName: null },
      common_md_sha256: null,
      records: { decisions: [env.repo], lessons: [] },
    }),
  );
  const rows = Array.from({ length: count }, (_, i) => {
    const id = "skill:" + env.repo;
    const row = contextCall({
      call: "secretName" + i,
      round: 1,
      agent: "a",
      attempt: 1,
      phase: "during",
      runtime: "codex",
      model: null,
      sources: [
        { id, kind: "skill", scope: "project", version: "a".repeat(64), selected: true, text: "PRIVATE_PROMPT", required: false },
      ],
      request: { system: "", user: "PRIVATE_PROMPT" },
      started: true,
      lookups: { events: [], coverage: "reported", gaps: [] },
    });
    row.skill_expectation = {
      version: 1,
      role: "a",
      at: "now",
      groups: [
        {
          ids: [id],
          mode: i < 41 ? "forbidden" : "required",
          basis: "Bearer privateCredential",
        },
      ],
    };
    row.skill_assessment = assessSkills(row, row.skill_expectation);
    return JSON.stringify(row);
  });
  if (count) write(path.join(dir, "context-calls.jsonl"), rows.join("\n"));
}

function cli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--home", env.home, "eval", ...args, "--json"], {
    encoding: "utf8",
  });
}

it("collects two runs read-only and compares portable files without the project", () => {
  env = makeEnv();
  seed("r1", 2);
  seed("r2", 0);
  const tree = () =>
    fs
      .readdirSync(env.home, { recursive: true, encoding: "utf8" })
      .sort()
      .map((p) => {
        const f = path.join(env.home, p);
        return [p, fs.statSync(f).isFile() ? fs.readFileSync(f, "hex") : null];
      });
  const before = tree();
  const r = cli("snapshot", "-p", "demo", "--run", "r2", "r1");
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).not.toMatch(/PRIVATE_PROMPT|privateCredential|secretName|\/Users|\/private|\/repo/);
  expect(tree()).toEqual(before);
  const file = path.join(env.root, "portable.json");
  write(file, r.stdout);
  fs.renameSync(env.home, env.home + "-offline");
  const result = cli("compare", file, file);
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.pairs).toHaveLength(2);
  expect(report.unpairable.before).toHaveLength(1);
  expect(report.before.coverage).toBe(1);
  expect(report.before.missed.rate).toBeNull();
  expect(fs.existsSync(env.home)).toBe(false);
});

function collect() {
  return collectSnapshot(env.project(), "1.0.0", { entries: [], corrupt: false });
}

it("replays the deidentified #519 distribution without scoring evidence loss as improvement", () => {
  env = makeEnv();
  seed("old", 63);
  const before = collect();
  expect(before.summary.wrong_load).toEqual({ errors: 41, denominator: 41, rate: 1 });
  const { summary, sha256, ...next } = before;
  let remaining = 39;
  const after = sealSnapshot({
    ...next,
    cli: "1.1.0",
    samples: next.samples.map((s) =>
      s.result === "wrong_load" && remaining-- > 0
        ? { ...s, result: "unknown", reasons: ["legacy forbidden: prohibition or unrelated shared skill"] }
        : s,
    ),
  });
  const report = compareSnapshots(before, after);
  expect(report.after.wrong_load).toEqual({ errors: 2, denominator: 2, rate: 1 });
  expect(report.after.missed).toEqual({ errors: 0, denominator: 22, rate: 0 });
  expect(report.after.coverage).toBe(24 / 63);
  expect(report.after.unknownReasons).toEqual({ "legacy forbidden: prohibition or unrelated shared skill": 39 });
  expect(report.pairs.filter((p) => p.change === "wrong_load -> unknown" && !p.comparable)).toHaveLength(39);
  expect(report.comparable.before).toEqual(report.comparable.after);
  expect(compareSnapshots(before, { ...after, samples: [...after.samples].reverse() })).toEqual(report);
  expect(report.deliveryAuthorized).toBe(false);
  expect(report.inputs[0]!.runs[0]).toMatchObject({
    pipeline: "pass",
    verification: "unknown",
    review: "unknown",
    gateAtCollection: "n/a",
  });
  expect(sha256).toHaveLength(64);
  expect(summary.unknown).toBe(0);
});

it("isolates additions, removals, duplicates, project collisions and changed identities", () => {
  env = makeEnv();
  seed("r", 2);
  const first = collect();
  seed("s", 1);
  const next = collect();
  expect(compareSnapshots(first, next).added).toHaveLength(1);
  expect(compareSnapshots(next, first).removed).toHaveLength(1);
  const { summary, sha256, ...data } = first;
  const one = data.samples[0]!;
  const duplicate = sealSnapshot({ ...data, samples: [...data.samples, one] });
  const diff = compareSnapshots(first, duplicate);
  expect(diff.pairs).toHaveLength(1);
  expect(diff.duplicates.after).toHaveLength(2);
  expect(diff.unpairable.before).toHaveLength(1);
  expect(diff.removed).toHaveLength(0);
  const other = "b".repeat(64);
  const cross = compareSnapshots(first, sealSnapshot({ ...data, project: other }));
  expect(cross.pairs).toHaveLength(0);
  expect(cross.before.coverage).toBeNull();
  for (const field of ["unit", "requirement", "calls", "sources"]) {
    const changed = { ...one, [field]: ["calls", "sources"].includes(field) ? [other] : other };
    expect(compareSnapshots(first, sealSnapshot({ ...data, samples: [changed] })).pairs).toHaveLength(0);
  }
  expect(compareSnapshots(first, first).pairs.every((p) => p.change === "unchanged")).toBe(true);
  expect(() => compareSnapshots(first, { ...first, schema: "core-eval/2" })).toThrow(/incompatible/);
  expect(() => compareSnapshots(first, { ...first, cli: "2.0.0" })).toThrow(/integrity/);
  expect(() => compareSnapshots(first, { ...first, summary: { ...summary, coverage: null } })).toThrow(/integrity/);
  expect(() => compareSnapshots(first, { ...first, sha256: sha256.slice(1) })).toThrow(/invalid/);
});

it("disqualifies only pairs whose recorded calls or boundary receipts changed", () => {
  env = makeEnv();
  seed("stable", 1);
  seed("r", 1);
  const dir = path.join(env.project().paths.runs, "r");
  const first = collect();
  write(path.join(dir, "intent-boundaries.jsonl"), "receipt\n");
  const second = collect();
  const file = path.join(dir, "context-calls.jsonl");
  const row = JSON.parse(fs.readFileSync(file, "utf8"));
  write(file, JSON.stringify({ ...row, round: 2 }));
  for (const report of [compareSnapshots(first, second), compareSnapshots(second, collect())]) {
    expect.soft(report.changedRuns).toMatchObject([{ fields: ["evidence"] }]);
    expect.soft(report.comparable.before.total).toBe(1);
    expect.soft(report.pairs.filter(p => !p.comparable)).toMatchObject([{ evidence: "changed" }]);
  }
});

it("retains unknown causes separately from missing identity", () => {
  env = makeEnv();
  seed("r", 1);
  const file = path.join(env.project().paths.runs, "r", "context-calls.jsonl");
  const row = JSON.parse(fs.readFileSync(file, "utf8"));
  row.request_sha256 = null;
  row.incomplete = "interrupted";
  row.skill_assessment[0].result = "unknown";
  write(file, JSON.stringify(row));
  const snapshot = collect();
  expect(snapshot.summary.unknownReasons).toEqual({ "missing request hash": 1, "incomplete call": 1 });
  expect(snapshot.samples[0]?.identityGap).toBe("missing identity");
});

it("does not count reasons on known results as unknown", () => {
  env = makeEnv();
  seed("r", 1);
  const file = path.join(env.project().paths.runs, "r", "context-calls.jsonl");
  const row = JSON.parse(fs.readFileSync(file, "utf8"));
  row.skill_expectation.groups[0].ids = [];
  row.skill_assessment = assessSkills(row, row.skill_expectation);
  write(file, JSON.stringify(row));
  const { summary, sha256, ...data } = collect();
  expect(data.samples[0]).toMatchObject({ result: "allowed", identityGap: "missing identity", reasons: [] });
  expect(summary.unknownReasons).toEqual({});
  const known = sealSnapshot({ ...data, samples: [
    { ...data.samples[0]!, result: "allowed", sources: [], unit: null, reasons: ["missing identity"] },
  ] });
  expect(known.summary.unknown).toBe(0);
  expect(known.summary.unknownReasons).toEqual({});
});

it("keeps the recorded evidence digest independent of the evaluator projection", () => {
  env = makeEnv();
  seed("r", 1);
  const before = collect();
  const read = calls.readContextCalls;
  const spy = vi.spyOn(calls, "readContextCalls").mockImplementation(dir => {
    const records = read(dir);
    records.rows[0]!.skill_assessment![0]!.result = "unknown";
    return records;
  });
  try {
    const report = compareSnapshots(before, collect());
    expect(report.pairs[0]?.change).toBe("wrong_load -> unknown");
    expect(report.changedRuns).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

it("ignores JSONL order and excludes pairs with unavailable evidence", () => {
  env = makeEnv();
  seed("r", 2);
  const dir = path.join(env.project().paths.runs, "r");
  const receipts = path.join(dir, "intent-boundaries.jsonl");
  const file = path.join(dir, "context-calls.jsonl");
  write(receipts, "a\nb\n");
  const before = collect();
  write(file, fs.readFileSync(file, "utf8").split("\n").reverse().join("\n"));
  write(receipts, "b\na\n");
  const reordered = compareSnapshots(before, collect());
  expect(reordered.changedRuns).toEqual([]);
  expect(reordered.comparable.after.total).toBe(2);
  const { summary, sha256, ...data } = before;
  const missing = sealSnapshot({ ...data, runs: data.runs.map(r => ({ ...r, evidence: null })) });
  const report = compareSnapshots(before, missing);
  expect(report.pairs.every(p => p.evidence === "missing")).toBe(true);
  expect(report.comparable.after.total).toBe(0);
});
