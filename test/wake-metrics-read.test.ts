import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { readWakeMetricsFile, readWakeMetricsForRun } from "../src/wake-metrics-read.js";

let dir: string;
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const row = (round: number, over: { durationMs?: number; reason?: string } = {}) =>
  buildWakeMetricRow({
    runId: "run-a",
    round,
    agentId: "lead",
    reason: over.reason ?? "init",
    attempt: 0,
    durationMs: over.durationMs ?? 10,
    ok: true,
  });

function writeFile(name: string, text: string | Buffer): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wmr-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return file;
}

describe("readWakeMetricsFile", () => {
  it("returns missingFile for a legacy run with no metrics file", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wmr-"));
    const r = readWakeMetricsForRun(dir, { knownRounds: new Set([1]) });
    expect(r.rows).toEqual([]);
    expect(r.diagnostics.missingFile).toBe(true);
  });

  it("reads an empty file as zero rows (not missing)", () => {
    const file = writeFile(WAKE_METRICS_FILE, "");
    const r = readWakeMetricsFile(file);
    expect(r.rows).toEqual([]);
    expect(r.diagnostics.missingFile).toBe(false);
    expect(r.diagnostics.tornTail).toBe(0);
  });

  it("counts a malformed middle line and keeps neighbours", () => {
    const a = row(1);
    const c = row(3);
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\n{not-json}\n${JSON.stringify(c)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 3]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId, c.wakeId]);
    expect(r.diagnostics.malformedLines).toBe(1);
  });

  it("counts a torn tail (no trailing LF, unparsable) without loading it as a row", () => {
    const a = row(1);
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\n{"kind":"wake","torn":true`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId]);
    expect(r.diagnostics.tornTail).toBe(1);
    expect(r.diagnostics.malformedLines).toBe(0);
  });

  it("reads a repaired boundary (LF inserted before the next append) as two valid rows plus one malformed", () => {
    const a = row(1);
    const b = row(2);
    const incomplete = '{"kind":"wake","torn":true';
    // Writer resume inserts LF after the torn bytes, then appends a complete row.
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\n${incomplete}\n${JSON.stringify(b)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 2]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId, b.wakeId]);
    expect(r.diagnostics.malformedLines).toBe(1);
    expect(r.diagnostics.tornTail).toBe(0);
  });

  it("keeps the first duplicate wakeId and counts the rest", () => {
    const first = row(1, { durationMs: 1 });
    const second = row(1, { durationMs: 99, reason: "retry" });
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.durationMs).toBe(1);
    expect(r.rows[0]!.reason).toBe("init");
    expect(r.diagnostics.duplicateWakeIds).toBe(1);
  });

  it("classifies an orphan row (round not in state.wakes) as diagnostic-only", () => {
    const kept = row(1);
    const orphan = row(99);
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(kept)}\n${JSON.stringify(orphan)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual([kept.wakeId]);
    expect(r.orphans.map((x) => x.wakeId)).toEqual([orphan.wakeId]);
    expect(r.diagnostics.orphanRows).toBe(1);
  });

  it("ignores an unknown kind (reserved for #210) without counting it malformed", () => {
    const a = row(1);
    const skipped = { kind: "skipped", runId: "run-a", wakeId: "run-a:2" };
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\n${JSON.stringify(skipped)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 2]), runId: "run-a" });
    expect(r.rows).toHaveLength(1);
    expect(r.diagnostics.unknownKind).toBe(1);
    expect(r.diagnostics.malformedLines).toBe(0);
  });

  it("skips an over-long line and keeps later rows", () => {
    const a = row(1);
    const c = row(3);
    const lineA = `${JSON.stringify(a)}\n`;
    const lineC = `${JSON.stringify(c)}\n`;
    const cap = Math.max(Buffer.byteLength(lineA), Buffer.byteLength(lineC)) + 8;
    const huge = `${"x".repeat(cap + 40)}\n`;
    const file = writeFile(WAKE_METRICS_FILE, `${lineA}${huge}${lineC}`);
    const r = readWakeMetricsFile(file, {
      knownRounds: new Set([1, 3]),
      runId: "run-a",
      maxLineBytes: cap,
    });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId, c.wakeId]);
    expect(r.diagnostics.overLongLines).toBe(1);
  });

  it("stops at the total-bytes bound and sets truncatedRead", () => {
    const a = row(1);
    const b = row(2);
    const lineA = `${JSON.stringify(a)}\n`;
    const lineB = `${JSON.stringify(b)}\n`;
    const file = writeFile(WAKE_METRICS_FILE, lineA + lineB);
    const r = readWakeMetricsFile(file, {
      knownRounds: new Set([1, 2]),
      runId: "run-a",
      maxTotalBytes: Buffer.byteLength(lineA),
    });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId]);
    expect(r.diagnostics.truncatedRead).toBe(true);
  });
});
