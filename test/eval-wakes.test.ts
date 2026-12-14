import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvalRun } from "../src/eval-metrics.js";
import { aggregateWakeMetrics, formatWakes, takeRecentRuns } from "../src/eval-wakes.js";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { buildWakeSkipRow } from "../src/wake-skip.js";

let dir: string;
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function mkRun(id: string, rounds: Array<{ round: number; interrupted?: boolean }>, rows?: string): EvalRun {
  dir = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ew-"));
  const runDir = path.join(dir, id);
  fs.mkdirSync(runDir, { recursive: true });
  if (rows !== undefined) fs.writeFileSync(path.join(runDir, WAKE_METRICS_FILE), rows);
  return {
    id,
    clean: true,
    rounds: rounds.length,
    outputTokens: 0,
    wakes: rounds.length,
    failedWakes: 0,
    playbook: "unknown",
    runDir,
    wakeRounds: rounds.map((r) => ({ round: r.round, interrupted: r.interrupted === true })),
  };
}

const line = (round: number, over: Partial<Parameters<typeof buildWakeMetricRow>[0]> = {}) =>
  `${JSON.stringify(
    buildWakeMetricRow({
      runId: "r1",
      round,
      agentId: "lead",
      reason: over.reason ?? "init",
      attempt: over.attempt ?? 0,
      durationMs: over.durationMs,
      contextBuildMs: over.contextBuildMs,
      runtimeMs: over.runtimeMs,
      contextBytes: over.contextBytes,
      contextSources: over.contextSources,
      ok: over.ok ?? true,
      cancelled: over.cancelled,
    }),
  )}\n`;

describe("aggregateWakeMetrics", () => {
  it("computes sample counts per metric and n/a when a field is absent", () => {
    const sources = { protocol: 10, persona: 20, project: 30, memory: 0, mailbox: 5, redo: 0 };
    const run = mkRun(
      "r1",
      [{ round: 1 }, { round: 2 }],
      line(1, { durationMs: 10, contextBytes: 65, contextSources: sources, runtimeMs: 4 }) +
        line(2, { durationMs: 30, attempt: 1, reason: "retry", ok: false }),
    );
    // Fix runId in rows to match
    const text = fs.readFileSync(path.join(run.runDir!, WAKE_METRICS_FILE), "utf8").replaceAll('"runId":"r1"', '"runId":"r1"');
    void text;
    const report = aggregateWakeMetrics({ runs: [run], skipped: 0, inFlight: 0 });
    expect(report.totalWakes).toBe(2);
    expect(report.attemptZeroCount).toBe(1);
    expect(report.durationMs).toEqual({ total: 40, average: 20, n: 2 });
    expect(report.runtimeMs).toEqual({ total: 4, average: 4, n: 1 });
    expect(report.contextBytes).toEqual({ total: 65, average: 65, n: 1 });
    expect(report.contextBuildMs).toEqual({ total: null, average: null, n: 0 });
    expect(report.bytesBySource.protocol).toEqual({ total: 10, average: 10, n: 1 });
    const reportedSourceSum = Object.values(report.bytesBySource).reduce((a, s) => a + (s.total ?? 0), 0);
    expect(reportedSourceSum).toBe(report.contextBytes.total);
    expect(report.outcomes).toEqual({ success: 1, failed: 1, blocked: null, cancelled: 0 });
    expect(report.tokens.inputTokens).toMatchObject({ total: null, n: 0 });
    expect(report.tokens.cacheReadTokens).toMatchObject({ total: null, n: 0 });
    expect(report.tokens).not.toHaveProperty("cachedInputTokens");
  });

  it("counts cancelled and leaves blocked as null", () => {
    const run = mkRun(
      "r1",
      [{ round: 1 }],
      line(1, { durationMs: 1, ok: false, cancelled: true }),
    );
    const report = aggregateWakeMetrics({ runs: [run], skipped: 0, inFlight: 0 });
    expect(report.outcomes.cancelled).toBe(1);
    expect(report.outcomes.failed).toBe(1);
    expect(report.outcomes.blocked).toBeNull();
    expect(formatWakes(report)).toContain("blocked=n/a");
  });

  it("coverage: complete, legacy, interrupted, gap, orphan", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ew-"));
    const complete = mkRun(
      "complete",
      [{ round: 1 }],
      `${JSON.stringify(buildWakeMetricRow({ runId: "complete", round: 1, agentId: "lead", reason: "init", attempt: 0, durationMs: 1, ok: true }))}\n`,
    );
    const legacy = mkRun("legacy", [{ round: 1 }, { round: 2 }]); // no file
    const interrupted = mkRun(
      "interrupted",
      [{ round: 1, interrupted: true }],
      "", // empty file present → not legacy; round missing → interruptedWithoutRow
    );
    fs.writeFileSync(path.join(interrupted.runDir!, WAKE_METRICS_FILE), "");
    const gap = mkRun(
      "gap",
      [{ round: 1 }, { round: 2 }],
      `${JSON.stringify(buildWakeMetricRow({ runId: "gap", round: 1, agentId: "lead", reason: "init", attempt: 0, durationMs: 1, ok: true }))}\n`,
    );
    const orphan = mkRun(
      "orphan",
      [{ round: 1 }],
      `${JSON.stringify(buildWakeMetricRow({ runId: "orphan", round: 1, agentId: "lead", reason: "init", attempt: 0, durationMs: 1, ok: true }))}\n` +
        `${JSON.stringify(buildWakeMetricRow({ runId: "orphan", round: 99, agentId: "lead", reason: "init", attempt: 0, durationMs: 1, ok: true }))}\n`,
    );

    const report = aggregateWakeMetrics({
      runs: [complete, legacy, interrupted, gap, orphan],
      skipped: 0,
      inFlight: 0,
    });
    // denominator: complete1 + legacy2 + interrupted1 + gap2 + orphan1 = 7
    expect(report.coverage.denominatorRounds).toBe(7);
    // rows: complete:1, gap:1, orphan:1 → 3 rounds with row
    expect(report.coverage.roundsWithRow).toBe(3);
    expect(report.coverage.legacyRuns).toBe(1);
    expect(report.coverage.legacyRounds).toBe(2);
    expect(report.coverage.interruptedWithoutRow).toBe(1);
    expect(report.coverage.otherMissingRounds).toBe(1); // gap round 2
    expect(report.coverage.orphanRows).toBe(1);
    expect(report.totalWakes).toBe(3);
    expect(report.coverage.roundsInInstrumentedRuns).toBe(5); // complete1 + interrupted1 + gap2 + orphan1
    expect(formatWakes(report)).toContain("Legacy rounds count as not covered");
  });

  it("counts an unreadable metrics path separately from legacy", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ew-"));
    const bad = mkRun("bad", [{ round: 1 }, { round: 2 }]);
    fs.mkdirSync(path.join(bad.runDir!, WAKE_METRICS_FILE), { recursive: true });
    const report = aggregateWakeMetrics({ runs: [bad], skipped: 0, inFlight: 0 });
    expect(report.coverage.legacyRuns).toBe(0);
    expect(report.coverage.unreadableFiles).toBe(1);
    expect(report.coverage.unreadableRounds).toBe(2);
    expect(report.coverage.roundsWithRow).toBe(0);
    expect(report.coverage.otherMissingRounds).toBe(0);
  });

  it("aggregates tens of thousands of rows under the file cap without retaining them", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ew-"));
    const runDir = path.join(dir, "big");
    fs.mkdirSync(runDir, { recursive: true });
    // Stay under WAKE_METRICS_MAX_TOTAL_BYTES (16 MiB) while still stressing incremental aggregation.
    const n = 40_000;
    const fd = fs.openSync(path.join(runDir, WAKE_METRICS_FILE), "w");
    const rounds: Array<{ round: number }> = [];
    for (let i = 1; i <= n; i++) {
      const line = `${JSON.stringify(buildWakeMetricRow({ runId: "big", round: i, agentId: "lead", reason: "init", attempt: 0, durationMs: 1, ok: true }))}\n`;
      fs.writeSync(fd, line);
      rounds.push({ round: i });
    }
    fs.closeSync(fd);
    const run: EvalRun = {
      id: "big",
      clean: true,
      rounds: n,
      outputTokens: 0,
      wakes: n,
      failedWakes: 0,
      playbook: "unknown",
      runDir,
      wakeRounds: rounds,
    };
    const before = process.memoryUsage().heapUsed;
    const report = aggregateWakeMetrics({ runs: [run], skipped: 0, inFlight: 0 });
    const after = process.memoryUsage().heapUsed;
    expect(report.totalWakes).toBe(n);
    expect(report.durationMs).toEqual({ total: n, average: 1, n });
    expect(report.coverage.truncatedReads).toBe(0);
    // Soft bound: must not keep ~n full row objects after streaming (tens of MB would show retention).
    expect(after - before).toBeLessThan(64 * 1024 * 1024);
  });

  it("formatWakes prints 無資料 when there are no runs", () => {
    const out = formatWakes(aggregateWakeMetrics({ runs: [], skipped: 2, inFlight: 1 }));
    expect(out).toContain("無資料");
    expect(out).toMatch(/略過.*2/);
    expect(out).toContain("進行中");
  });

  it("skip-only sidecar keeps legacy coverage", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ew-"));
    const rounds = [{ round: 1 }, { round: 2 }];
    const noSidecar = mkRun("legacy-no-file", rounds);
    const before = aggregateWakeMetrics({ runs: [noSidecar], skipped: 0, inFlight: 0 });
    expect(before.coverage.legacyRuns).toBe(1);
    expect(before.coverage.legacyRounds).toBe(2);
    expect(before.coverage.roundsInInstrumentedRuns).toBe(0);
    expect(before.coverage.otherMissingRounds).toBe(0);
    expect(before.coverage.coveragePct).toBe(0);
    expect(before.skips.total).toBe(0);

    const skip = buildWakeSkipRow({
      runId: "legacy-skip-only",
      skipId: "ready:c1",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 2,
    });
    const skipOnly = mkRun("legacy-skip-only", rounds, `${JSON.stringify(skip)}\n`);
    const after = aggregateWakeMetrics({ runs: [skipOnly], skipped: 0, inFlight: 0 });
    expect(after.coverage.legacyRuns).toBe(before.coverage.legacyRuns);
    expect(after.coverage.legacyRounds).toBe(before.coverage.legacyRounds);
    expect(after.coverage.roundsInInstrumentedRuns).toBe(before.coverage.roundsInInstrumentedRuns);
    expect(after.coverage.otherMissingRounds).toBe(before.coverage.otherMissingRounds);
    expect(after.coverage.coveragePct).toBe(before.coverage.coveragePct);
    expect(after.skips.total).toBe(1);
  });

  it("skip plus invalid line keeps instrumented coverage", () => {
    const skip = buildWakeSkipRow({
      runId: "r-mixed",
      skipId: "ready:c1",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 1,
    });
    const bad = { kind: "wake-skip", v: 1, runId: "r-mixed", skipId: "ready:bad", at: "yesterday", agentId: "lead", reason: "already-processed", messageIds: [], afterRound: 0 };
    const run = mkRun(
      "r-mixed",
      [{ round: 1 }, { round: 2 }],
      `${JSON.stringify(skip)}\n${JSON.stringify(bad)}\n`,
    );
    const report = aggregateWakeMetrics({ runs: [run], skipped: 0, inFlight: 0 });
    expect(report.coverage.legacyRuns).toBe(0);
    expect(report.coverage.roundsInInstrumentedRuns).toBe(2);
    expect(report.coverage.otherMissingRounds).toBe(2);
    expect(report.coverage.invalidRows).toBe(1);
    expect(report.skips.total).toBe(1);
  });

  it("reports skips separately from wake stats; zeros when none; text and json include skips", () => {
    const skip = buildWakeSkipRow({
      runId: "r1",
      skipId: "ready:c1",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 2,
    });
    const dup = { ...skip, at: "2026-12-09T12:01:00.000Z" };
    const future = { kind: "future", runId: "r1" };
    const withSkips = mkRun(
      "r1",
      [{ round: 1 }, { round: 2 }],
      line(1, { durationMs: 10 }) +
        line(2, { durationMs: 20, reason: "mail:task" }) +
        `${JSON.stringify(skip)}\n` +
        `${JSON.stringify(dup)}\n` +
        `${JSON.stringify(future)}\n`,
    );
    const report = aggregateWakeMetrics({ runs: [withSkips], skipped: 0, inFlight: 0 });
    expect(report.totalWakes).toBe(2);
    expect(report.durationMs).toEqual({ total: 30, average: 15, n: 2 });
    expect(report.skips).toEqual({
      total: 1,
      byReason: {
        "no-actionable-work": 0,
        "already-running": 0,
        "already-processed": 1,
      },
    });
    const text = formatWakes(report);
    expect(text).toContain(
      "skips  total=1  no-actionable-work=0  already-running=0  already-processed=1",
    );
    expect(JSON.parse(JSON.stringify(report)).skips.total).toBe(1);

    const old = mkRun(
      "old",
      [{ round: 1 }],
      `${JSON.stringify(buildWakeMetricRow({ runId: "old", round: 1, agentId: "lead", reason: "init", attempt: 0, durationMs: 1, ok: true }))}\n`,
    );
    const zero = aggregateWakeMetrics({ runs: [old], skipped: 0, inFlight: 0 });
    expect(zero.skips).toEqual({
      total: 0,
      byReason: {
        "no-actionable-work": 0,
        "already-running": 0,
        "already-processed": 0,
      },
    });
    expect(formatWakes(zero)).toContain(
      "skips  total=0  no-actionable-work=0  already-running=0  already-processed=0",
    );
  });

  it("takeRecentRuns keeps the newest n runs", () => {
    const runs = [1, 2, 3, 4].map((i) => mkRun(`r${i}`, [{ round: 1 }], ""));
    expect(takeRecentRuns(runs, 2).map((r) => r.id)).toEqual(["r3", "r4"]);
  });
});
